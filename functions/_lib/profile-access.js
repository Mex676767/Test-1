// Who may open the admin page's "Player Profile" section. One of these is enough, both asked on the server:
//   1. LiveChat says the signed-in account is owner, vice owner or administrator
//   2. the row of this exact login in "Livechat App Agent Logins" has Role = Leader
// Nothing the page sends about a role, an email or a name is used. The answer is kept for 5 minutes at most.
import { signedInAdmin } from "./admin-login.js";
import { readRoles } from "./agent-role.js";
import { TABLE_AGENT_LOGINS } from "./lark.js";
import { LIVECHAT_ACCOUNTS } from "./livechat.js";

const KEEP_MS = 5 * 60_000;
const ADMIN_ROLES = new Set(["owner", "viceowner", "administrator"]);
const kept = new Map();
export function forgetProfileAccess() { kept.clear(); }

async function isLiveChatAdmin(accountKey, token, who) {
  const pat = LIVECHAT_ACCOUNTS.find((account) => account.key === accountKey)?.pat || "";
  const email = who.identities.find((id) => id.includes("@")) || "";
  const attempts = [...(email && pat ? [[`Basic ${pat}`, email]] : []), [`Bearer ${token}`, email || who.login]];
  let reason = "";
  for (const [authorization, id] of attempts) {
    try {
      const response = await fetch("https://api.livechatinc.com/v3.6/configuration/action/get_agent", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization }, body: JSON.stringify({ id }), signal: AbortSignal.timeout(8_000),
      });
      const agent = await response.json();
      const same = String(agent?.account_id || "") === who.login || String(agent?.id || "").toLowerCase() === id.toLowerCase();
      if (response.ok && same && agent.role) return ADMIN_ROLES.has(String(agent.role).toLowerCase());
      reason = `HTTP ${response.status}`;
      if (response.status === 429) break; // LiveChat asks to wait: no other call instead
    } catch (error) { reason = String(error?.name || "failed"); }
  }
  throw new Error(`LiveChat role not read (${reason})`);
}
async function isLeader(accountKey, who) {
  if (!TABLE_AGENT_LOGINS) throw new Error("LARK_TABLE_AGENT_LOGINS is not set");
  return (await readRoles(accountKey, who)).leader;
}

export async function profileAccess(env, body) {
  const who = await signedInAdmin(env, body);
  if (!who.ok) return who;
  const accountKey = String(body.accountKey).trim();
  const key = `${accountKey}:${who.login}`;
  let entry = kept.get(key);
  if (!entry || entry.expires <= Date.now()) {
    const at = Date.now();
    const [admin, leader] = await Promise.allSettled([isLiveChatAdmin(accountKey, String(body.agentToken).trim(), who), isLeader(accountKey, who)]);
    const failed = [admin, leader].filter((item) => item.status === "rejected");
    for (const { reason } of failed) console.warn("Player Profile access:", String(reason?.message || reason).slice(0, 120));
    if (failed.length === 2) return { ok: false, status: 503, error: "Your access could not be checked just now (LiveChat and Lark did not answer). Try again in a moment." };
    entry = { via: admin.value === true ? "LiveChat admin" : leader.value === true ? "Leader" : "", expires: at + KEEP_MS };
    if (kept.size >= 200) kept.clear();
    // A "no" while one of the two could not be read is asked again next time.
    if (entry.via || !failed.length) kept.set(key, entry);
  }
  if (!entry.via) return { ok: false, status: 403, notAdmin: true, error: "Only LiveChat admins and Leaders can open Player Profile." };
  return { ok: true, name: who.name, via: entry.via };
}
