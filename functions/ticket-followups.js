import { adapt } from "./_lib/adapt.js";
import { mytDay } from "./_lib/exclusions.js";
import { FOLLOW_UP_PREFIX, followUpItem } from "./_lib/followups.js";
import { json } from "./_lib/tickets.js";

// Tickets whose customer an agent followed up with in the last 24 hours, for the "Followed up" tag on the ticket
// list. Read from the follow-up records ticket-comment.js keeps in KV (ticket ref, agent name and time only): no
// ticket-system or Lark traffic. A chat keeps the time of its first follow-up, so that is the time shown.
export const RECENT_MS = 24 * 60 * 60_000;
const LIST_CALLS = 6;

export async function recentFollowUps(kv, now = Date.now()) {
  const floor = now - RECENT_MS;
  const latest = new Map();
  let calls = 0;
  for (const day of new Set([mytDay(floor), mytDay(now)])) {
    let cursor = "";
    do {
      if (calls++ >= LIST_CALLS) break;
      const page = await kv.list({ prefix: `${FOLLOW_UP_PREFIX}${day}:`, ...(cursor ? { cursor } : {}) });
      for (const key of page.keys || []) {
        const item = followUpItem(key);
        if (!item || item.time < floor || item.time > now) continue;
        if (!latest.has(item.ticketRef) || latest.get(item.ticketRef).time < item.time) latest.set(item.ticketRef, { ref: item.ticketRef, time: item.time, agent: item.agent });
      }
      cursor = page.list_complete === false && page.cursor ? page.cursor : "";
    } while (cursor);
  }
  return [...latest.values()].sort((a, b) => b.time - a.time);
}

export async function handler(event) {
  if (event.httpMethod !== "GET") return json(405, { ok: false, error: "Method not allowed" });
  const kv = event.env?.UNKNOWN_TICKS;
  if (!kv) return json(200, { ok: true, items: [], windowMs: RECENT_MS });
  try {
    return json(200, { ok: true, items: await recentFollowUps(kv), windowMs: RECENT_MS }, { "Cache-Control": "no-store" });
  } catch (_) {
    return json(200, { ok: false, error: "Follow-up records could not be read." });
  }
}

export const onRequest = adapt(handler);
