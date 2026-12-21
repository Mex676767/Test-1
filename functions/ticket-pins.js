// Pinned tickets kept on the server, per Agent Name: the same pins in both LiveChat accounts and in every browser.
// The agent is taken from the LiveChat login (never from the request), and agents may pin as many as they like (TICKET_PIN_CEILING
// only guards the stored value against a runaway list); each pin is a ticket reference with the few fields its row shows.
import { adapt } from "./_lib/adapt.js";
import { identifyAgent } from "./_lib/livechat-identity.js";
import { TABLE_AGENT_LOGINS } from "./_lib/lark.js";
import { bindingFor, readBindings } from "./agent-login.js";

export const TICKET_PIN_CEILING = 2000;
const ACCOUNT_KEYS = ["lc1", "lc2"];
const FIELD_KEYS = ["status", "query_type", "title", "member_id", "member_platform", "brand"];
const REF = /^[A-Za-z0-9_.:#-]{1,60}$/;
const VERIFY_TIMEOUT_MS = 10_000;
// A login checked a moment ago is not checked again for every pin and every sync.
const KNOWN_TTL_MS = 5 * 60_000;
const known = new Map();
export function forgetKnownPinAgents() { known.clear(); }

const clean = (value) => String(value ?? "").trim();
const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function agentName(env, accountKey, agentToken) {
  const key = `${accountKey}:${agentToken}`;
  const hit = known.get(key);
  if (hit && hit.expires > Date.now()) return { name: hit.name };
  const who = await withTimeout(identifyAgent(env, accountKey, agentToken), VERIFY_TIMEOUT_MS, "LiveChat did not answer in time.");
  if (!who.ok) return { response: reply(who.temporary ? 503 : 401, { ok: false, ...(who.temporary ? { temporary: true } : { loginExpired: true }), error: who.error }) };
  let bound = bindingFor(await withTimeout(readBindings({ cached: true }), VERIFY_TIMEOUT_MS, "The agent list did not answer in time."), accountKey, who.login);
  if (!bound) bound = bindingFor(await withTimeout(readBindings(), VERIFY_TIMEOUT_MS, "The agent list did not answer in time."), accountKey, who.login);
  if (!bound) return { response: reply(200, { ok: false, noAgentName: true, error: "Your LiveChat login has no Agent Name yet, so pins stay in this browser." }) };
  if (known.size >= 200) known.delete(known.keys().next().value);
  known.set(key, { name: bound.name, expires: Date.now() + KNOWN_TTL_MS });
  return { name: bound.name };
}

function text(value, max) {
  return typeof value === "string" || typeof value === "number" ? String(value).slice(0, max) : "";
}

export function cleanPins(input) {
  const seen = new Set();
  const pins = [];
  for (const pin of Array.isArray(input) ? input : []) {
    const ref = typeof pin?.ref === "string" ? pin.ref : "";
    if (!REF.test(ref) || seen.has(ref)) continue;
    seen.add(ref);
    const fields = {};
    for (const key of FIELD_KEYS) {
      const value = text(pin.fields?.[key], 200);
      if (value) fields[key] = value;
    }
    pins.push({ ref, fields, updatedAt: text(pin.updatedAt, 40), createdAt: text(pin.createdAt, 40), at: Number(pin.at) > 0 ? Math.floor(Number(pin.at)) : 0 });
    if (pins.length >= TICKET_PIN_CEILING) break;
  }
  return pins;
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "POST required" });
  let input;
  try { input = JSON.parse(event.body || "{}"); } catch (_) { input = null; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply(400, { ok: false, error: "Bad request." });
  const accountKey = clean(input.accountKey);
  const agentToken = clean(input.agentToken);
  if (!ACCOUNT_KEYS.includes(accountKey) || !agentToken) return reply(401, { ok: false, loginExpired: true, error: "Connect LiveChat first." });
  if (!["get", "put"].includes(input.op)) return reply(400, { ok: false, error: "Bad request." });
  const kv = event.env?.UNKNOWN_TICKS;
  if (!kv || !TABLE_AGENT_LOGINS) return reply(200, { ok: false, notConfigured: true, error: "Pinned tickets cannot be kept on the server here, so they stay in this browser." });
  try {
    const who = await agentName(event.env, accountKey, agentToken);
    if (who.response) return who.response;
    const key = `ticket-pins:${who.name.toLowerCase()}`;
    let stored = null;
    try { stored = JSON.parse((await kv.get(key)) || "null"); } catch (_) { stored = null; }
    const current = { pins: cleanPins(stored?.pins), at: Number(stored?.at) > 0 ? Number(stored.at) : 0 };
    if (input.op === "get") return reply(200, { ok: true, ...current });
    const at = Number(input.at);
    // A clock far in the future would win over every later change.
    if (!(at > 0) || at > Date.now() + 5 * 60_000) return reply(400, { ok: false, error: "Bad request." });
    // Another browser changed the pins after this one last looked: its list is the answer.
    if (current.at > at) return reply(200, { ok: true, stale: true, ...current });
    const next = { pins: cleanPins(input.pins), at: Math.floor(at) };
    await kv.put(key, JSON.stringify(next));
    return reply(200, { ok: true, ...next });
  } catch (err) {
    return reply(503, { ok: false, temporary: true, error: clean(err?.message) || "Pinned tickets could not be reached." });
  }
}

export const onRequest = adapt(handler);
