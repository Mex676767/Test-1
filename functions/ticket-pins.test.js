// Pinned tickets on the server: one list per Agent Name, the agent taken from the LiveChat login. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { handler, cleanPins, forgetKnownPinAgents, TICKET_PIN_CEILING } from "./ticket-pins.js";
import { initEnv as initLarkEnv } from "./_lib/lark.js";
import { initEnv as initLiveChatEnv } from "./_lib/livechat.js";

const bound = (id, account, login, name) => ({ record_id: id, fields: { "LiveChat Account": account, "LiveChat Login": login, "Agent Name": name, "Locked At": 1000 } });
const TABLE = [bound("r1", "lc1", "mexha-1", "96 Mexha"), bound("r2", "lc2", "mexha-2", "96 Mexha"), bound("r3", "lc1", "hans-1", "96 Hans")];
const TOKENS = {
  "tok-mexha-lc1": { account_id: "mexha-1", client_id: "client-1" },
  "tok-mexha-lc2": { account_id: "mexha-2", client_id: "client-2" },
  "tok-hans": { account_id: "hans-1", client_id: "client-1" },
  "tok-nobody": { account_id: "nobody-1", client_id: "client-1" },
};

function world() {
  const store = new Map();
  const log = { info: 0 };
  const env = {
    LARK_APP_ID: "app", LARK_APP_SECRET: "secret", LARK_BASE_APP_TOKEN: "base",
    LARK_TABLE_CUSTOMER_APPROACHING: "ca-table", LARK_TABLE_AGENT_LOGINS: "logins-table",
    LIVECHAT_CLIENT_ID: "client-1", LIVECHAT_CLIENT_ID_2: "client-2",
    UNKNOWN_TICKS: { get: async (key) => (store.has(key) ? store.get(key) : null), put: async (key, value) => { store.set(key, value); } },
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    if (url.includes("tenant_access_token")) return { json: async () => ({ code: 0, tenant_access_token: "t", expire: 3600 }) };
    if (url.endsWith("/v2/info")) {
      log.info += 1;
      const info = TOKENS[String(options.headers.Authorization).replace("Bearer ", "")];
      return info ? { ok: true, status: 200, json: async () => info } : { ok: false, status: 401, json: async () => ({ error: "invalid_token" }) };
    }
    if (url.includes("/tables/logins-table/records")) return { json: async () => ({ code: 0, data: { items: TABLE } }) };
    throw new Error("unexpected " + url);
  };
  forgetKnownPinAgents();
  const call = async (body, method = "POST") => {
    initLarkEnv(env); initLiveChatEnv({});
    const res = await handler({ httpMethod: method, body: JSON.stringify(body), env });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  return { call, store, log, env, restore: () => { globalThis.fetch = original; forgetKnownPinAgents(); } };
}
const pin = (ref, extra = {}) => ({ ref, fields: { status: "OPEN", title: "Deposit missing" }, updatedAt: "2026-12-19T10:00:00Z", createdAt: "2026-12-18T10:00:00Z", at: 5, ...extra });

test("pins saved from one LiveChat account are read from the other, under the same Agent Name; another agent has their own", async (t) => {
  const w = world();
  t.after(w.restore);
  const at = Date.now();
  const saved = await w.call({ accountKey: "lc1", agentToken: "tok-mexha-lc1", op: "put", pins: [pin("TK-1"), pin("TK-2")], at });
  assert.deepEqual([saved.status, saved.ok, saved.pins.length, saved.at], [200, true, 2, at]);
  const other = await w.call({ accountKey: "lc2", agentToken: "tok-mexha-lc2", op: "get" });
  assert.deepEqual([other.ok, other.pins.map((item) => item.ref), other.at], [true, ["TK-1", "TK-2"], at]);
  assert.deepEqual([...w.store.keys()], ["ticket-pins:96 mexha"], "kept under the Agent Name, not under the LiveChat account");
  const hans = await w.call({ accountKey: "lc1", agentToken: "tok-hans", op: "get" });
  assert.deepEqual([hans.ok, hans.pins, hans.at], [true, [], 0]);
});

test("the newest change wins: an older list is not written, and the caller is handed the newer one", async (t) => {
  const w = world();
  t.after(w.restore);
  const at = Date.now();
  await w.call({ accountKey: "lc1", agentToken: "tok-mexha-lc1", op: "put", pins: [pin("TK-1")], at });
  const late = await w.call({ accountKey: "lc2", agentToken: "tok-mexha-lc2", op: "put", pins: [pin("TK-OLD")], at: at - 1000 });
  assert.deepEqual([late.ok, late.stale, late.pins.map((item) => item.ref)], [true, true, ["TK-1"]]);
  const unpinned = await w.call({ accountKey: "lc2", agentToken: "tok-mexha-lc2", op: "put", pins: [], at: at + 1 });
  assert.deepEqual([unpinned.ok, unpinned.pins, unpinned.stale], [true, [], undefined], "unpinning everything is a change like any other");
  assert.equal((await w.call({ accountKey: "lc1", agentToken: "tok-mexha-lc1", op: "put", pins: [pin("TK-9")], at: Date.now() + 3600_000 })).status, 400, "a clock an hour ahead is refused");
});

test("the agent comes from the LiveChat login: a refused login, a login with no Agent Name and a server without storage keep pins in the browser", async (t) => {
  const w = world();
  t.after(w.restore);
  const bad = await w.call({ accountKey: "lc1", agentToken: "tok-invalid", op: "get" });
  assert.deepEqual([bad.status, bad.ok, bad.loginExpired], [401, false, true]);
  const nameless = await w.call({ accountKey: "lc1", agentToken: "tok-nobody", op: "put", pins: [pin("TK-1")], at: Date.now() });
  assert.deepEqual([nameless.ok, nameless.noAgentName], [false, true]);
  assert.equal(w.store.size, 0);
  assert.equal((await w.call({ accountKey: "lc3", agentToken: "tok-hans", op: "get" })).status, 401);
  assert.equal((await w.call({ accountKey: "lc1", agentToken: "tok-hans", op: "delete" })).status, 400);
  assert.equal((await w.call({ accountKey: "lc1", agentToken: "tok-hans", op: "get" }, "GET")).status, 405);
  delete w.env.UNKNOWN_TICKS;
  const noStore = await w.call({ accountKey: "lc1", agentToken: "tok-hans", op: "get" });
  assert.deepEqual([noStore.ok, noStore.notConfigured], [false, true]);
});

test("a login is checked with LiveChat once, not for every pin and sync", async (t) => {
  const w = world();
  t.after(w.restore);
  for (let i = 0; i < 5; i += 1) await w.call({ accountKey: "lc1", agentToken: "tok-hans", op: "get" });
  assert.equal(w.log.info, 1);
});

test("only the pinned row's own fields are stored: no pin limit (only a safety ceiling), no duplicates, nothing else from the browser", () => {
  const many = Array.from({ length: 150 }, (_, i) => pin(`TK-${i}`));
  assert.equal(cleanPins(many).length, 150, 'far more than the old limit of 10 is kept');
  assert.equal(cleanPins(Array.from({ length: TICKET_PIN_CEILING + 5 }, (_, i) => pin(`TK-${i}`))).length, TICKET_PIN_CEILING);
  const cleaned = cleanPins([
    { ref: "TK-1", fields: { status: "OPEN", secret: "x", title: "t".repeat(500), member_id: 12345, brand: { nested: true } }, agentToken: "leak", updatedAt: 5, at: "7" },
    { ref: "TK-1" }, { ref: "bad ref with spaces" }, { ref: 5 }, null, "text",
  ]);
  assert.deepEqual(cleaned, [{ ref: "TK-1", fields: { status: "OPEN", title: "t".repeat(200), member_id: "12345" }, updatedAt: "5", createdAt: "", at: 7 }]);
  assert.deepEqual(cleanPins("nope"), []);
});
