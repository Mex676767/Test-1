import { createRecord, listFields, searchPage } from './lark.js';
import { RETENTION_SECONDS, RETENTION_MS, supportedFields, text } from './case-context.js';
import { isTrainingWrite, isTrainingRecord } from './training.js';
import { normalizeInquiries } from './inquiries.js';
import { stableToken } from './idempotency.js';
import { CLAIM_ATL_FIELD, atlName } from './atl.js';
import { claimServerOn, sendClaim } from './claim-server.js';

export const CLAIM_FIELDS = ['Chat ID', 'Thread ID', 'LiveChat Account', 'Agent Name', 'Brand', 'Program', 'Inquiry', 'Amount', 'Claim Time', 'CA Record ID'];
// CLAIM_ATL_FIELD is deliberately not in CLAIM_FIELDS: a claim is saved with or without that column.
export const ATL_NOT_SAVED = `Claim saved, but the ATL name was not: the Bonus Claim Log needs a text column "${CLAIM_ATL_FIELD}".`;
export const claimWarningKey = (account, recordId) => `qa-claim-warning:${account}:${recordId}`;
export const stableClaimToken = stableToken;
// anyAge: for the claim log Worker, which also takes a line that had to wait, or one from a PC whose clock is ahead.
export function claimFields(body, claim, { anyAge = false } = {}) {
  const at = Number(body.eventTime);
  if (!Number.isSafeInteger(at) || at <= 0 || at > Date.now() + (anyAge ? 86400000 : 60000) || (!anyAge && at < Date.now() - RETENTION_MS)) throw Error('Claim event time is missing or outside retention.');
  if (!/^lc[12]$/.test(body.accountKey || '') || !body.chatId || !body.caRecordId) throw Error('Claim context is incomplete.');
  const amount = Number(claim.amount);
  if (!Number.isFinite(amount)) throw Error('Claim amount is not numeric.');
  return {
    'Chat ID': body.chatId, 'Thread ID': body.threadId || '', 'LiveChat Account': body.accountKey,
    'Agent Name': body.agentName, Brand: body.brand || '', Program: claim.program,
    Inquiry: normalizeInquiries([claim.inquiry || ''])[0], Amount: Math.round(amount * 100) / 100,
    'Claim Time': at, 'CA Record ID': body.caRecordId,
  };
}

const isClaimLine = (body) => { try { claimFields(body, body.remove ? { amount: 0 } : body.claim, { anyAge: true }); return true; } catch (_) { return false; } };

export async function appendClaim(env, body, claim, options) {
  if (body.readOnly || body.preview || isTrainingWrite(body) || isTrainingRecord(body.caRecordId)) return { skipped: true };
  const table = env?.LARK_TABLE_BONUS_CLAIM_LOG;
  if (!table) throw Error('Bonus Claim Log table is not configured.');
  const fields = claimFields(body, claim, options);
  const warnings = [];
  const safe = await supportedFields(table, fields, warnings);
  // Incomplete natural keys cannot be used safely for retries.
  if (warnings.length || Object.keys(safe).length !== CLAIM_FIELDS.length) throw Error('Bonus Claim Log schema is incomplete; claim history was not saved.');
  const identity = ['LiveChat Account', 'Chat ID', 'Thread ID', 'Program', 'Claim Time'];
  const conditions = identity.map(name => (options?.anyAge && fields[name] === '' ? { field_name: name, operator: 'isEmpty', value: [] }
    : { field_name: name, operator: 'is', value: name === 'Claim Time' ? ['ExactDate', String(fields[name])] : [fields[name]] }));
  const existing = await searchPage(table, conditions, { pageSize: 100, fieldNames: CLAIM_FIELDS });
  const match = existing.items.find(r => identity.every(name => text(r.fields?.[name]) === String(fields[name])));
  if (match) return { recordId: match.record_id, existing: true };
  if (existing.next) throw Error('Claim retry search is incomplete; do not risk a duplicate insert.');
  const token = await stableClaimToken(identity.map(name => fields[name]));
  // The ATL column is optional: missing, renamed or not text, the claim is saved without the name.
  const atl = atlName(claim.atlApprovedBy);
  let atlSkipped = false;
  if (atl) {
    let column = null;
    try { column = (await listFields(table)).find(field => field.field_name === CLAIM_ATL_FIELD); } catch (_) { }
    if (column?.type === 1) fields[CLAIM_ATL_FIELD] = atl;
    else atlSkipped = true;
  }
  // Search first, and reuse Lark's idempotency token on every uncertain retry.
  const record = await createRecord(table, fields, undefined, { clientToken: token });
  return { recordId: record.record_id, ...(atlSkipped ? { atlSkipped } : {}) };
}

export async function historyForCase(env, account, recordId) {
  if (!env?.LARK_TABLE_BONUS_CLAIM_LOG) throw Error('Bonus Claim Log is not configured.');
  const result = await searchPage(env.LARK_TABLE_BONUS_CLAIM_LOG, [
    { field_name: 'CA Record ID', operator: 'is', value: [recordId] },
    { field_name: 'LiveChat Account', operator: 'is', value: [account] },
  ], { pageSize: 100, automaticFields: true, fieldNames: CLAIM_FIELDS });
  return result;
}

export async function persistClaimHistory(env, body) {
  if (body.readOnly || body.preview || isTrainingWrite(body) || isTrainingRecord(body.caRecordId)) return [];
  if (!body.caRecordId || !body.accountKey) return ['Claim context is missing; Lark history is incomplete.'];
  if ('caseChatId' in body) body = { ...body, chatId: body.caseChatId };
  // The claim database is the main record. Not set up on this site, or it can be told neither now nor later: the Base table as before.
  if (claimServerOn(env) && isClaimLine(body)) {
    const sent = await sendClaim(env, body);
    if (sent === 'saved') return [];
    // An undo worked out here could differ from the one the database may have made: the widget sends it again instead.
    if (sent === 'no' && body.remove) throw Error('The undo could not be saved yet.');
  }
  try {
    const kv = env.UNKNOWN_TICKS;
    const key = `qa-claim-pending:${await stableClaimToken([body.accountKey, body.chatId, body.threadId || '', body.caRecordId, body.agentName, body.eventTime, body.remove ? 'undo' : body.claim?.program])}`;
    const prior = kv ? JSON.parse(await kv.get(key) || 'null') : null;
    if (prior?.done) return [];
    let claims = prior?.claims;
    if (!claims && body.remove) {
      if (!kv) throw Error('Undo history requires durable retry storage.');
      const page = await historyForCase(env, body.accountKey, body.caRecordId);
      if (page.next) throw Error('Claim history exceeds the bounded undo page; review is required.');
      const totals = new Map();
      for (const row of page.items) {
        if (text(row.fields?.['Agent Name']) !== body.agentName) continue;
        const program = text(row.fields?.Program).replace(/^undo:/, '');
        const current = totals.get(program) || { program, amount: 0, inquiry: text(row.fields?.Inquiry) };
        current.amount += Number(row.fields?.Amount) || 0;
        totals.set(program, current);
      }
      claims = [...totals.values()].filter(claim => claim.amount > 0).map(claim => ({ ...claim, program: `undo:${claim.program}`, amount: -claim.amount }));
    }
    claims ||= [body.claim];
    // Save the exact undo amounts before sending: later claims must not change a retried undo.
    const createdAt = prior?.createdAt || Date.now();
    const expiration = Math.floor((createdAt + RETENTION_MS) / 1000);
    const safeBody = { eventTime: body.eventTime, caRecordId: body.caRecordId, accountKey: body.accountKey, chatId: body.chatId, threadId: body.threadId || '', agentName: body.agentName, brand: body.brand || '', username: body.username || '', remove: body.remove === true };
    if (kv) await kv.put(key, JSON.stringify({ body: safeBody, claims, createdAt }), { expiration, metadata: { createdAt } });
    let atlSkipped = false;
    for (const claim of claims) atlSkipped = !!(await appendClaim(env, safeBody, claim)).atlSkipped || atlSkipped;
    if (kv) await kv.put(key, JSON.stringify({ done: true, createdAt }), { expiration, metadata: { createdAt } });
    if (atlSkipped) console.warn(`Bonus Claim Log: "${CLAIM_ATL_FIELD}" text column not found; ATL name skipped.`);
    return atlSkipped ? [ATL_NOT_SAVED] : [];
  } catch (_) {
    // No tokens, names, or claim payloads in warnings. A durable marker prevents a clean-looking export.
    try { await env.UNKNOWN_TICKS?.put(claimWarningKey(body.accountKey, body.caRecordId), 'Claim persistence failed or was uncertain.', { expirationTtl: RETENTION_SECONDS }); } catch (_) { }
    return ['Claim action completed, but Lark claim history is incomplete or uncertain.'];
  }
}
