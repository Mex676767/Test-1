// The admin page's "Player Profile" section: the player table, the problem list and the switches (kept by the profile
// Worker). Every action is checked here: only a LiveChat admin or a Leader (functions/_lib/profile-access.js).
import { adapt } from "./_lib/adapt.js";
import { cleanName, NAME_MAX } from "./_lib/player-profile.js";
import { profileAccess } from "./_lib/profile-access.js";
import { askProfileServer, forgetSwitches, outboxSize, profileServerOn, sendOutbox } from "./_lib/profile-server.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const rowId = (id) => (/^rec[A-Za-z0-9]{4,40}$/.test(id || "") ? id : "");

function table(answer) {
  if (!answer) return reply(502, { ok: false, error: "The Player Profile server did not answer. Try again in a moment." });
  if (answer.refused) return reply(400, { ok: false, error: answer.error || "The Player Profile server refused this." });
  return reply(200, { ...answer, ok: true });
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  const { env } = event;
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (_) { return reply(400, { ok: false, error: "Invalid request." }); }
  const who = await profileAccess(env, body);
  if (!who.ok) return reply(who.status, { ok: false, loginRequired: who.status === 401, ...(who.notAdmin ? { notAdmin: true } : {}), error: who.error });
  const by = { by: who.name, via: who.via };
  if (!profileServerOn(env)) return reply(503, { ok: false, error: "The Player Profile server is not set up yet (PROFILE_SERVER_URL and PROFILE_SECRET)." });

  let answer;
  switch (body.action) {
    // The player table and one player: the numbers go straight back, without the rest of the section.
    case "players": {
      const { q, group, brand, tier, vip, former, inquiry, lastFrom, lastTo, sort, down, page } = body.query || {};
      return table(await askProfileServer(env, "players", { q, group, brand, tier, vip, former, inquiry, lastFrom, lastTo, sort, down: down === true, page }, 15_000));
    }
    case "player": return table(await askProfileServer(env, "player", { id: rowId(body.id) }, 15_000));
    case "refresh": return table(await askProfileServer(env, "refresh", {}, 15_000));
    case "rename":
      if (!cleanName(body.name)) return reply(400, { ok: false, error: `Enter a name between 1 and ${NAME_MAX} characters on one line.` });
      return table(await askProfileServer(env, "rename", { id: rowId(body.id), name: cleanName(body.name) }, 45_000));
    case "list": await sendOutbox(env, { force: true }); answer = await askProfileServer(env, "overview", {}, 10_000); break;
    case "switch":
      if (!["read", "write", "inquiries"].includes(body.name) || typeof body.on !== "boolean") return reply(400, { ok: false, error: "Unknown switch." });
      if (body.confirmed !== true) return reply(400, { ok: false, error: "Confirm the change first." });
      answer = await askProfileServer(env, "switch", { name: body.name, on: body.on, ...by }, 15_000);
      forgetSwitches();
      break;
    case "retry": answer = await askProfileServer(env, "resolve", { id: String(body.id || ""), how: "retry" }, 60_000); break;
    case "accept":
      if (body.confirmed !== true) return reply(400, { ok: false, error: "Confirm the change first." });
      answer = await askProfileServer(env, "resolve", { id: String(body.id || ""), how: "accept", ...by }, 60_000);
      break;
    default: return reply(400, { ok: false, error: "Unknown action." });
  }
  if (!answer) return reply(502, { ok: false, error: "The Player Profile server did not answer. Press Refresh to see the current state." });
  if (answer.refused) return reply(400, { ok: false, error: answer.error || "The Player Profile server refused this." });
  return reply(200, { ...answer, ok: true, you: who.name, waiting: await outboxSize(env) });
}

export const onRequest = adapt(handler);
