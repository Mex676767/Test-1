import { adapt } from "./_lib/adapt.js";
import { applyChange, GameTipsInputError, GAME_TIPS_KEY, readConfig } from "./_lib/game-tips.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

// GET: the games and provider names the admin added for the Game Tips card.
// POST { action: "add" | "remove" | "provider", ... }: one admin change (the form is in the admin preview only).
export async function handler(event) {
  const kv = event.env?.UNKNOWN_TICKS;
  try {
    if (event.httpMethod === "GET") {
      if (!kv) return reply(200, { ok: true, games: [], providers: {}, notConfigured: true });
      return reply(200, { ok: true, ...(await readConfig(kv)) });
    }
    if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
    if (!kv) return reply(503, { ok: false, error: "Saving is not set up (UNKNOWN_TICKS KV binding missing)." });
    let body;
    try { body = JSON.parse(event.body || "{}"); } catch (_) { return reply(400, { ok: false, error: "The change could not be read." }); }
    const next = applyChange(await readConfig(kv), body);
    await kv.put(GAME_TIPS_KEY, JSON.stringify(next));
    return reply(200, { ok: true, ...next });
  } catch (err) {
    if (err instanceof GameTipsInputError) return reply(400, { ok: false, error: err.message });
    return reply(502, { ok: false, error: "Could not save. Try again." });
  }
}

export const onRequest = adapt(handler);
