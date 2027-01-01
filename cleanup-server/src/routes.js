// What others may ask the clean-up. This Worker has no address on the internet and no keys: the claim Worker passes on what the
// site asks (claim-server/src/routes.js). Nothing here starts, stops or switches anything: that is done in wrangler.jsonc.
const WHAT = new Set(["status", "cases", "thread"]);

// Inside the Durable Object: a refusal goes back as an answer, because an error loses its details on the way out.
export async function answer(cleanup, what, input) {
  if (!WHAT.has(what)) return { ok: false, status: 404, error: "Unknown question." };
  try { return { ok: true, ...(await cleanup[what](input || {})) }; }
  catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    if (error?.status !== 400) console.error(what, message);
    return { ok: false, status: error?.status || 502, error: message };
  }
}
export const cleanupOf = (env) => env.CASE_CLEANUP_OBJECT.get(env.CASE_CLEANUP_OBJECT.idFromName("cases"));
