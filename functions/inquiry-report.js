// The admin page's "Inquiry report": numbers, the single inquiries behind a group, and the Excel download. Every action is
// checked here: only a LiveChat admin or a Leader (functions/_lib/profile-access.js). Agents get nothing of this.
import { adapt } from "./_lib/adapt.js";
import { profileAccess } from "./_lib/profile-access.js";
import { askProfileServer, profileServerOn } from "./_lib/profile-server.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const WHAT = { report: "inquiryreport", detail: "inquirydetail", download: "inquirydownload" };

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  const { env } = event;
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (_) { return reply(400, { ok: false, error: "Invalid request." }); }
  const who = await profileAccess(env, body);
  if (!who.ok) return reply(who.status, { ok: false, loginRequired: who.status === 401, ...(who.notAdmin ? { notAdmin: true } : {}), error: who.error });
  if (!Object.hasOwn(WHAT, body.action || "")) return reply(400, { ok: false, error: "Unknown action." });
  if (!profileServerOn(env)) return reply(503, { ok: false, error: "The Player Profile server is not set up yet (PROFILE_SERVER_URL and PROFILE_SECRET)." });
  const { from, to, group, brand, tier, inquiry, username, by } = body.query || {};
  const answer = await askProfileServer(env, WHAT[body.action], { query: { from, to, group, brand, tier, inquiry, username, by }, ...(body.group ? { group: body.group, page: body.page } : {}), by: who.name, via: who.via }, 30_000);
  if (!answer) return reply(502, { ok: false, error: "The Player Profile server did not answer. Try again in a moment." });
  if (answer.refused) return reply(400, { ok: false, error: answer.error || "The Player Profile server refused this." });
  return reply(200, { ...answer, ok: true });
}

export const onRequest = adapt(handler);
