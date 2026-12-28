// The admin page's "Player Profile" section: the problem list and the two switches (kept by the profile Worker).
// Only a LiveChat login whose email is in PROFILE_ADMIN_EMAILS may use it. LiveChat itself says whose login it is; an empty
// list means nobody.
import { adapt } from "./_lib/adapt.js";
import { signedInAdmin } from "./_lib/admin-login.js";
import { askProfileServer, forgetSwitches, outboxSize, profileServerOn, sendOutbox } from "./_lib/profile-server.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const allowed = (env) => String(env?.PROFILE_ADMIN_EMAILS || "").toLowerCase().split(/[\s,;]+/).filter((item) => item.includes("@"));

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  const { env } = event;
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (_) { return reply(400, { ok: false, error: "Invalid request." }); }
  const who = await signedInAdmin(env, body);
  if (!who.ok) return reply(who.status, { ok: false, loginRequired: who.status === 401, error: who.error });
  if (!allowed(env).includes(String(who.name || "").trim().toLowerCase())) return reply(403, { ok: false, notAdmin: true, error: "Your LiveChat login is not on the Player Profile admin list." });
  if (!profileServerOn(env)) return reply(503, { ok: false, error: "The Player Profile server is not set up yet (PROFILE_SERVER_URL and PROFILE_SECRET)." });

  let answer;
  switch (body.action) {
    case "list": await sendOutbox(env, { force: true }); answer = await askProfileServer(env, "overview", {}, 10_000); break;
    case "switch":
      if (!["read", "write"].includes(body.name) || typeof body.on !== "boolean") return reply(400, { ok: false, error: "Unknown switch." });
      if (body.confirmed !== true) return reply(400, { ok: false, error: "Confirm the change first." });
      answer = await askProfileServer(env, "switch", { name: body.name, on: body.on, by: who.name }, 15_000);
      forgetSwitches();
      break;
    case "retry": answer = await askProfileServer(env, "resolve", { id: String(body.id || ""), how: "retry" }, 60_000); break;
    case "accept":
      if (body.confirmed !== true) return reply(400, { ok: false, error: "Confirm the change first." });
      answer = await askProfileServer(env, "resolve", { id: String(body.id || ""), how: "accept", by: who.name }, 60_000);
      break;
    default: return reply(400, { ok: false, error: "Unknown action." });
  }
  if (!answer) return reply(502, { ok: false, error: "The Player Profile server did not answer. Press Refresh to see the current state." });
  if (answer.refused) return reply(400, { ok: false, error: answer.error || "The Player Profile server refused this." });
  return reply(200, { ...answer, ok: true, you: who.name, waiting: await outboxSize(env) });
}

export const onRequest = adapt(handler);
