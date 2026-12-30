// A save of a Customer Approaching row that Lark did not take. The widget sends it again by itself, but most agents work in an
// incognito window, which forgets everything when it is closed. So the site keeps a copy too, and sends it again when the same
// agent opens the widget (lark-stale-records.js). It is always for the row it was made for, and it never makes a row.
//   KV case-unsaved:<agent>:<record id> -> { body, since, tries, nextAt }
import { RETENTION_SECONDS } from './case-context.js';

const PREFIX = 'case-unsaved:', AT_ONCE = 5, FIRST_WAIT_MS = 60_000, LONGEST_WAIT_MS = 60 * 60_000;
const prefixOf = (agent) => `${PREFIX}${String(agent || '').trim().replace(/\s+/g, ' ').toLowerCase()}:`;

export async function keepSave(env, body) {
  const kv = env?.UNKNOWN_TICKS;
  if (!kv) return false;
  const key = `${prefixOf(body.agentName)}${body.recordId}`, { retry, ...kept } = body;
  try {
    // A failed retry only waits longer: the content of the last save by the agent stays.
    const known = JSON.parse((await kv.get(key)) || 'null'), tries = retry && known ? (known.tries || 0) + 1 : 0;
    await kv.put(key, JSON.stringify({ body: retry && known ? known.body : kept, since: known?.since || Date.now(), tries, nextAt: Date.now() + Math.min(FIRST_WAIT_MS * 2 ** tries, LONGEST_WAIT_MS) }), { expirationTtl: RETENTION_SECONDS });
    return true;
  } catch (error) { console.warn('Unsaved case not kept', String(error?.message || error).slice(0, 120)); return false; }
}
export async function dropSave(env, agent, recordId) {
  try { await env?.UNKNOWN_TICKS?.delete(`${prefixOf(agent)}${recordId}`); } catch (_) { /* The retry sees in Lark that nothing is left to do. */ }
}

// The rows of these that a save is still waiting for.
export async function keptSaves(env, agent, recordIds) {
  const kept = await Promise.all(recordIds.map((id) => Promise.resolve(env?.UNKNOWN_TICKS?.get(`${prefixOf(agent)}${id}`)).catch(() => null)));
  return new Set(recordIds.filter((_, i) => kept[i]));
}

// Sends what is due and answers with what is still not saved. `save`: lark-record.js.
export async function resendSaves(event, agent, save, { paused = false } = {}) {
  const kv = event.env?.UNKNOWN_TICKS, unsaved = [];
  if (!kv) return unsaved;
  try {
    const { keys } = await kv.list({ prefix: prefixOf(agent), limit: 50 });
    let sent = 0;
    for (const { name } of keys) {
      const kept = JSON.parse((await kv.get(name)) || 'null');
      if (!kept?.body?.recordId) continue;
      let open = true;
      if (!paused && kept.nextAt <= Date.now() && sent < AT_ONCE) {
        sent += 1;
        const answer = await save({ ...event, body: JSON.stringify({ ...kept.body, retry: true }) });
        open = answer.statusCode >= 500;
        if (open) sent = AT_ONCE; // Lark is still away: the others wait for the next time
      }
      const { recordId, username, brand, inquiry, releasedAmountRaw, chatLink } = kept.body;
      if (open) unsaved.push({ recordId, username: username || '', brand: brand || '', inquiry: inquiry || [], amount: String(releasedAmountRaw || ''), chatLink: chatLink || '', since: kept.since });
    }
  } catch (error) { console.warn('Unsaved cases not read', String(error?.message || error).slice(0, 120)); }
  return unsaved;
}
