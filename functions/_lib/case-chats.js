import { searchPage, runAsBackgroundCall, TABLE_CUSTOMER_APPROACHING } from './lark.js';
import { text } from './case-context.js';

// Lark takes at most 50 conditions in one filter (the shared queue's own player batches use the same number).
export const ANY_OF = 50;
const MAX_PAGES = 10;
export function inBatches(list, size = ANY_OF) {
  const batches = [];
  for (let i = 0; i < list.length; i += size) batches.push(list.slice(i, i + size));
  return batches;
}

// Every row that meets any of the conditions (one batch), read to the last page. It throws rather than return a part.
export async function searchAny(table, conditions, fieldNames) {
  const rows = new Map();
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await runAsBackgroundCall(() => searchPage(table, conditions, { conjunction: 'or', pageSize: 500, pageToken, automaticFields: true, fieldNames }));
    for (const row of result.items) rows.set(row.record_id, row);
    if (!result.next) return [...rows.values()];
    pageToken = result.next;
  }
  throw new Error('Too many rows for one batch');
}

const is = (field, id) => ({ field_name: field, operator: 'is', value: [id] });
// The case rows of these chats, as { recordId, createdTime, chatId, threadId, account }.
export async function caseRowsOf(chats) {
  const conditions = [
    ...[...new Set(chats.map((chat) => chat.threadId).filter(Boolean))].map((id) => is('Thread ID', id)),
    ...[...new Set(chats.map((chat) => chat.chatId).filter(Boolean))].map((id) => is('Chat ID', id)),
  ];
  const rows = [];
  for (const batch of inBatches(conditions)) rows.push(...await searchAny(TABLE_CUSTOMER_APPROACHING, batch, ['Chat ID', 'Thread ID', 'LiveChat Account']));
  return rows.map((row) => ({ recordId: row.record_id, createdTime: Number(row.created_time) || 0, chatId: text(row.fields?.['Chat ID']), threadId: text(row.fields?.['Thread ID']), account: text(row.fields?.['LiveChat Account']) }));
}

// The same conversation: by thread ID, or by chat ID when either side has no thread ID. An older row may have no account.
export const sameChat = (row, chat) => (!row.account || row.account === chat.account)
  && (row.threadId && chat.threadId ? row.threadId === chat.threadId : !!row.chatId && row.chatId === chat.chatId);
