// Auto greeting (Auto FRT) settings kept on the server: the on/off switch and the four messages, one record per LiveChat
// login and account. Agents work in incognito windows, so nothing about these settings is kept in the browser.
// The agent is taken from the LiveChat login, never from the request.
// When the greeting server (greet-server/) is set up, a widget that knows about it (serverGreet) also hands its login and
// settings on to it, and asks it ("claim") before greeting a chat itself.
import { adapt } from "./_lib/adapt.js";
import { identifyAgent } from "./_lib/livechat-identity.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { greetServerOn, askGreetServer } from "./_lib/greet-server.js";

const ACCOUNT_KEYS = ["lc1", "lc2"];
const TEXT_KEYS = ["messageNew", "messageReturning", "replyTransferred", "replyReassigned"];
export const MESSAGE_MAX = 4000;
const VERIFY_TIMEOUT_MS = 6000;
// The store takes one write a second for the same record: a second Save right after the first is written a moment later.
const WRITE_RETRY_MS = 1100;
// A login checked a moment ago is not checked again for every load and save.
const KNOWN_TTL_MS = 5 * 60_000;
const known = new Map();
export function forgetKnownGreetAgents() { known.clear(); }

const clean = (value) => String(value ?? "").trim();
const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

export function cleanSettings(input) {
  const settings = { enabled: input?.enabled === true };
  for (const key of TEXT_KEYS) settings[key] = typeof input?.[key] === "string" ? input[key].slice(0, MESSAGE_MAX) : "";
  return settings;
}

async function agentLogin(env, accountKey, agentToken) {
  const key = `${accountKey}:${agentToken}`;
  const hit = known.get(key);
  if (hit && hit.expires > Date.now()) return { login: hit.login, ids: hit.ids };
  const who = await identifyAgent(env, accountKey, agentToken, { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    // The greeting server recognises an agent in a chat by email.
    ...(greetServerOn(env) ? { withEmail: true, pat: LIVECHAT_ACCOUNTS.find((item) => item.key === accountKey)?.pat || "" } : {}) });
  if (!who.ok) return { response: reply(who.temporary ? 503 : 401, { ok: false, ...(who.temporary ? { temporary: true } : { loginExpired: true }), error: who.error }) };
  if (known.size >= 200) known.delete(known.keys().next().value);
  known.set(key, { login: who.login, ids: who.identities, expires: Date.now() + KNOWN_TTL_MS });
  return { login: who.login, ids: who.identities };
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "POST required" });
  let input;
  try { input = JSON.parse(event.body || "{}"); } catch (_) { input = null; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply(400, { ok: false, error: "Bad request." });
  const accountKey = clean(input.accountKey);
  const agentToken = clean(input.agentToken);
  if (!ACCOUNT_KEYS.includes(accountKey) || !agentToken) return reply(401, { ok: false, loginExpired: true, error: "Connect LiveChat first." });
  const saving = input.op === "put";
  const claiming = input.op === "claim";
  if (claiming && !(clean(input.threadId) && clean(input.chatId))) return reply(400, { ok: false, error: "Bad request." });
  if (!saving && !claiming && input.op !== "get") return reply(400, { ok: false, error: "Bad request." });
  if (saving && (!input.settings || typeof input.settings !== "object" || Array.isArray(input.settings))) return reply(400, { ok: false, error: "Bad request." });
  if (saving && TEXT_KEYS.some((key) => String(input.settings[key] ?? "").length > MESSAGE_MAX)) return reply(400, { ok: false, error: `A message can be at most ${MESSAGE_MAX} characters.` });
  const kv = event.env?.UNKNOWN_TICKS;
  if (!kv) return reply(503, { ok: false, notConfigured: true, error: "The server has no place to keep greetings." });
  try {
    const who = await agentLogin(event.env, accountKey, agentToken);
    if (who.response) return who.response;
    if (claiming) {
      const answer = await askGreetServer(event.env, "claim", accountKey, { login: who.login, chatId: clean(input.chatId), threadId: clean(input.threadId), by: clean(input.by) });
      return answer ? reply(200, { ok: true, go: answer.go === true, done: answer.done === true }) : reply(503, { ok: false, temporary: true, error: "The greeting server did not answer." });
    }
    // Without an email the greeting server could not find this agent in any chat: the widget then greets by itself.
    // Switching off is always passed on.
    const tellServer = async (settings, at) => (input.serverGreet === true && (!settings.enabled || who.ids?.some((id) => id.includes("@")))
      ? askGreetServer(event.env, "sync", accountKey, { login: who.login, ids: who.ids, token: agentToken, settings, at }) : null);
    // Set up but not answering just now: the widget still asks before it greets, because the server may be greeting.
    const serverPart = (answer) => (answer || (input.serverGreet === true && greetServerOn(event.env))
      ? { server: { ready: Boolean(answer), hooks: answer?.hooks === true, log: Array.isArray(answer?.log) ? answer.log : [] } } : {});
    const key = `auto-greet:${accountKey}:${who.login.toLowerCase()}`;
    if (!saving) {
      const raw = await kv.get(key);
      const record = raw ? JSON.parse(raw) : null;
      const mine = { stored: Boolean(record), settings: cleanSettings(record?.settings), at: Number(record?.at) || 0 };
      const answer = await tellServer(mine.settings, mine.at);
      // Saved more recently through the other widget address: that is what the greeting server uses, so show it.
      const best = answer && Number(answer.at) > mine.at ? { stored: true, settings: cleanSettings(answer.settings), at: Number(answer.at) } : mine;
      return reply(200, { ok: true, login: who.login, ...best, ...serverPart(answer) });
    }
    const record = { settings: cleanSettings(input.settings), at: Date.now() };
    try { await kv.put(key, JSON.stringify(record)); } catch (_) {
      await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS));
      await kv.put(key, JSON.stringify(record));
    }
    const answer = await tellServer(record.settings, record.at);
    if (!answer && !record.settings.enabled && input.serverGreet === true && greetServerOn(event.env)) {
      return reply(503, { ok: false, temporary: true, error: "The greeting server could not be told to stop." });
    }
    return reply(200, { ok: true, login: who.login, stored: true, ...record, ...serverPart(answer) });
  } catch (err) {
    return reply(503, { ok: false, temporary: true, error: `The greetings on the server could not be reached (${clean(err?.message) || "no answer"}).` });
  }
}

export const onRequest = adapt(handler);
