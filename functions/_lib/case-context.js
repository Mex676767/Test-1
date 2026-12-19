import { getRecord, listFields, updateRecord, toDisplay, TABLE_CUSTOMER_APPROACHING } from './lark.js';
import { parseChatLink } from './ca-row.js';
import { isTrainingWrite, isTrainingRecord } from './training.js';
import { stableToken } from './idempotency.js';

export const CONTEXT_FIELDS = ['Chat ID', 'Thread ID', 'LiveChat Account', 'Player Tier at Lookup', 'VIP Status', 'Customer Gave ID', 'Ticket ID'];
// How long app records are kept, counted from creation: Customer Approaching rows, Bonus Claim Log rows, the KV logs,
// Blast audit entries and ticket images. The daily cleanup (.github/workflows/retention-cleanup.yml) deletes older ones.
export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 86400000;
export const RETENTION_SECONDS = RETENTION_MS / 1000;
export const text = value => toDisplay(value).trim();
export function contextFields(body) {
  const parsed = parseChatLink(body.chatLink || body.link);
  const fields = {};
  const chat = ('caseChatId' in body ? body.caseChatId : body.chatId) || parsed.chatId;
  const thread = body.threadId || parsed.threadId;
  const account = body.accountKey || body.chatAccess?.accountKey;
  if (chat) fields['Chat ID'] = String(chat);
  if (thread) fields['Thread ID'] = String(thread);
  if (/^lc[12]$/.test(account || '')) fields['LiveChat Account'] = account;
  return fields;
}

// New metadata must never make an otherwise valid agent action fail.
export async function supportedFields(table, fields, warnings = []) {
  try {
    const catalog = await listFields(table);
    const names = new Set(catalog.map(field => field.field_name));
    const result = {};
    for (const [name, value] of Object.entries(fields)) {
      if (names.has(name)) result[name] = value;
      else warnings.push(`Missing Lark field: ${name}`);
    }
    return result;
  } catch (_) {
    warnings.push('Lark field catalog unavailable; additional logging fields were skipped.');
    return {};
  }
}

// `prior`: the row's current fields when the caller already knows them (a row it created in this request), so the
// row is not read again and the snapshot and the chat details go out as ONE update instead of a read and two updates.
export async function saveCaseContext(body, { snapshot, customerGaveId, ticketLine, prior: known } = {}) {
  const warnings = [];
  if (body.readOnly || body.preview || isTrainingWrite(body) || isTrainingRecord(body.caRecordId)) return warnings;
  const id = body.recordId || body.caRecordId;
  if (!id) return warnings;
  try {
    const requested = { ...contextFields(body), ...(snapshot ? { 'VIP Status': snapshot.status, 'Player Tier at Lookup': snapshot.tier || '' } : {}), ...(customerGaveId ? { 'Customer Gave ID': customerGaveId } : {}), ...(ticketLine ? { 'Ticket ID': ticketLine } : {}) };
    const available = await supportedFields(TABLE_CUSTOMER_APPROACHING, requested, warnings);
    if (!Object.keys(available).length) {
      for (const warning of warnings) console.warn(warning);
      return warnings;
    }
    const record = known ? { fields: known } : await getRecord(TABLE_CUSTOMER_APPROACHING, id);
    if (isTrainingWrite({ username: text(record.fields?.Username), recordId: id })) return warnings;
    const prior = record.fields || {};
    if (!body.agentName || text(prior['Agent Name']) !== body.agentName.trim()) {
      return ['Case metadata not saved: case ownership could not be verified.'];
    }
    const fields = contextFields(body);
    // A nonblank status is the snapshot marker, including Unknown.
    let frozen = null;
    if (snapshot && !text(prior['VIP Status']) && 'VIP Status' in available) {
      frozen = { 'VIP Status': snapshot.status };
      if ('Player Tier at Lookup' in available && !text(prior['Player Tier at Lookup'])) frozen['Player Tier at Lookup'] = snapshot.tier || '';
      // Concurrent first lookups share an idempotency key; snapshots bypass update batching.
      if (!known) await updateRecord(TABLE_CUSTOMER_APPROACHING, id, frozen, undefined, { clientToken: await stableToken(['lookup-snapshot', TABLE_CUSTOMER_APPROACHING, id]) });
    }
    if (customerGaveId === 'Yes' || customerGaveId === 'No') fields['Customer Gave ID'] = customerGaveId;
    if (ticketLine) fields['Ticket ID'] = [...new Set([...text(prior['Ticket ID']).split('\n').filter(Boolean), ticketLine])].join('\n');
    const safe = Object.fromEntries(Object.entries(fields).filter(([name, value]) => name in available && text(prior[name]) !== String(value)));
    if (known && frozen) await updateRecord(TABLE_CUSTOMER_APPROACHING, id, { ...frozen, ...safe }, undefined, { clientToken: await stableToken(['lookup-snapshot', TABLE_CUSTOMER_APPROACHING, id]) });
    else if (Object.keys(safe).length) await updateRecord(TABLE_CUSTOMER_APPROACHING, id, safe);
  } catch (_) { warnings.push('Additional case logging could not be saved.'); }
  for (const warning of warnings) console.warn(warning);
  return warnings;
}

export function vipSnapshot(pnl) {
  return { status: pnl?.pnlRecordId ? 'VVIP' : pnl?.notVip === true ? 'Non-VVIP' : 'Unknown', tier: pnl?.tier || '' };
}
