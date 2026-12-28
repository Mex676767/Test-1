// POST /player-profile { username, brand }: the Secret Wallet numbers again after a claim was saved, changed or undone.
// They come from the profile Worker's copy, so this makes no Lark call. wallet: null = nothing to show.
import { adapt } from "./_lib/adapt.js";
import { playerOf, walletFrom } from "./_lib/player-profile.js";
import { askProfileServer, profileSwitches } from "./_lib/profile-server.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (_) { return reply(400, { ok: false, error: "Invalid request." }); }
  const player = playerOf(body?.username, body?.brand);
  if (!player || !(await profileSwitches(event.env)).read) return reply(200, { ok: true, wallet: null });
  const answer = await askProfileServer(event.env, "wallet", { player }, 20_000);
  return reply(200, { ok: true, wallet: answer?.row ? walletFrom(answer.row.fields) : null, pending: answer?.pending === true });
}

export const onRequest = adapt(handler);
