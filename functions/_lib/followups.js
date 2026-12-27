import { RETENTION_MS } from './case-context.js';
import { chatRef, mytDay } from './exclusions.js';
import { TRAINING_USERNAME, isTrainingWrite } from './training.js';

// Ticket follow-up chats (the customer was updated about a ticket) need no Customer Approaching case. A small
// metadata-only record in UNKNOWN_TICKS lets SentryAI tell them apart from chats nobody logged.
//   followup:{YYYYMMDD MYT}:{lc1|lc2}:{threadId | c-chatId} -> "1", metadata { chatId, threadId, account, agent, ticketRef, ticketId, time, lastTime, times, timesTruncated? }
//   followupref:{account}:{threadId | c-chatId}             -> JSON { key, time, times, timesTruncated? } (finds the dated key again, so a chat keeps one key)
// Never store usernames, player names, the remark or tokens here.
export const FOLLOW_UP_PREFIX = 'followup:';
export const FOLLOW_UP_REF_PREFIX = 'followupref:';
export const MAX_TIMES = 20;
const MAX_METADATA_BYTES = 1024; // Cloudflare's limit for one key
const ACCOUNT = /^lc[12]$/;
const TICKET_REF = /^TK\d{10}$/;
const ID = /^[A-Za-z0-9_.-]{1,80}$/;
const clean = (value) => String(value ?? '').trim();

// The comment the widget writes for a finished follow-up (followUpComment in app.js), read from its last lines: the
// remark above them is free text. A test keeps the two in step.
const COMMENT = /^Follow-up done: customer updated\nRemark: [\s\S]*?(?:\nAgent: ([^\n]+))?\nTime: [^\n]+ \(Malaysia time\)\nChat: https:\/\/my\.livechatinc\.com\/chats\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/;
export function parseFollowUpComment(body) {
  const match = COMMENT.exec(clean(body).replace(/\r\n/g, '\n'));
  return match ? { agent: clean(match[1]), chatId: match[2], threadId: match[3] } : null;
}

// What the agent wrote for the customer's follow-up. For Lark only: it never goes into KV.
export const followUpRemark = (body) => clean(/^Follow-up done: customer updated\nRemark: ([\s\S]*?)(?:\nAgent: [^\n]+)?\nTime: [^\n]+\nChat: \S+$/.exec(clean(body).replace(/\r\n/g, '\n'))?.[1]);

// Nothing is written for the training player, whoever the ticket was raised by.
export function isTrainingTicket(ticket) {
  const fields = ticket?.fields && typeof ticket.fields === 'object' ? Object.values(ticket.fields) : [];
  return fields.some((value) => typeof value === 'string' && value.trim().toLowerCase() === TRAINING_USERNAME);
}

const validTimes = (list) => [...new Set((Array.isArray(list) ? list : []).map(Number).filter((at) => at > 0))].sort((a, b) => a - b);

// One key per chat, updated in place. The first follow-up time fixes the dated key and the 90-day expiry; every later
// one is added to times, so a follow-up after the department's Solved is seen even when there was one before it.
export async function putFollowUp(kv, record, now = Date.now()) {
  if (isTrainingWrite(record)) return { training: true };
  const [chatId, threadId, account, ticketRef] = [record.chatId, record.threadId, record.account, record.ticketRef].map(clean);
  const ref = chatRef(threadId, chatId);
  if (!kv || !ACCOUNT.test(account) || !TICKET_REF.test(ticketRef) || !ref || [chatId, threadId].some((id) => id && !ID.test(id))) return { skipped: true };
  const pointer = `${FOLLOW_UP_REF_PREFIX}${account}:${ref}`;
  let prior = null;
  try { prior = JSON.parse((await kv.get(pointer)) || 'null'); } catch (_) { }
  const priorTime = Number(prior?.time);
  const kept = priorTime > now - RETENTION_MS + 120_000 && priorTime <= now;
  const time = kept ? priorTime : now;
  const all = validTimes(kept ? [priorTime, ...(prior.times || []), now] : [now]);
  let times = all.slice(-MAX_TIMES);
  let timesTruncated = (kept && prior.timesTruncated === true) || times.length < all.length;
  const key = `${FOLLOW_UP_PREFIX}${mytDay(time)}:${account}:${ref}`;
  const expiration = Math.floor((time + RETENTION_MS) / 1000);
  const base = { chatId, threadId, account, agent: clean(record.agent).replace(/\s+/g, ' ').slice(0, 120), ticketRef, ticketId: clean(record.ticketId).slice(0, 40), time, lastTime: all.at(-1) };
  const withTimes = () => ({ ...base, times, ...(timesTruncated ? { timesTruncated } : {}) });
  while (times.length > 1 && new TextEncoder().encode(JSON.stringify(withTimes())).length > MAX_METADATA_BYTES) { times = times.slice(1); timesTruncated = true; }
  await kv.put(key, '1', { expiration, metadata: withTimes() });
  await kv.put(pointer, JSON.stringify({ key, time, times, ...(timesTruncated ? { timesTruncated } : {}) }), { expiration });
  return { key };
}

export function followUpItem(key) {
  const m = key?.metadata;
  if (!m || !ACCOUNT.test(m.account || '') || !TICKET_REF.test(m.ticketRef || '') || !Number(m.time)) return null;
  const nullable = (value) => clean(value) || null;
  // A record saved before every time was kept has only its first one.
  const time = Number(m.time), times = validTimes(m.times);
  return { chatId: nullable(m.chatId), threadId: nullable(m.threadId), account: m.account, agent: nullable(m.agent), ticketRef: m.ticketRef, ticketId: nullable(m.ticketId), time, lastTime: Number(m.lastTime) || times.at(-1) || time, times: times.length ? times : [time], timesTruncated: m.timesTruncated === true };
}
