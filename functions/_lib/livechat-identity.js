const clean = (value) => String(value ?? "").trim();

function clientIdFor(env, account) {
  return clean(account === "lc2" ? (env?.LIVECHAT_CLIENT_ID_2 || env?.LIVECHAT_CLIENT_ID2) : env?.LIVECHAT_CLIENT_ID);
}

const isBusy = (status) => status === 408 || status === 429 || status >= 500;
const emailCache = new Map();
const EMAIL_TTL_MS = 60 * 60_000;
async function lookupEmail(login, agentToken, pat, signal) {
  const cached = emailCache.get(login);
  if (cached && cached.expires > Date.now()) return { email: cached.email, via: cached.via };
  const reasons = [];
  let busy = false; // LiveChat was busy or could not be reached: that says nothing about the login
  const attempts = [
    ["own token", "https://accounts.livechat.com/v2/accounts/me", `Bearer ${agentToken}`],
    ...(pat ? [["PAT", `https://accounts.livechat.com/v2/accounts/${encodeURIComponent(login)}`, `Basic ${pat}`]] : []),
  ];
  for (const [via, url, authorization] of attempts) {
    try {
      if (signal?.aborted) throw new Error("Identity check cancelled");
      const response = await fetch(url, { headers: { Authorization: authorization }, ...(signal ? { signal } : {}) });
      const data = await response.json().catch(() => ({}));
      const email = clean(data?.email);
      if (response.ok && email) {
        emailCache.set(login, { email, via, expires: Date.now() + EMAIL_TTL_MS });
        return { email, via };
      }
      busy ||= isBusy(response.status);
      reasons.push(`${via}: ${clean(data?.error?.message || data?.error || response.status)}`);
    } catch (error) {
      busy = true;
      reasons.push(`${via}: ${clean(error?.message)}`);
    }
  }
  return { email: "", via: reasons.join("; "), ...(busy ? { busy } : {}) };
}

export { lookupEmail as findAgentEmail };

export async function identifyAgent(env, accountKey, agentToken, { withEmail = false, pat = "", signal } = {}) {
  const response = await fetch("https://accounts.livechat.com/v2/info", { headers: { Authorization: `Bearer ${agentToken}` }, ...(signal ? { signal } : {}) });
  const info = await response.json().catch(() => null);
  if (!response.ok || info?.error || !info?.account_id) {
    // A busy or failing LiveChat, or an answer that cannot be read, says nothing about the token: keep the agent's login
    // and let them try again.
    if (isBusy(response.status) || (response.ok && !info)) {
      return { ok: false, temporary: true, error: "LiveChat could not check your login just now. Try again in a moment." };
    }
    return { ok: false, loginExpired: true, error: "LiveChat login expired or invalid — connect LiveChat again." };
  }
  const expectedClient = clientIdFor(env, accountKey);
  if (expectedClient && info.client_id && clean(info.client_id) !== expectedClient) {
    return { ok: false, loginExpired: true, error: "This LiveChat login belongs to a different account — connect LiveChat again." };
  }
  const login = clean(info.account_id);
  let email = clean(info.email);
  let emailLookup = email ? "token info" : "";
  let emailBusy = false;
  if (!email && withEmail && !login.includes("@")) ({ email, via: emailLookup, busy: emailBusy = false } = await lookupEmail(login, agentToken, pat, signal));
  const identities = [...new Set([login, email].filter(Boolean).map((id) => id.toLowerCase()))];
  return { ok: true, login, identities, emailLookup, ...(emailBusy ? { emailBusy } : {}), organizationId: clean(info.organization_id) };
}
