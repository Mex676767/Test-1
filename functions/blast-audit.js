import { adapt } from "./_lib/adapt.js";
import { identifyAgent } from "./_lib/livechat-identity.js";

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const ACTIONS = new Set(["resume_chat", "send_event", "deactivate_chat", "add_user_to_chat", "remove_user_from_chat", "skip_ongoing"]);
const OUTCOMES = new Set(["attempt", "accepted", "failed_or_unknown", "skipped"]);
// A LiveChat login that was checked a moment ago is not checked again for every audit line: one blast writes about
// eight lines per chat. Only successful checks are remembered, for a few minutes, and only who the agent is.
const KNOWN_TTL_MS = 5 * 60_000;
const known = new Map();
export function forgetKnownAgents() { known.clear(); }
async function agentFor(env, accountKey, agentToken) {
  const key = `${accountKey}:${agentToken}`;
  const hit = known.get(key);
  if (hit && hit.expires > Date.now()) return hit.who;
  const who = await identifyAgent(env, accountKey, agentToken, { signal: AbortSignal.timeout(5000) });
  if (who.ok) {
    if (known.size >= 200) known.delete(known.keys().next().value);
    known.set(key, { who: { ok: true, login: who.login }, expires: Date.now() + KNOWN_TTL_MS });
  }
  return who;
}
const reply = (statusCode, data) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(data) });
export const RETENTION_SECONDS = 90 * 86400; // same 90 days as RETENTION_DAYS in _lib/case-context.js
function adminAllowed(event) {
  const expected = String(event.env?.SCAN_KEY || "").trim();
  const supplied = String(event.headers?.["x-scan-key"] || "").trim();
  if (!expected || expected.length !== supplied.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return diff === 0;
}

// A blast sends its lines in groups: one saved entry for many chats, because one per line was 6 to 10 saves a chat and the
// free plan allows 1,000 a day. The entry's metadata has a 4-letter mark per chat, so a search only opens the right ones.
const GROUP_LINES = 1000;
const GROUP_CHATS = 150; // 600 letters; KV allows 1,024 bytes of metadata
const MARK_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function chatMark(chatId) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < chatId.length; i++) hash = Math.imul(hash ^ chatId.charCodeAt(i), 0x01000193) >>> 0;
  return [0, 6, 12, 18].map((shift) => MARK_LETTERS[(hash >>> shift) & 63]).join("");
}
function hasMark(marks, mark) {
  for (let at = marks.indexOf(mark); at >= 0; at = marks.indexOf(mark, at + 1)) if (at % 4 === 0) return true;
  return false;
}
const groupPrefix = (accountKey) => `blast-audit:group:${accountKey}:`;
const optionalId = (value) => value === undefined || value === "" || ID.test(value);
const validLine = (line) => !!line && ID.test(line.chatId || "") && ID.test(line.id || "") && ID.test(line.runId || "")
  && ACTIONS.has(line.action) && OUTCOMES.has(line.outcome) && optionalId(line.requestedThreadId) && optionalId(line.messageId);

async function saveGroup(kv, body, agent) {
  const now = Date.now();
  const chats = new Set();
  const lines = [];
  for (const line of body.lines.slice(0, GROUP_LINES)) {
    if (!validLine(line)) continue;
    chats.add(line.chatId);
    if (chats.size > GROUP_CHATS) break;
    // The browser's clock may be wrong: it says how long ago it was, and never more than a week.
    const age = Math.min(Math.max(Number(line.ageMs) || 0, 0), 7 * 86400000);
    lines.push({ id: line.id, at: now - age, chatId: line.chatId, requestedThreadId: line.requestedThreadId || "", runId: line.runId,
      action: line.action, outcome: line.outcome, messageId: line.messageId || "" });
  }
  if (!lines.length) return 0;
  const marks = [...new Set(lines.map((line) => line.chatId))].map(chatMark).join("");
  const key = `${groupPrefix(body.accountKey)}${String(9999999999999 - now).padStart(13, "0")}:${crypto.randomUUID()}`;
  await kv.put(key, JSON.stringify({ agent, lines }), { metadata: { at: now, marks }, expirationTtl: RETENTION_SECONDS });
  return lines.length;
}

// Newest groups first, a part per request (cursor "group:…").
async function searchGroups(kv, accountKey, chatId, from) {
  const mark = chatMark(chatId);
  const names = [];
  let cursor = from;
  for (let part = 0; part < 2; part++) {
    const page = await kv.list({ prefix: groupPrefix(accountKey), limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys) if (hasMark(String(key.metadata?.marks || ""), mark)) names.push(key.name);
    cursor = page.list_complete ? "" : page.cursor;
    if (!cursor) break;
  }
  const events = new Map(); // by line: a group sent twice (its answer got lost) shows once
  for (const saved of await Promise.all(names.map((name) => kv.get(name)))) {
    const group = JSON.parse(saved || "null");
    for (const { id, ...line } of group?.lines || []) {
      if (line.chatId === chatId) events.set(`${line.runId}:${id}`, { ...line, agent: group.agent, account: accountKey, source: "blast-client" });
    }
  }
  return { events: [...events.values()].sort((a, b) => b.at - a.at), cursor };
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "POST required" });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { ok: false, error: "Invalid JSON" }); }
  const isGroup = body?.operation === "append_group";
  if (!body || !["lc1", "lc2"].includes(body.accountKey) || !(isGroup ? Array.isArray(body.lines) : ID.test(body.chatId || ""))) {
    return reply(400, { ok: false, error: "Account, login and valid chat ID required" });
  }
  try {
    let who;
    if (body.operation === "search") {
      if (!adminAllowed(event)) return reply(403, { ok: false, error: "Admin key required to view blast history" });
    } else {
      if (!body.agentToken) return reply(401, { ok: false, error: "LiveChat login required" });
      who = await agentFor(event.env, body.accountKey, body.agentToken);
      if (!who.ok) return reply(401, { ok: false, error: "Reconnect LiveChat to record blast history" });
    }
    const kv = event.env?.BLAST_AUDIT || event.env?.UNKNOWN_TICKS;
    if (!kv) return reply(503, { ok: false, error: "Blast history storage is not configured" });
    if (isGroup) return reply(200, { ok: true, saved: await saveGroup(kv, body, who.login) });
    const prefix = `blast-audit:${body.accountKey}:${body.chatId}:`;
    if (body.operation === "search") {
      if (body.cursor && (typeof body.cursor !== "string" || body.cursor.length > 4096)) return reply(400, { ok: false, error: "Invalid cursor" });
      let grouped = [];
      const from = String(body.cursor || "");
      if (!from || from.startsWith("group:")) {
        const found = await searchGroups(kv, body.accountKey, body.chatId, from.slice(6));
        if (found.cursor) return reply(200, { ok: true, events: found.events, cursor: `group:${found.cursor}` });
        grouped = found.events;
      }
      // Then the older entries of one line each (before 30 Dec 2026, or from a widget that was not refreshed yet).
      const page = await kv.list({ prefix, limit: 100, ...(from && !from.startsWith("group:") ? { cursor: from } : {}) });
      return reply(200, { ok: true, events: [...grouped, ...page.keys.map(key => key.metadata).filter(Boolean)], cursor: page.list_complete ? null : page.cursor });
    }
    if (body.operation !== "append" || !ACTIONS.has(body.action) || !OUTCOMES.has(body.outcome)
      || !ID.test(body.eventId || "") || !ID.test(body.runId || "")
      || (body.requestedThreadId && !ID.test(body.requestedThreadId))
      || (body.messageId && !ID.test(body.messageId))) return reply(400, { ok: false, error: "Invalid audit event" });
    const at = Date.now();
    // Whitelist metadata: never store tokens, message text, images or arbitrary error payloads.
    const record = { at, agent: who.login, account: body.accountKey, chatId: body.chatId,
      requestedThreadId: body.requestedThreadId || "", runId: body.runId, action: body.action,
      outcome: body.outcome, messageId: body.messageId || "", source: "blast-client" };
    const key = `${prefix}${String(9999999999999 - at).padStart(13, "0")}:${crypto.randomUUID()}`;
    await kv.put(key, "1", { metadata: record, expirationTtl: RETENTION_SECONDS });
    return reply(200, { ok: true });
  } catch { return reply(503, { ok: false, error: "Blast history is temporarily unavailable" }); }
}

export const onRequest = adapt(handler);
