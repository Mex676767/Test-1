import { adapt } from "./_lib/adapt.js";
import { greetServerOn } from "./_lib/greet-server.js";

export function oauthSettings(env) {
  const redirectUri = String(
    env?.LIVECHAT_REDIRECT_URI || "https://test-1-7wp.pages.dev/blast/oauth.html"
  ).trim();
  const clients = [
    { key: "lc1", label: "LiveChat Account 1", clientId: String(env?.LIVECHAT_CLIENT_ID || "").trim() },
    { key: "lc2", label: "LiveChat Account 2", clientId: String(env?.LIVECHAT_CLIENT_ID_2 || env?.LIVECHAT_CLIENT_ID2 || "").trim() },
  ].filter((client) => client.clientId);
  // Logins that renew themselves (livechat-login.js): switched on by hand, and only with the greeting server.
  return { redirectUri, clients, renewal: String(env?.LIVECHAT_LOGIN_RENEWAL || "").trim().toLowerCase() === "on" && greetServerOn(env) };
}

export async function handler(event) {
  const { redirectUri, clients, renewal } = oauthSettings(event.env);
  return {
    statusCode: 200,
    body: JSON.stringify({
      ok: true,
      configured: clients.length > 0,
      clients,
      redirectUri,
      clientId: clients[0]?.clientId || "",
      ...(renewal ? { renewal: true } : {}),
    }),
    headers: { "Cache-Control": "no-store" },
  };
}

export const onRequest = adapt(handler);
