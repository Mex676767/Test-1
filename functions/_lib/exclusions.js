import { RETENTION_MS } from './case-context.js';

// Chats that are deliberately NOT stored in the Customer Approaching table (confirmed Non-VVIP, or the
// customer gave no ID) get a small metadata-only record in the UNKNOWN_TICKS KV store instead, so Luna and
// QA can still tell them apart from chats nobody logged.
//   excl:{YYYYMMDD MYT}:{lc1|lc2}:{threadId | c-chatId}  -> "1", metadata { chatId, threadId, account, agent, brand, reason, time }
//   exclref:{threadId | c-chatId}                       -> JSON { key, time, meta } (finds the dated key again, so a chat keeps one key)
// Never store usernames, player names, DOB, notes or tokens here.
export const EXCLUSION_REASONS = ['Non-VVIP', 'No ID'];
export const EXCLUSION_PREFIX = 'excl:';
export const EXCLUSION_REF_PREFIX = 'exclref:';
const ACCOUNT = /^lc[12]$/;
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const clean = (value) => String(value ?? '').trim();

export const chatRef = (threadId, chatId) => clean(threadId) || (clean(chatId) ? `c-${clean(chatId)}` : '');
export const mytDay = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
export const exclusionKey = (day, account, ref) => `${EXCLUSION_PREFIX}${day}:${account}:${ref}`;
export const exclusionRefKey = (ref) => `${EXCLUSION_REF_PREFIX}${ref}`;
// Anything else is not a reason: it must never turn into "No ID", which means the customer gave no username or UID.
export const exclusionReason = (value) => (EXCLUSION_REASONS.includes(value) ? value : null);
export const NO_REASON_WARNING = 'The reason for the Unknown tick is not known, so no exclusion record was written.';

function refsFor({ threadId, chatId }) {
  return [...new Set([clean(threadId), clean(chatId) ? `c-${clean(chatId)}` : ''].filter((ref) => ref && ID.test(ref.replace(/^c-/, ''))))];
}

async function readRef(kv, ref) {
  try { return JSON.parse((await kv.get(exclusionRefKey(ref))) || 'null'); } catch (_) { return null; }
}

// One key per chat, updated in place. The first exclusion time fixes the dated key and the 45-day expiry.
export async function putExclusion(kv, { chatId, threadId, account, agent, brand, reason }, now = Date.now()) {
  if (!exclusionReason(reason)) return { skipped: NO_REASON_WARNING };
  const ref = chatRef(threadId, chatId);
  if (!ref) return { skipped: 'No chat id to key the exclusion by.' };
  if (!ACCOUNT.test(clean(account))) return { skipped: 'The LiveChat account (lc1/lc2) is unknown, so no exclusion record was written.' };
  const meta = {
    chatId: clean(chatId), threadId: clean(threadId), account: clean(account),
    agent: clean(agent).replace(/\s+/g, ' ').slice(0, 120), brand: clean(brand).slice(0, 40), reason: exclusionReason(reason),
  };
  const prior = await readRef(kv, ref);
  let key = prior?.key;
  let time = Number(prior?.time) || now;
  if (key && !key.startsWith(`${EXCLUSION_PREFIX}${mytDay(time)}:${meta.account}:`)) {
    // The account changed (or the ref is damaged): move the record rather than keep two.
    await kv.delete(key);
    key = null;
    time = now;
  }
  const expiration = Math.floor((time + RETENTION_MS) / 1000);
  if (expiration <= Math.floor(now / 1000) + 60) {
    if (key) await kv.delete(key);
    await kv.delete(exclusionRefKey(ref));
    return { skipped: 'The exclusion is past the 45-day retention window.' };
  }
  key ||= exclusionKey(mytDay(time), meta.account, ref);
  const metadata = { ...meta, time };
  // An unchanged record is not rewritten: KV allows about one write per second to a key.
  if (prior?.key === key && JSON.stringify(prior.meta) === JSON.stringify(metadata)) return { key, unchanged: true };
  await kv.put(key, '1', { expiration, metadata });
  await kv.put(exclusionRefKey(ref), JSON.stringify({ key, time, meta: metadata }), { expiration });
  return { key };
}

// sweep: KV can answer an old "no such key" for up to a minute, so an explicit untick also deletes the keys the chat
// would have had today or yesterday, without relying on reading its pointer first.
export async function clearExclusion(kv, ids, { sweep = false, now = Date.now() } = {}) {
  const cleared = [];
  if (sweep) {
    for (const ref of refsFor(ids)) {
      await Promise.all([now, now - 86400000].flatMap((at) => ['lc1', 'lc2'].map((account) => kv.delete(exclusionKey(mytDay(at), account, ref)))));
    }
  }
  for (const ref of refsFor(ids)) {
    const prior = await readRef(kv, ref);
    if (!prior && !sweep) continue;
    if (prior?.key) await kv.delete(prior.key);
    await kv.delete(exclusionRefKey(ref));
    if (prior?.key) cleared.push(prior.key);
  }
  return cleared;
}

// An exclusion record or an Unknown tick (any agent) marks a chat that is intentionally not in the CA table.
export async function chatExclusion(kv, ids) {
  if (!kv) return null;
  const refs = refsFor(ids);
  for (const ref of refs) {
    const prior = await readRef(kv, ref);
    if (prior?.key) return { source: 'exclusion', ...(prior.meta || {}) };
  }
  for (const ref of refs) {
    const ticks = await kv.list({ prefix: `t:${ref}:`, limit: 1 });
    const tick = ticks.keys?.[0];
    if (tick) return { source: 'tick', threadId: tick.metadata?.threadId || '', chatId: tick.metadata?.chatId || '', agent: tick.metadata?.agent || '' };
  }
  return null;
}

export function exclusionItem(key) {
  const m = key?.metadata;
  if (!m || !EXCLUSION_REASONS.includes(m.reason) || !ACCOUNT.test(m.account || '') || !Number(m.time)) return null;
  const nullable = (value) => clean(value) || null;
  return { chatId: nullable(m.chatId), threadId: nullable(m.threadId), account: m.account, agent: nullable(m.agent), brand: nullable(m.brand), reason: m.reason, time: Number(m.time) };
}
