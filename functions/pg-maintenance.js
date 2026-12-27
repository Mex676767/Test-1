import { adapt } from "./_lib/adapt.js";
import { publicState, readState } from "./_lib/pg-maintenance.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

// GET: what every agent's widget asks about once a minute. Reads one KV key; never calls LiveChat, Lark or the console.
// ?preview=1 is what the admin page asks: it shows the banner there before agents get it.
// When the state cannot be read it says so (503), and the widget keeps what it last showed.
export async function handler(event) {
  if (event.httpMethod !== "GET") return reply(405, { ok: false, error: "Method not allowed" });
  const kv = event.env?.UNKNOWN_TICKS;
  if (!kv) return reply(503, { ok: false, error: "Storage is not set up (UNKNOWN_TICKS KV binding missing)." });
  try {
    const now = Date.now();
    return reply(200, { ok: true, now, ...publicState(event.env, await readState(kv), now, { preview: event.queryStringParameters?.preview === "1" }) });
  } catch (_) {
    return reply(503, { ok: false, error: "The maintenance status could not be read." });
  }
}

export const onRequest = adapt(handler);
