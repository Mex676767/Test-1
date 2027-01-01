// What the widget's server and the script may ask. Everything can safely be asked again.
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
// Passed on to the clean-up Worker (cleanup-server/), which has no address of its own: the copies of deleted cases, only to read.
const COPIES = new Map([["cleanupcases", "cases"], ["cleanupthread", "thread"], ["cleanupstatus", "status"]]);
const WHAT = new Set([...COPIES.keys(), "save", "lines", "caseclaims", "log", "status", "setup", "copy", "sync", "list", "comparebase", "comparesheet", "readers", "basetable",
  "oldsetup", "oldsave", "oldsheet", "oldlist", "oldcompare", "oldremove", "oldclaims", // the old monthly tables: old-claims.js
  "casescleaned"]); // were rows of Customer Approaching deleted by the clean-up?

async function sameText(a, b) {
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? ""))));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}

// Inside the Durable Object: a refusal goes back as an answer, because an error loses its details on the way out.
export async function answer(book, what, input) {
  try { return { ok: true, ...(await book[what](input || {})) }; }
  catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    if (error?.status !== 400) console.error(what, message);
    return { ok: false, status: error?.status || 502, error: message || "It did not work. Try again." };
  }
}

export async function handleRequest(request, env) {
  if (String(env.CLAIM_LOG_SECRET || "").length < 32) return json(503, { ok: false, error: "CLAIM_LOG_SECRET is not set (32 characters or more)." });
  const what = new URL(request.url).pathname.slice(1);
  if (what === "health" && request.method === "GET") return json(200, { ok: true });
  if (request.method !== "POST" || !WHAT.has(what)) return json(404, { ok: false });
  if (!(await sameText(request.headers.get("Authorization"), `Bearer ${env.CLAIM_LOG_SECRET}`))) return json(401, { ok: false });
  try {
    const input = await request.json().catch(() => ({}));
    const { status = 200, ...body } = COPIES.has(what) ? await env.CASE_CLEANUP_OBJECT.get(env.CASE_CLEANUP_OBJECT.idFromName("cases")).ask(COPIES.get(what), input)
      : await env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input);
    return json(body.ok ? 200 : status, body);
  } catch (error) {
    console.error(what, String(error?.message || error).slice(0, 200));
    return json(502, { ok: false, error: `The ${COPIES.has(what) ? "clean-up" : "claim database"} did not answer. Try again.` });
  }
}
