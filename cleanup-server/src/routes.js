// What the widget's server and scripts/case-cleanup.mjs may ask. Nothing here turns anything ON: that is the setting in wrangler.jsonc.
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const WHAT = new Set(["status", "cases", "thread", "start", "stop"]);

async function sameText(a, b) {
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? ""))));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}
// Inside the Durable Object: a refusal goes back as an answer, because an error loses its details on the way out.
export async function answer(cleanup, what, input) {
  try { return { ok: true, ...(await cleanup[what](input || {})) }; }
  catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    if (error?.status !== 400) console.error(what, message);
    return { ok: false, status: error?.status || 502, error: message };
  }
}
export const cleanupOf = (env) => env.CASE_CLEANUP_OBJECT.get(env.CASE_CLEANUP_OBJECT.idFromName("cases"));

export async function handleRequest(request, env) {
  if (String(env.CLEANUP_SECRET || "").length < 32) return json(503, { ok: false, error: "CLEANUP_SECRET is not set (32 characters or more)." });
  const what = new URL(request.url).pathname.slice(1);
  if (what === "health" && request.method === "GET") return json(200, { ok: true });
  if (request.method !== "POST" || !WHAT.has(what)) return json(404, { ok: false });
  if (!(await sameText(request.headers.get("Authorization"), `Bearer ${env.CLEANUP_SECRET}`))) return json(401, { ok: false });
  try {
    const { status = 200, ...body } = await cleanupOf(env).ask(what, await request.json().catch(() => ({})));
    return json(body.ok ? 200 : status, body);
  } catch (error) {
    console.error(what, String(error?.message || error).slice(0, 200));
    return json(502, { ok: false, error: "The clean-up server did not answer. Try again." });
  }
}
