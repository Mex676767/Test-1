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
