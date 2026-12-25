// Runs the greeting server (greet-server/) in the real Workers runtime against a fake LiveChat on this computer:
// webhook in, one greeting out. Never calls the real LiveChat.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webhookSecret } from "../greet-server/src/greeter.js";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8798);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "smoke-test-secret-0123456789-0123456789";
const ME = "me@example.test";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sent = []; const calls = []; const hooks = []; const logins = [];
const chatOf = (id) => ({ id, users: [{ id: "cust", type: "customer", name: "Ali", present: true, statistics: { chats_count: 1 } }, { id: ME, type: "agent", present: true }],
  thread: { id: `T-${id}`, active: true, created_at: new Date().toISOString(), events: [{ type: "message", author_id: "cust", text: "hi" }, ...sent.filter((s) => s.chat_id === id).map((s) => ({ ...s.event, author_id: ME }))] } });
const fake = createServer(async (req, res) => {
  let raw = ""; for await (const part of req) raw += part;
  if (req.url === "/accounts") {
    logins.push({ method: req.method, ...Object.fromEntries(new URLSearchParams(raw)) });
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(req.method === "DELETE" ? {} : { access_token: `login-${logins.length}`, refresh_token: `refresh-${logins.length}`, expires_in: 600 }));
    return;
  }
  const body = JSON.parse(raw || "{}"); const action = req.url.split("/").pop();
  calls.push({ action, auth: req.headers.authorization });
  let out = {};
  if (action === "get_chat") out = chatOf(body.chat_id);
  if (action === "list_chats") out = { chats_summary: [] };
  if (action === "send_event") { sent.push({ ...body, at: Date.now() }); out = { event_id: `E${sent.length}` }; }
  if (action === "list_webhooks") out = hooks;
  if (action === "unregister_webhook") hooks.splice(hooks.findIndex((h) => h.id === body.id), 1);
  if (action === "register_webhook") { hooks.push({ id: `H${calls.length}`, ...body }); out = { id: "H" }; }
  res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(out));
});
await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
const FAKE = `http://127.0.0.1:${fake.address().port}/`;

const state = mkdtempSync(join(tmpdir(), "greet-smoke-"));
const useShell = process.platform === "win32";
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "greet-server/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1",
  "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, "--var", `GREET_SECRET:${SECRET}`, "--var", `LIVECHAT_API:${FAKE}`, "--var", `LIVECHAT_ACCOUNTS:${FAKE}accounts`].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = ""; let exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (code, message) => {
  if (code) console.error(`greeting server smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
  if (exited === null) { if (useShell) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill("SIGTERM"); await wait(1500); }
  fake.close(); try { rmSync(state, { recursive: true, force: true }); } catch { }
  process.exit(code);
};
const post = async (path, body, headers = {}) => { const res = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: res.status, ...(await res.json().catch(() => ({}))) }; };
const check = async (ok, message) => { if (!ok) await finish(1, message); };

try {
  let up = false;
  for (const end = Date.now() + 90_000; Date.now() < end && !up;) { if (exited !== null) await finish(1, `wrangler exited early (${exited})`); try { up = (await fetch(`${BASE}/health`)).status === 200; } catch { } if (!up) await wait(500); }
  await check(up, "it did not start");
  const auth = { Authorization: `Bearer ${SECRET}` };
  const who = { login: "me", ids: [ME], token: "agent-login", at: 1, settings: { enabled: true, messageNew: "Hello!", messageReturning: "Back!" } };
  await check((await post("/sync/lc1", who)).status === 401, "sync without the secret must be refused");
  await check((await post("/hook/lc1", { secret_key: "wrong", action: "incoming_chat" })).status === 401, "a webhook with a wrong secret must be refused");
  const synced = await post("/sync/lc1", who, auth);
  await check(synced.ready === true && !JSON.stringify(synced).includes("agent-login"), `sync: ${JSON.stringify(synced)}`);
  const secret_key = await webhookSecret(SECRET);
  const start = Date.now();
  // LiveChat reports one new chat in more than one webhook: still one greeting.
  await Promise.all([post("/hook/lc1", { secret_key, action: "incoming_chat", payload: { chat: chatOf("A") } }),
    post("/hook/lc1", { secret_key, action: "user_added_to_chat", payload: { chat_id: "A", thread_id: "T-A", user: { id: ME, type: "agent" } } }),
    post("/hook/lc1", { secret_key, action: "incoming_chat", payload: { chat: chatOf("B") } })]);
  await check((await post("/claim/lc1", { login: "me", chatId: "A", threadId: "T-A", by: "w" }, auth)).go === false, "the widget must wait while the server has the chat");
  await wait(4500);
  await check(sent.length === 2 && ["A", "B"].every((id) => sent.filter((s) => s.chat_id === id && s.event.text === "Hello!").length === 1), `expected one greeting in each of 2 chats: ${JSON.stringify(sent)}`);
  await check(calls.filter((c) => c.action === "send_event").every((c) => c.auth === "Bearer agent-login"), "it must send as the agent");
  await check((await post("/claim/lc1", { login: "me", chatId: "A", threadId: "T-A", by: "w" }, auth)).done === true, "a greeted chat must be done");
  const took = sent.map((s) => ((s.at - start) / 1000).toFixed(1));
  // A login that renews itself: signed in with a code, renewed with the key, ended.
  const signIn = { op: "connect", code: "c", verifier: "v", clientId: "id", redirectUri: "https://app.test/" };
  await check((await post("/login/lc1", signIn)).status === 401, "login without the secret must be refused");
  await check((await post("/login/lc1", { op: "purge" }, auth)).status === 400, "only the three login steps may be called");
  const login = await post("/login/lc1", signIn, auth);
  const renewed = await post("/login/lc1", { op: "renew", key: login.key }, auth);
  await check(login.token === "login-1" && /^[0-9a-f]{64}$/.test(login.key) && renewed.token === "login-2" && logins[1].refresh_token === "refresh-1" && !JSON.stringify([login, renewed]).includes("refresh"), `login renewal: ${JSON.stringify([login, renewed, logins])}`);
  await post("/login/lc1", { op: "end", key: login.key }, auth);
  await check(logins[2]?.method === "DELETE" && (await post("/login/lc1", { op: "renew", key: login.key }, auth)).ended === true, "signing out must end the login");
  // The setup script, against the same fake: registers three webhooks, a second run changes nothing, --remove finds them.
  const NEW_SECRET = "another-secret-0123456789-0123456789-012";
  let key = SECRET;
  const setup = (...args) => new Promise((resolve) => { let out = ""; const run = spawn(process.execPath, ["scripts/register-greet-webhooks.mjs", ...args], { env: { ...process.env, LIVECHAT_CONFIG_API: FAKE, ACCOUNT: "lc1", GREET_SERVER_URL: BASE, CLIENT_ID: "c", PAT_ACCOUNT_ID: "a" } }); run.stdin.end(`${key}\nthe-token\n`); run.stdout.on("data", (d) => { out += d; }); run.stderr.on("data", (d) => { out += d; }); run.on("exit", (code) => resolve({ code, out })); });
  const first = await setup(); const second = await setup();
  await check(first.code === 0 && second.code === 0 && hooks.length === 3 && hooks.every((h) => h.secret_key === secret_key && h.url === `${BASE}/hook/lc1` && h.type === "license"), `setup script: ${first.out}${second.out}`);
  key = NEW_SECRET; const swapped = await setup("--replace"); const newKey = await webhookSecret(NEW_SECRET);
  await check(swapped.code === 0 && hooks.length === 3 && hooks.every((h) => h.secret_key === newKey), `setup script --replace: ${swapped.out}`);
  await check(![SECRET, NEW_SECRET, "the-token"].some((text) => (first.out + second.out + swapped.out).includes(text)), "the setup script must not print the key or the token");
  await check((await setup("--remove")).out.match(/removed/g)?.length === 3, "setup script --remove");
  await finish(0, `greeting server smoke ok: greeted 2 chats after ${took.join(" and ")} s in the real runtime; login renewal ok; setup script ok`);
} catch (error) { await finish(1, error.stack || error.message); }
