import { timingSafeEqual } from 'node:crypto';
import { adapt } from './_lib/adapt.js';
import { listFields, getFieldOptionMap, searchPage, runAsBackgroundCall as runWithRequestStart, TABLE_CUSTOMER_APPROACHING } from './_lib/lark.js';
import { text, RETENTION_MS, RETENTION_DAYS } from './_lib/case-context.js';
import { CLAIM_FIELDS, claimWarningKey } from './_lib/claim-history.js';
import { askClaimServer, claimServerOn } from './_lib/claim-server.js';
import { cleanupServerOn, copiesCursor, copiesPage, deletedCases, nextCopies } from './_lib/cleanup-server.js';
import { CLAIM_ATL_FIELD, overAtlLimit } from './_lib/atl.js';
import { EXCLUSION_PREFIX, exclusionItem, mytDay } from './_lib/exclusions.js';
import { caseRowsOf, inBatches, sameChat, searchAny } from './_lib/case-chats.js';
import { FOLLOW_UP_PREFIX, followUpItem } from './_lib/followups.js';
import { decodeTicketsCursor, listTickets, resetTicketTimeline } from './_lib/ticket-timeline.js';

const CASE_FIELDS = ['Username', 'Brand', 'Agent Name', 'Inquiry', 'Status', 'Released amount', 'Chat ID', 'Thread ID', 'LiveChat Account', 'VIP Status', 'Player Tier at Lookup', 'Customer Gave ID', 'Ticket ID', 'Agent Acknowledgment For Double Bonus'];
const cache = new Map();
let busy = false;
export function resetExportCache() { cache.clear(); busy = false; resetTicketTimeline(); }
export function exportAuthorized(headers, key) {
  const supplied = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'x-export-key')?.[1];
  if (!key || typeof supplied !== 'string') return false;
  const a = Buffer.from(supplied), b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}
function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) throw Error('Dates must be YYYY-MM-DD.');
  const utc = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) throw Error('Invalid calendar date.');
  return utc - 8 * 3600000;
}
export function exportQuery(query = {}) {
  const from = day(query.from), to = day(query.to) + 86400000;
  if (to <= from) throw Error('to must not precede from.');
  const account = query.account;
  if (!['lc1', 'lc2', 'all'].includes(account)) throw Error('account must be lc1, lc2 or all.');
  const size = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isInteger(size) || size < 1 || size > 100) throw Error('limit must be 1–100.');
  if (String(query.cursor || '').length > 4096) throw Error('Invalid cursor.');
  const part = query.part === undefined ? 'all' : query.part;
  if (!['all', 'cases', 'exclusions', 'followUps', 'tickets'].includes(part)) throw Error('part must be all, cases, exclusions, followUps or tickets.');
  const exclusionsCursor = String(query.exclusionsCursor || '');
  if (exclusionsCursor && !decodeDayCursor(exclusionsCursor)) throw Error('Invalid exclusionsCursor.');
  const followUpsCursor = String(query.followUpsCursor || '');
  if (followUpsCursor && !decodeDayCursor(followUpsCursor)) throw Error('Invalid followUpsCursor.');
  const ticketsCursor = String(query.ticketsCursor || '');
  if (ticketsCursor && !decodeTicketsCursor(ticketsCursor)) throw Error('Invalid ticketsCursor.');
  return { from, to, account, size, cursor: String(query.cursor || ''), part, exclusionsCursor, followUpsCursor, ticketsCursor };
}

// Exclusions (Non-VVIP / No ID chats kept out of the CA table) and ticket follow-ups live in KV under
// {prefix}{YYYYMMDD MYT}:{account}:{chat}.
// The cursor is the day being listed plus the KV cursor inside that day.
const DAY_LIST_CALLS = 20;
function decodeDayCursor(value) {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return /^\d{8}$/.test(parsed?.d) && typeof (parsed.c ?? '') === 'string' && String(parsed.c ?? '').length <= 2048 ? { d: parsed.d, c: parsed.c || '' } : null;
  } catch (_) { return null; }
}
const encodeDayCursor = (d, c) => Buffer.from(JSON.stringify({ d, c: c || '' })).toString('base64url');
async function listByDay(kv, q, floor, { prefix, cursor, itemOf, label }) {
  if (!kv) return { items: null, next: null, incomplete: true, warnings: [`${label} records are unavailable (UNKNOWN_TICKS is not bound); treat the ${label.toLowerCase()} list as incomplete.`] };
  const warnings = [];
  const days = [];
  for (let at = floor; at < q.to; at += 86400000) days.push(mytDay(at));
  if (days.length && mytDay(q.to - 1) !== days.at(-1)) days.push(mytDay(q.to - 1));
  const start = cursor ? decodeDayCursor(cursor) : { d: days[0], c: '' };
  const items = [];
  let complete = true;
  // A cursor day that has since aged out of the window resumes at the first day still inside it.
  let index = start ? days.findIndex((d) => d >= start.d) : -1;
  if (index < 0) return { items, next: null, incomplete: false, warnings };
  let kvCursor = days[index] === start.d ? start.c : '';
  let calls = 0;
  try {
    while (index < days.length && items.length < q.size) {
      if (calls++ >= DAY_LIST_CALLS) break;
      const page = await kv.list({ prefix: `${prefix}${days[index]}:${q.account === 'all' ? '' : `${q.account}:`}`, limit: q.size - items.length, ...(kvCursor ? { cursor: kvCursor } : {}) });
      for (const key of page.keys || []) {
        const item = itemOf(key);
        if (!item) { complete = false; continue; }
        if (item.time < floor || item.time >= q.to) continue;
        items.push(item);
      }
      if (page.list_complete === false && page.cursor) kvCursor = page.cursor;
      else {
        // More keys but no cursor to reach them: the day is cut short.
        if (page.list_complete === false) complete = false;
        index += 1; kvCursor = '';
      }
    }
  } catch (_) {
    return { items: null, next: null, incomplete: true, warnings: [`${label} records could not be listed; treat the ${label.toLowerCase()} list as incomplete and retry.`] };
  }
  if (!complete) warnings.push(`Some ${label.toLowerCase()} records could not be read; treat the ${label.toLowerCase()} list as incomplete.`);
  // Incomplete means records are missing that paging will not return; more pages are announced by next alone.
  return { items, next: index < days.length ? encodeDayCursor(days[index], kvCursor) : null, incomplete: !complete, warnings };
}
export async function listExclusions(kv, q, floor) {
  const { items, next, incomplete, warnings } = await listByDay(kv, q, floor, { prefix: EXCLUSION_PREFIX, cursor: q.exclusionsCursor, itemOf: exclusionItem, label: 'Exclusion' });
  return { exclusions: items, exclusionsNext: next, exclusionsIncomplete: incomplete, warnings };
}
// Safety net: a chat with a case in the same range and account is not an exclusion. The cases are searched by the chats
// on this page, because a case can be on any page of the case list.
async function dropExcludedCases(env, list, q, floor) {
  if (!list.exclusions?.length || !TABLE_CUSTOMER_APPROACHING) return list;
  try {
    const deleted = (await deletedCases(env, { from: floor, to: q.to })).map((row) => ({ createdTime: row.created, chatId: row.chat, threadId: row.thread, account: row.account }));
    const cases = [...await caseRowsOf(list.exclusions), ...deleted].filter((row) => row.createdTime >= floor && row.createdTime < q.to && (q.account === 'all' || row.account === q.account));
    const exclusions = list.exclusions.filter((item) => !cases.some((row) => sameChat(row, item)));
    const dropped = list.exclusions.length - exclusions.length;
    return dropped ? { ...list, exclusions, warnings: [...list.warnings, `${dropped} exclusion(s) left out: the chat also has a case in this range.`] } : list;
  } catch (_) {
    return { ...list, warnings: [...list.warnings, 'Exclusions could not be compared with the cases; a chat may be in both lists.'] };
  }
}
export async function listFollowUps(kv, q, floor) {
  const { items, next, incomplete, warnings } = await listByDay(kv, q, floor, { prefix: FOLLOW_UP_PREFIX, cursor: q.followUpsCursor, itemOf: followUpItem, label: 'Follow-up' });
  return { followUps: items, followUpsNext: next, followUpsIncomplete: incomplete, warnings };
}
const nullable = value => text(value) || null;
function numberOrNull(value) { return value === '' || value === null || value === undefined ? null : Number.isFinite(Number(value)) ? Number(value) : null; }
// A select cell as text, whatever shape Lark sends: "A", ["A"], [{ text }], { id, text }, { name }, { value: [...] } or a
// bare option id, which is looked up in the column's options. An id nobody can name is counted, never returned.
const OPTION_ID = /^opt[A-Za-z0-9]{6,}$/;
const filled = (value) => (Array.isArray(value) ? value.some(filled) : value !== null && value !== undefined && String(value).trim() !== '');
export function selectTexts(value, options = new Map(), unresolved = () => {}) {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.flatMap((item) => selectTexts(item, options, unresolved));
  if (typeof value === 'object') {
    const key = ['value', 'text', 'name', 'text_arr'].find((part) => filled(value[part]));
    if (key) return selectTexts(value[key], options, unresolved);
    if (value.id === undefined) return [];
    const name = options.get(String(value.id));
    if (!name) unresolved();
    return name ? [name] : [];
  }
  const raw = String(value).trim();
  if (options.has(raw)) return [options.get(raw)];
  if (OPTION_ID.test(raw)) { unresolved(); return []; }
  return raw ? [raw] : [];
}
const optionNames = (field) => new Map((field?.property?.options || []).map((option) => [String(option.id), String(option.name ?? '').trim()]).filter(([, name]) => name));
// The column as it is named in Lark now: a stray space or other capitals must not empty it in the export.
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

export function exportRow(record, { inquiryOptions, statusOptions, unresolved } = {}) {
  const f = record.fields || {};
  const inquiry = selectTexts(f.Inquiry, inquiryOptions, unresolved);
  return {
    recordId: record.record_id, createdTime: Number(record.created_time) || null,
    agent: nullable(f['Agent Name']), brand: nullable(f.Brand), username: nullable(f.Username),
    inquiry: inquiry.length || (Array.isArray(f.Inquiry) && !f.Inquiry.length) ? inquiry : null, status: selectTexts(f.Status, statusOptions, unresolved).join(', ') || null,
    releasedAmount: numberOrNull(f['Released amount']), chatId: nullable(f['Chat ID']), threadId: nullable(f['Thread ID']),
    account: nullable(f['LiveChat Account']), vipStatus: nullable(f['VIP Status']), tierAtLookup: nullable(f['Player Tier at Lookup']),
    customerGaveId: nullable(f['Customer Gave ID']), ticketIds: text(f['Ticket ID']) ? text(f['Ticket ID']).split('\n').filter(Boolean) : null,
    doubleBonusAck: f['Agent Acknowledgment For Double Bonus'] === '' ? null : f['Agent Acknowledgment For Double Bonus'] ?? null,
  };
}
export function exportClaim(record) {
  const f = record.fields || {};
  const amount = numberOrNull(f.Amount);
  // atlApprovedBy null = no ATL name recorded. bonusOver300 follows the amount alone (an undo row is negative, so false).
  return { recordId: record.record_id, chatId: nullable(f['Chat ID']), threadId: nullable(f['Thread ID']), account: nullable(f['LiveChat Account']), agent: nullable(f['Agent Name']), brand: nullable(f.Brand), program: nullable(f.Program), inquiry: nullable(f.Inquiry), amount, time: numberOrNull(f['Claim Time']), caRecordId: nullable(f['CA Record ID']),
    atlApprovedBy: nullable(f[CLAIM_ATL_FIELD]), bonusOver300: overAtlLimit(amount) };
}
// The claims of every case on the page from the claim database: the same answer as claimsOfPage. null = the Base table still
// counts (the database is not set up on this site, or its first copy was not compared yet).
async function claimsOfDatabase(env, rows) {
  if (!claimServerOn(env)) return null;
  const found = new Map(), keyOf = (account, chatId) => JSON.stringify([account, chatId]);
  const answer = rows.length ? await askClaimServer(env, 'lines', { chats: [...new Set(rows.map((row) => row.chatId))] }, 15_000) : { ready: true, rows: [] };
  if (!answer?.rows) return answer?.ready === false ? null : () => null;
  for (const claim of answer.rows) {
    const key = keyOf(claim.fields['LiveChat Account'], claim.fields['Chat ID']);
    found.set(key, [...(found.get(key) || []), claim]);
  }
  return (row) => found.get(keyOf(row.account, row.chatId)) || [];
}
// The claims of every case on the page, in one search per 50 chats instead of one per case.
// Answers a function: the claim rows of a chat and account, or null when they could not be read.
// A batch that fails is tried once more in tens, so one bad chat does not cost fifty cases their claims; not when
// Lark is limiting calls, which more calls would only make worse.
const CLAIMS_PER_CASE = 100;
const SMALL_BATCH = 10;
async function claimsOfPage(table, rows, fieldNames = CLAIM_FIELDS) {
  const chats = [...new Set(rows.map((row) => row.chatId))];
  const found = new Map(), unread = new Set();
  const keyOf = (account, chatId) => JSON.stringify([account, chatId]);
  const read = async (batch) => {
    try {
      for (const claim of await searchAny(table, batch.map((chatId) => ({ field_name: 'Chat ID', operator: 'is', value: [chatId] })), fieldNames)) {
        const key = keyOf(text(claim.fields?.['LiveChat Account']), text(claim.fields?.['Chat ID']));
        if (!found.has(key)) found.set(key, []);
        found.get(key).push(claim);
      }
    } catch (error) {
      if (batch.length > SMALL_BATCH && !error?.rateLimited) { for (const part of inBatches(batch, SMALL_BATCH)) await read(part); }
      else for (const chatId of batch) unread.add(chatId);
    }
  };
  for (const batch of inBatches(chats)) await read(batch);
  return (row) => (unread.has(row.chatId) ? null : found.get(keyOf(row.account, row.chatId)) || []);
}
const reply = (statusCode, body) => ({ statusCode, headers: { 'Cache-Control': 'no-store', ...(statusCode === 429 ? { 'Retry-After': '30' } : {}) }, body: JSON.stringify(body) });

export async function handler(event) {
  if (!exportAuthorized(event.headers, event.env?.QA_EXPORT_KEY)) return reply(401, { ok: false, error: 'Unauthorized' });
  if (event.httpMethod !== 'GET') return reply(405, { ok: false, error: 'Method not allowed' });
  let q;
  try { q = exportQuery(event.queryStringParameters); } catch (error) { return reply(400, { ok: false, error: error.message }); }
  const env = event.env || {};
  const dateField = env.QA_EXPORT_CREATED_TIME_FIELD;
  const withCases = q.part === 'all' || q.part === 'cases';
  const withLists = q.part === 'all';
  if (withCases && (!dateField || !TABLE_CUSTOMER_APPROACHING)) return reply(503, { ok: false, error: 'Export table/date field is not configured.' });
  const key = JSON.stringify([env.LARK_BASE_APP_TOKEN, TABLE_CUSTOMER_APPROACHING, env.LARK_TABLE_BONUS_CLAIM_LOG, dateField, q]);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < 10000) return reply(200, cached.body);
  if (busy) return reply(429, { ok: false, error: 'An export is already running. Retry off-peak.' });
  busy = true;
  let lease;
  const kv = env.UNKNOWN_TICKS;
  try {
    const floor = Math.max(q.from, Date.now() - RETENTION_MS);
    // Exclusion-only and follow-up-only pages are KV reads (exclusions plus a few small case searches), so no lease.
    if (!withCases && q.part !== 'tickets') {
      const list = q.part === 'followUps' ? await listFollowUps(kv, q, floor) : await dropExcludedCases(env, await listExclusions(kv, q, floor), q, floor);
      const body = { ok: true, ...list, retentionDays: RETENTION_DAYS };
      if (!(list.exclusionsIncomplete || list.followUpsIncomplete)) {
        if (cache.size >= 8) cache.delete(cache.keys().next().value);
        cache.set(key, { at: Date.now(), body });
      }
      return reply(200, body);
    }
    // KV lease is advisory across isolates, NOT an atomic/distributed lock.
    if (kv) {
      if (await kv.get('qa-export:lease')) return reply(429, { ok: false, error: 'An export is already running.' });
      lease = crypto.randomUUID();
      await kv.put('qa-export:lease', lease, { expirationTtl: 60 });
    }
    if (q.part === 'tickets') {
      const list = await listTickets(env, q, floor);
      const body = { ok: true, ...list, retentionDays: RETENTION_DAYS };
      if (!list.ticketsIncomplete && !list.ticketsRetryAfter) {
        if (cache.size >= 8) cache.delete(cache.keys().next().value);
        cache.set(key, { at: Date.now(), body });
      }
      return reply(200, body);
    }
    const fields = await runWithRequestStart(() => listFields(TABLE_CUSTOMER_APPROACHING));
    const names = new Set(fields.map(f => f.field_name));
    if (!fields.some(f => f.field_name === dateField && f.type === 1001)) return reply(503, { ok: false, error: 'Export needs the configured automatic Created time field.' });
    if (q.account !== 'all' && !names.has('LiveChat Account')) return reply(503, { ok: false, error: 'LiveChat Account field is missing; account-scoped export is unavailable.' });
    const actual = new Map(CASE_FIELDS.map((name) => [name, names.has(name) ? name : fields.find((field) => sameName(field.field_name, name))?.field_name]).filter(([, name]) => name));
    const optionsOf = (name) => optionNames(fields.find((field) => field.field_name === actual.get(name)));
    let unresolvedOptions = 0;
    const shapes = { inquiryOptions: optionsOf('Inquiry'), statusOptions: optionsOf('Status'), unresolved: () => { unresolvedOptions += 1; } };
    const conditions = [
      { field_name: dateField, operator: 'isGreater', value: ['ExactDate', String(floor - 86400000)] },
      { field_name: dateField, operator: 'isLess', value: ['ExactDate', String(q.to)] },
      ...(q.account === 'all' ? [] : [{ field_name: 'LiveChat Account', operator: 'is', value: [q.account] }]),
    ];
    // First the table, then the rows the clean-up deleted from it. A row that is deleted between two pages can be in both.
    const copies = cleanupServerOn(env) ? copiesCursor(q.cursor) : null;
    const page = copies === null
      ? await runWithRequestStart(() => searchPage(TABLE_CUSTOMER_APPROACHING, conditions, { pageSize: q.size, pageToken: q.cursor, automaticFields: true, fieldNames: [...actual.values()] }))
      : await copiesPage(env, { from: floor, to: q.to, after: copies, limit: q.size }).then(({ rows, next }) => ({ items: rows, next: next && nextCopies(next) }));
    if (copies === null && !page.next && cleanupServerOn(env)) {
      // No answer: the next page asks again, so the list never ends without them.
      const some = await copiesPage(env, { from: floor, to: q.to, limit: 1, slim: true }).catch(() => null);
      if (!some || some.rows.length) page.next = nextCopies();
    }
    const claimTable = env.LARK_TABLE_BONUS_CLAIM_LOG;
    const rows = [];
    for (const record of page.items) {
      const row = exportRow({ ...record, fields: Object.fromEntries([...actual].map(([name, column]) => [name, record.fields?.[column]])) }, shapes);
      if (!row.createdTime || row.createdTime < floor || row.createdTime >= q.to || (q.account !== 'all' && row.account !== q.account)) continue;
      rows.push(row);
    }
    const joinable = (row) => row.chatId && row.account && (claimTable || claimServerOn(env));
    const fromDatabase = await claimsOfDatabase(env, rows.filter(joinable));
    // The optional ATL column is asked for only when the table has it: a search naming a missing column fails.
    let claimFieldNames = CLAIM_FIELDS;
    if (!fromDatabase && claimTable && rows.some(joinable)) {
      try { if ((await runWithRequestStart(() => listFields(claimTable))).some(f => f.field_name === CLAIM_ATL_FIELD)) claimFieldNames = [...CLAIM_FIELDS, CLAIM_ATL_FIELD]; } catch (_) { /* Claims are still exported, without ATL names. */ }
    }
    const claimsOf = fromDatabase || await claimsOfPage(claimTable, rows.filter(joinable), claimFieldNames);
    await Promise.all(rows.map(async (row) => {
      row.claims = [];
      row.claimsComplete = true;
      row.warnings = [];
      if (!joinable(row)) {
        row.claimsComplete = false;
        row.warnings.push('Claim history cannot be joined: account/chat or table configuration missing.');
      } else {
        try {
          const claims = claimsOf(row);
          if (!claims) throw Error('unread');
          row.claims = claims.slice(0, CLAIMS_PER_CASE).filter(c => Number(c.created_time) >= Date.now() - RETENTION_MS).map(exportClaim);
          if (claims.length > CLAIMS_PER_CASE) { row.claimsComplete = false; row.warnings.push('Claim history exceeds 100 entries; totals are partial.'); }
          const issue = await kv?.get(claimWarningKey(row.account, row.recordId));
          if (issue) { row.claimsComplete = false; row.warnings.push('Claim persistence previously failed or was uncertain.'); }
        } catch (_) { row.claimsComplete = false; row.warnings.push('Claim history could not be read.'); }
      }
      row.claimNetByProgram = {};
      for (const claim of row.claims) if (claim.program && claim.amount !== null) {
        const program = claim.program.replace(/^undo:/, '');
        row.claimNetByProgram[program] = Math.round(((row.claimNetByProgram[program] || 0) + claim.amount) * 100) / 100;
      }
    }));
    let inquiryOptions = null;
    try {
      const optionMap = await runWithRequestStart(() => getFieldOptionMap(TABLE_CUSTOMER_APPROACHING, actual.get('Inquiry') || 'Inquiry', undefined, { fresh: true, allowStale: false }));
      const options = Array.from(optionMap.values()).filter(Boolean);
      if (options.length) inquiryOptions = options;
    } catch (_) { /* Keep the case export available when inquiry metadata cannot load. */ }
    const body = { ok: true, rows, next: page.next || null, warnings: CASE_FIELDS.filter(f => !actual.has(f)).map(f => `Missing field: ${f}`), retentionDays: RETENTION_DAYS,
      inquiryOptions, ...(inquiryOptions === null ? { inquiryOptionsError: true } : {}) };
    if (unresolvedOptions) body.warnings.push(`${unresolvedOptions} Inquiry/Status option(s) could not be turned into text and were left out.`);
    if (withLists) {
      // Chats deliberately kept out of the CA table (Non-VVIP / No ID); paged separately with exclusionsCursor.
      const { warnings, ...excl } = await dropExcludedCases(env, await listExclusions(kv, q, floor), q, floor);
      Object.assign(body, excl);
      body.warnings.push(...warnings);
      // Ticket follow-up chats need no case either; paged separately with followUpsCursor.
      const { warnings: followUpWarnings, ...followUps } = await listFollowUps(kv, q, floor);
      Object.assign(body, followUps);
      body.warnings.push(...followUpWarnings);
      // Ticket times and status changes; paged separately with ticketsCursor.
      const { warnings: ticketWarnings, ...tickets } = await listTickets(env, q, floor);
      Object.assign(body, tickets);
      body.warnings.push(...ticketWarnings);
    }
    if (!body.ticketsRetryAfter) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(key, { at: Date.now(), body });
    }
    return reply(200, body);
  } catch (_) { return reply(503, { ok: false, error: 'Export unavailable; retry off-peak. No full-table fallback was attempted.' }); }
  finally {
    busy = false;
    if (lease) { try { if (await kv.get('qa-export:lease') === lease) await kv.delete('qa-export:lease'); } catch (_) { } }
  }
}
export const onRequest = adapt(handler);
