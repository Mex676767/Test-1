// Tells LiveChat to report new and transferred chats to the greeting server (greet-server/). Run once per LiveChat account:
//   node scripts/register-greet-webhooks.mjs            registers what is missing
//   node scripts/register-greet-webhooks.mjs --remove   takes them away again (the widgets then greet by themselves)
// It asks for what it needs; nothing you type is stored. The token needs the scopes webhooks.configuration:rw and webhooks.state:rw.
import { createInterface } from "node:readline/promises";
import { webhookSecret } from "../greet-server/src/greeter.js";

const API = process.env.LIVECHAT_CONFIG_API || "https://api.livechatinc.com/v3.6/configuration/action/";
const ACTIONS = ["incoming_chat", "chat_transferred", "user_added_to_chat"];
const remove = process.argv.includes("--remove");

const lines = createInterface({ input: process.stdin, output: process.stdout });
const input = lines[Symbol.asyncIterator]();
const ask = async (name, question) => { if (process.env[name]) return process.env[name].trim(); process.stdout.write(question); return String((await input.next()).value || "").trim(); };
const stop = (message) => { console.error(message); process.exit(1); };

const account = await ask("ACCOUNT", "LiveChat account (lc1 or lc2): ");
if (!/^lc[12]$/.test(account)) stop("Type lc1 or lc2.");
const server = (await ask("GREET_SERVER_URL", "Greeting server address (https://rtn-auto-greet....workers.dev): ")).replace(/\/+$/, "");
if (!/^https?:\/\//.test(server)) stop("The address starts with https://");
const secret = await ask("GREET_SECRET", "GREET_SECRET (the same one as on the server): ");
if (secret.length < 32) stop("GREET_SECRET has 32 characters or more.");
const clientId = await ask("CLIENT_ID", "Client ID of the LiveChat app of this account: ");
const login = await ask("PAT_ACCOUNT_ID", "Account ID of the personal access token: ");
const pat = await ask("PAT", "Personal access token: ");
lines.close();

async function call(action, body) {
  const response = await fetch(API + action, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${login}:${pat}`).toString("base64")}` }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) stop(`LiveChat refused ${action}: ${data?.error?.message || response.status}`);
  return data;
}

const url = `${server}/hook/${account}`;
const registered = await call("list_webhooks", { owner_client_id: clientId });
const ours = (Array.isArray(registered) ? registered : []).filter((hook) => hook.url === url && ACTIONS.includes(hook.action));
if (remove) {
  for (const hook of ours) { await call("unregister_webhook", { id: hook.id, owner_client_id: clientId }); console.log(`removed ${hook.action}`); }
  console.log(ours.length ? "Done." : "There was nothing to remove.");
} else {
  for (const action of ACTIONS) {
    if (ours.some((hook) => hook.action === action)) { console.log(`${action}: already there`); continue; }
    await call("register_webhook", { action, url, secret_key: await webhookSecret(secret), owner_client_id: clientId, type: "license", description: "Auto greeting server" });
    console.log(`${action}: registered`);
  }
  await call("enable_license_webhooks", { owner_client_id: clientId });
  console.log(`Done. Open ${server}/health after the next new chat: ${account} should show lastWebhookSecondsAgo.`);
}
