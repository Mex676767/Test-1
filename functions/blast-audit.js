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

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "POST required" });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { ok: false, error: "Invalid JSON" }); }
  if (!body || !["lc1", "lc2"].includes(body.accountKey) || !ID.test(body.chatId || "")) {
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
    const prefix = `blast-audit:${body.accountKey}:${body.chatId}:`;
    if (body.operation === "search") {
      if (body.cursor && (typeof body.cursor !== "string" || body.cursor.length > 4096)) return reply(400, { ok: false, error: "Invalid cursor" });
      const page = await kv.list({ prefix, limit: 100, ...(body.cursor ? { cursor: body.cursor } : {}) });
      return reply(200, { ok: true, events: page.keys.map(key => key.metadata).filter(Boolean), cursor: page.list_complete ? null : page.cursor });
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
