// Auto greeting settings on the server: one record per LiveChat login and account. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { handler, cleanSettings, forgetKnownGreetAgents, MESSAGE_MAX } from "./auto-greet-settings.js";

const TOKENS = { "tok-a": { account_id: "Agent-A", client_id: "client-1" }, "tok-b": { account_id: "agent-b", client_id: "client-1" }, "tok-a2": { account_id: "agent-a", client_id: "client-2" } };
const SAVED = { enabled: true, messageNew: "Hi", messageReturning: "Back\nagain", replyTransferred: "", replyReassigned: "" };

function world(t) {
  const store = new Map();
  const w = { store, infoCalls: 0, busy: false, putFails: 0 };
  const env = { LIVECHAT_CLIENT_ID: "client-1", LIVECHAT_CLIENT_ID_2: "client-2",
    UNKNOWN_TICKS: { get: async (key) => store.get(key) ?? null, put: async (key, value) => { if (w.putFails > 0) { w.putFails -= 1; throw new Error("429"); } store.set(key, value); } } };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).endsWith("/v2/info"));
    w.infoCalls += 1;
    if (w.busy) return { ok: false, status: 503, json: async () => ({}) };
    const info = TOKENS[options.headers.Authorization.replace("Bearer ", "")];
    return info ? { ok: true, status: 200, json: async () => info } : { ok: false, status: 401, json: async () => ({ error: "invalid" }) };
  };
  forgetKnownGreetAgents();
  t.after(() => { globalThis.fetch = original; forgetKnownGreetAgents(); });
  w.call = async (body, method = "POST", withEnv = env) => {
    const res = await handler({ httpMethod: method, body: JSON.stringify(body), env: withEnv });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  return w;
}

test("what an agent saves is what they get back; other agents and the other account have their own", async (t) => {
  const w = world(t);
  const empty = await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-a" });
  assert.deepEqual([empty.ok, empty.stored, empty.settings.enabled, empty.at], [true, false, false, 0]);
  const put = await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-a", settings: SAVED });
  assert.equal(put.ok, true);
  const got = await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-a" });
  assert.deepEqual([got.stored, got.settings, got.at], [true, SAVED, put.at]);
  assert.deepEqual([...w.store.keys()], ["auto-greet:lc1:agent-a"]);
  assert.equal((await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-b" })).stored, false);
  assert.equal((await w.call({ op: "get", accountKey: "lc2", agentToken: "tok-a2" })).stored, false);
  assert.ok(!JSON.stringify([...w.store]).includes("tok-a"), "the login itself is never stored");
});

test("the agent comes from the login, whatever the request claims; a bad login or a busy LiveChat is told apart", async (t) => {
  const w = world(t);
  await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-b", login: "agent-a", settings: SAVED });
  assert.deepEqual([...w.store.keys()], ["auto-greet:lc1:agent-b"]);
  const bad = await w.call({ op: "get", accountKey: "lc1", agentToken: "nope" });
  assert.deepEqual([bad.status, bad.loginExpired], [401, true]);
  w.busy = true;
  const busy = await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-a" });
  assert.deepEqual([busy.status, busy.temporary, busy.loginExpired], [503, true, undefined]);
});

test("bad requests are refused and a login is checked once for several calls", async (t) => {
  const w = world(t);
  assert.equal((await w.call({}, "GET")).status, 405);
  assert.equal((await w.call({ op: "get", accountKey: "lc9", agentToken: "tok-a" })).status, 401);
  assert.equal((await w.call({ op: "drop", accountKey: "lc1", agentToken: "tok-a" })).status, 400);
  assert.equal((await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-a" })).status, 400);
  const long = await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-a", settings: { ...SAVED, messageNew: "x".repeat(MESSAGE_MAX + 1) } });
  assert.deepEqual([long.status, w.store.size], [400, 0], "refused, not silently cut");
  assert.equal((await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-a" }, "POST", {})).notConfigured, true);
  assert.equal(w.infoCalls, 0);
  for (let i = 0; i < 4; i += 1) await w.call({ op: "get", accountKey: "lc1", agentToken: "tok-a" });
  assert.equal(w.infoCalls, 1);
});

test("a write the store refuses once is written a moment later; refused again, it is reported", async (t) => {
  const w = world(t);
  w.putFails = 1;
  assert.equal((await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-a", settings: SAVED })).ok, true);
  w.putFails = 2;
  const failed = await w.call({ op: "put", accountKey: "lc1", agentToken: "tok-a", settings: { ...SAVED, messageNew: "new" } });
  assert.deepEqual([failed.status, failed.ok], [503, false]);
});

test("only the switch and the four messages are kept", () => {
  assert.deepEqual(cleanSettings({ ...SAVED, enabled: "yes", delayMs: 5, agentToken: "leak", messageNew: 7 }), { ...SAVED, enabled: false, messageNew: "" });
});

// ---- with the greeting server (greet-server/) set up ----
function withServer(t, answer) {
  const w = world(t);
  const env = { LIVECHAT_CLIENT_ID: "client-1", GREET_SERVER_URL: "https://greet.example.test/", GREET_SECRET: "s".repeat(40),
    UNKNOWN_TICKS: { get: async (key) => w.store.get(key) ?? null, put: async (key, value) => { w.store.set(key, value); } } };
  w.asked = [];
  const liveChat = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/v2/accounts/me")) return { ok: true, status: 200, json: async () => ({ email: "Ann@Example.test" }) };
    if (!String(url).startsWith("https://greet.example.test/")) return liveChat(url, options);
    w.asked.push({ path: new URL(url).pathname, auth: options.headers.Authorization, body: JSON.parse(options.body) });
    const data = answer(w.asked.at(-1));
    if (!data) throw new Error("unreachable");
    return { ok: true, status: 200, json: async () => ({ ok: true, ...data }) };
  };
  const call = w.call;
  w.call = (body) => call({ accountKey: "lc1", agentToken: "tok-a", serverGreet: true, ...body }, "POST", env);
  return w;
}

test("greeting server: gets the checked login, the email and the settings; its answer reaches the widget", async (t) => {
  const w = withServer(t, ({ body }) => ({ hooks: true, log: [{ ts: 1, msg: "hi" }], at: body.at, settings: body.settings }));
  const put = await w.call({ op: "put", settings: SAVED, login: "someone-else" });
  assert.deepEqual([put.ok, put.server], [true, { ready: true, hooks: true, log: [{ ts: 1, msg: "hi" }] }]);
  assert.deepEqual([w.asked[0].path, w.asked[0].auth], ["/sync/lc1", `Bearer ${"s".repeat(40)}`]);
  assert.deepEqual([w.asked[0].body.login, w.asked[0].body.ids, w.asked[0].body.token, w.asked[0].body.settings], ["Agent-A", ["agent-a", "ann@example.test"], "tok-a", SAVED]);
  assert.ok(!JSON.stringify(put).includes("tok-a") && !JSON.stringify(put).includes("ssss"), "neither the login nor the secret is sent back");
});

test("greeting server: a widget from before it existed is not handed over, so the two never greet side by side", async (t) => {
  const w = withServer(t, () => ({}));
  const got = await w.call({ op: "get", serverGreet: undefined });
  assert.deepEqual([got.ok, got.server, w.asked.length], [true, undefined, 0]);
});

test("greeting server: settings saved more recently through the other widget address win", async (t) => {
  const w = withServer(t, () => ({ hooks: true, log: [], at: 9e15, settings: { ...SAVED, messageNew: "Newer" } }));
  const got = await w.call({ op: "get" });
  assert.deepEqual([got.stored, got.settings.messageNew, got.at], [true, "Newer", 9e15]);
});

test("greeting server: not reachable = the widget is told to ask first; switching off then says it did not work", async (t) => {
  const w = withServer(t, () => null);
  assert.deepEqual((await w.call({ op: "get" })).server, { ready: false, hooks: false, log: [] });
  assert.equal((await w.call({ op: "put", settings: SAVED })).ok, true);
  const off = await w.call({ op: "put", settings: { ...SAVED, enabled: false } });
  assert.deepEqual([off.status, off.ok], [503, false]);
  assert.equal((await w.call({ op: "claim", chatId: "C", threadId: "T" })).status, 503);
});

test("greeting server: claim passes the answer on, only for a checked login and a named chat", async (t) => {
  const w = withServer(t, () => ({ go: true }));
  const claim = await w.call({ op: "claim", chatId: "C", threadId: "T", by: "b" });
  assert.deepEqual([claim.go, claim.done], [true, false]);
  assert.deepEqual([w.asked[0].path, w.asked[0].body], ["/claim/lc1", { login: "Agent-A", chatId: "C", threadId: "T", by: "b" }]);
  assert.equal((await w.call({ op: "claim", chatId: "C" })).status, 400);
  assert.equal((await w.call({ op: "claim", chatId: "C", threadId: "T", agentToken: "nope" })).status, 401);
  assert.equal(w.asked.length, 1);
});

test("greeting server: an agent without a known email is not handed over, but switching off always is", async (t) => {
  const w = withServer(t, () => ({ hooks: true }));
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, options) => (String(url).endsWith("/v2/accounts/me") ? { ok: false, status: 403, json: async () => ({}) } : inner(url, options));
  assert.equal((await w.call({ op: "put", agentToken: "tok-b", settings: SAVED })).ok, true);
  assert.equal(w.asked.length, 0);
  assert.equal((await w.call({ op: "put", agentToken: "tok-b", settings: { ...SAVED, enabled: false } })).ok, true);
  assert.equal(w.asked.length, 1);
});
