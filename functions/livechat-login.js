// LiveChat logins that renew themselves. The widget signs in with a one-time code (op "connect"), asks for a fresh 8-hour
// login with its random key (op "renew"), and ends it on sign-out (op "end"). The part that can renew a login never
// reaches the browser: the greeting server keeps it, encrypted (greet-server/src/logins.js).
// Off until LIVECHAT_LOGIN_RENEWAL is "on" and the greeting server is set up: the widget then signs in as before.
import { adapt } from "./_lib/adapt.js";
import { askGreetServer } from "./_lib/greet-server.js";
import { oauthSettings } from "./livechat-oauth-config.js";

// A code works only once, so its answer is worth waiting for.
const TIMEOUT_MS = 12_000;
const KEY = /^[0-9a-f]{64}$/;
const clean = (value) => String(value ?? "").trim();
const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "POST required" });
  let input;
  try { input = JSON.parse(event.body || "{}"); } catch (_) { input = null; }
  const settings = oauthSettings(event.env);
  const client = settings.clients.find((item) => item.key === input?.accountKey);
  if (!client) return reply(400, { ok: false, error: "Bad request." });
  if (!settings.renewal) return reply(200, { ok: false, off: true, error: "Automatic renewal is not switched on." });
  let body;
  if (input.op === "connect") {
    body = { op: "connect", code: clean(input.code), verifier: clean(input.verifier), clientId: client.clientId, redirectUri: settings.redirectUri };
    if (!body.code || body.code.length > 2000 || !/^[\w.~-]{43,128}$/.test(body.verifier)) return reply(400, { ok: false, error: "Bad request." });
  } else if (input.op === "renew" || input.op === "end") {
    body = { op: input.op, key: clean(input.key), ...(input.op === "renew" && input.refused ? { refused: clean(input.refused).slice(0, 4000) } : {}) };
    if (!KEY.test(body.key)) return reply(400, { ok: false, error: "Bad request." });
  } else return reply(400, { ok: false, error: "Bad request." });
  const answer = await askGreetServer(event.env, "login", client.key, body, TIMEOUT_MS);
  if (!answer) return reply(503, { ok: false, temporary: true, error: "The login server did not answer." });
  if (input.op === "end") return reply(200, { ok: true });
  if (answer.ended) return reply(200, { ok: false, ended: true, error: "This login can no longer be renewed." });
  if (!answer.token) return reply(200, { ok: false, error: clean(answer.failed) || "LiveChat gave no login." });
  return reply(200, { ok: true, token: answer.token, expiresIn: answer.expiresIn, ...(answer.key ? { key: answer.key } : {}) });
}

export const onRequest = adapt(handler);
