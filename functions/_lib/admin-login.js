// Who is signed in on the admin page. The page has no login of its own: it uses the LiveChat sign-in, and LiveChat is
// asked here whose login it is. Any valid LiveChat login of our two accounts is accepted (owner decision, 27 December
// 2026: no extra role). The name written on records comes from this check, never from the browser.
import { LIVECHAT_ACCOUNTS } from "./livechat.js";
import { identifyAgent } from "./livechat-identity.js";

const KNOWN_TTL_MS = 5 * 60_000;
const known = new Map();
export function forgetAdminLogins() { known.clear(); }

export async function signedInAdmin(env, body) {
  const accountKey = String(body?.accountKey ?? "").trim();
  const token = String(body?.agentToken ?? "").trim();
  if (!["lc1", "lc2"].includes(accountKey) || !token) return { ok: false, status: 401, error: "Sign in with LiveChat on the admin page first." };
  const key = `${accountKey}:${token}`;
  const hit = known.get(key);
  if (hit && hit.expires > Date.now()) return { ok: true, ...hit.who };
  let who;
  try {
    const pat = LIVECHAT_ACCOUNTS.find((account) => account.key === accountKey)?.pat || "";
    who = await identifyAgent(env, accountKey, token, { withEmail: true, pat, signal: AbortSignal.timeout(8000) });
  } catch (_) { who = { ok: false, temporary: true, error: "LiveChat could not check your login just now. Try again in a moment." }; }
  if (!who.ok) return { ok: false, status: who.temporary ? 503 : 401, error: who.error };
  const name = who.identities.find((id) => id.includes("@")) || who.login;
  if (known.size >= 100) known.delete(known.keys().next().value);
  const checked = { name, login: who.login, identities: who.identities };
  known.set(key, { who: checked, expires: Date.now() + KNOWN_TTL_MS });
  return { ok: true, ...checked };
}
