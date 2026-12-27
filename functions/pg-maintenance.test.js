// PG maintenance records, switches and the agents' status address. Fakes only: no live LiveChat, Lark or console.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { handler as adminHandler } from "./pg-maintenance-admin.js";
import { handler as agentHandler } from "./pg-maintenance.js";
import { answer, handler as testHandler, onRequest as testArea } from "./feature-test.js";
import { forgetAdminLogins } from "./_lib/admin-login.js";
import { ENDED_PREFIX, GREEN_MS, getActiveMaintenance, LOG_PREFIX, maintenanceSource, resetSourceWarning, STATE_KEY } from "./_lib/pg-maintenance.js";

const DAY = 86_400_000;

function world(t) {
  const store = new Map();
  const w = { store, down: false, busy: false, calls: [], old: null };
  const kv = {
    get: async (key) => { if (w.down) throw new Error("KV down"); return (w.old || store).get(key)?.value ?? null; },
    getWithMetadata: async (key) => ({ value: store.get(key)?.value ?? null, metadata: store.get(key)?.metadata ?? null }),
    put: async (key, value, options = {}) => { if (w.down || w.putFails) throw new Error("KV down"); store.set(key, { value, ...options }); },
    delete: async (key) => { store.delete(key); },
    list: async ({ prefix }) => ({ keys: [...store].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, entry]) => ({ name, metadata: entry.metadata })), list_complete: true }),
  };
  w.env = { LARK_APP_SECRET: "fake-secret", LIVECHAT_CLIENT_ID: "client-1", LIVECHAT_CLIENT_ID_2: "client-2", UNKNOWN_TICKS: kv };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    w.calls.push(String(url));
    assert.ok(String(url).endsWith("/v2/info"), `only the login check may be called, not ${url}`);
    if (w.busy) return { ok: false, status: 503, json: async () => ({}) };
    const who = options.headers.Authorization.replace("Bearer ", "");
    return /^(mexha|faiz)$/.test(who) ? { ok: true, status: 200, json: async () => ({ account_id: `${who}@test.local`, client_id: "client-1" }) } : { ok: false, status: 401, json: async () => ({ error: "invalid" }) };
  };
  forgetAdminLogins();
  resetSourceWarning();
  t.after(() => { globalThis.fetch = original; forgetAdminLogins(); });
  const read = (result) => ({ status: result.statusCode, ...JSON.parse(result.body) });
  w.admin = async (action, extra = {}, token = "mexha") => read(await adminHandler({ httpMethod: "POST", env: w.env, body: JSON.stringify({ accountKey: "lc1", agentToken: token, action, ...extra }) }));
  // Cloudflare KV may answer with the old value for about a minute after a save.
  w.storageLags = () => { w.old = new Map(store); };
  w.storageCatchesUp = () => { w.old = null; };
  w.agents = async () => read(await agentHandler({ httpMethod: "GET", env: w.env }));
  w.state = () => JSON.parse(store.get(STATE_KEY)?.value || "null");
  w.on = async (extra = {}) => w.admin("on", { rev: (await w.admin("list")).rev, affects: "Both", allBrands: true, ...extra });
  w.switchOn = async (feature, on = true) => w.admin("switch", { rev: (await w.admin("list")).rev, feature, on });
  return w;
}

test("filling in agent names needs a LiveChat login", async (t) => {
  const w = world(t);
  assert.deepEqual([(await w.admin("fill-agents", {}, "nobody")).status, w.store.size], [401, 0]);
});

test("ON, edit and OFF work; the server writes the names and times, whatever the browser says", async (t) => {
  const w = world(t);
  const before = Date.now();
  const on = await w.on({ note: "  Bank   side ", createdBy: "somebody else", endedAt: 5, status: "OFF" });
  assert.equal(on.status, 200);
  const record = on.active;
  assert.equal(record.createdBy, "mexha@test.local");
  assert.equal(record.status, "ON");
  assert.equal(record.note, "Bank side");
  assert.equal(record.expectedEndAt, null);
  assert.equal(record.source, "manual");
  assert.ok(record.startedAt >= before && record.endedAt === null);

  const edited = await w.admin("edit", { rev: on.rev, id: record.id, affects: "Deposit", brands: ["EZ"], allBrands: false, note: "x" }, "faiz");
  assert.deepEqual([edited.active.affects, edited.active.brands, edited.active.createdBy, edited.active.updatedBy], ["Deposit", ["EZ"], "mexha@test.local", "faiz@test.local"]);
  assert.equal(edited.active.startedAt, record.startedAt, "the start stays when none is given");

  const off = await w.admin("off", { rev: edited.rev, id: record.id }, "faiz");
  assert.equal(off.active, null);
  const { history } = await w.admin("history", { fromMs: Date.now() - DAY, toMs: Date.now() + DAY });
  assert.equal(history.length, 1);
  assert.deepEqual([history[0].affects, history[0].createdBy, history[0].endedBy, history[0].status], ["Deposit", "mexha@test.local", "faiz@test.local", "OFF"]);
});

test("without a valid LiveChat login every admin action is refused and nothing is saved", async (t) => {
  const w = world(t);
  for (const action of ["list", "on", "edit", "off", "switch", "history"]) {
    for (const token of ["", "wrong"]) {
      const refused = await w.admin(action, { rev: 0, affects: "Both", allBrands: true, feature: "banner", on: true }, token);
      assert.equal(refused.status, 401, `${action} with "${token}"`);
      assert.equal(refused.active, undefined);
    }
  }
  w.busy = true;
  assert.equal((await w.admin("list", {}, "faiz")).status, 503, "a busy LiveChat is not a refusal of the login");
  assert.equal(w.store.size, 0);
});

test("a second ON makes no duplicate and names the record to edit", async (t) => {
  const w = world(t);
  const first = await w.on({ note: "first" });
  const second = await w.on({ note: "second" });
  assert.equal(second.status, 409);
  assert.equal(second.existingId, first.active.id);
  assert.equal(w.state().active.note, "first");
});

test("a change made on top of an old list is refused and changes nothing", async (t) => {
  const w = world(t);
  const old = await w.admin("list");
  await w.on();
  const late = await w.admin("on", { rev: old.rev, note: "late", affects: "Both", allBrands: true });
  assert.equal(late.status, 409);
  assert.equal(late.conflict, true);
  assert.equal(w.state().active.note, "");
});

test("storage that still answers with the old value: ON, then the switches, then OFF right after each other all work", async (t) => {
  const w = world(t);
  const start = await w.admin("list");
  w.storageLags();
  const on = await w.admin("on", { rev: start.rev, known: start.known, affects: "Both", allBrands: true });
  assert.equal(on.banner.active.id, on.active.id, "the page can show the banner at once");
  const refreshed = await w.admin("list", { known: on.known });
  assert.equal(refreshed.active?.id, on.active.id, "Refresh does not go back to the old state");
  assert.equal((await w.admin("off", { rev: on.rev, id: on.active.id })).status, 409, "what happened on 27 December: without the signed state it is refused");
  const banner = await w.admin("switch", { rev: refreshed.rev, known: refreshed.known, feature: "banner", on: true });
  const glow = await w.admin("switch", { rev: banner.rev, known: banner.known, feature: "tierGlow", on: true });
  assert.equal(glow.status, 200, glow.error);
  const off = await w.admin("off", { rev: glow.rev, known: glow.known, id: on.active.id });
  assert.equal(off.status, 200, off.error);
  w.storageCatchesUp();
  assert.equal(w.state().active, null);
  assert.deepEqual([w.state().switches.banner.on, w.state().switches.tierGlow.on], [true, true]);
});

test("what the page last saw is only believed when this server wrote it, recently, and storage has nothing newer", async (t) => {
  const w = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const start = await w.admin("list");
  w.storageLags();
  const on = await w.admin("on", { rev: start.rev, known: start.known, affects: "Both", allBrands: true });
  const forged = { ...on.known, text: on.known.text.replaceAll("mexha", "someone") };
  assert.equal((await w.admin("list", { known: forged })).active, null);
  assert.equal((await w.admin("list", { known: "junk" })).active, null);
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await w.admin("list", { known: on.known })).active, null, "after five minutes storage is right");
  w.storageCatchesUp();
  const other = await w.admin("edit", { rev: 1, id: on.active.id, affects: "Deposit", allBrands: true }, "faiz");
  assert.equal(other.status, 200);
  assert.equal((await w.admin("off", { rev: 1, known: on.known, id: on.active.id })).status, 409, "somebody else's newer change is not undone");
});

test("wrong input is refused: no affects, no brand, a long note, an end before the start", async (t) => {
  const w = world(t);
  const bad = [{ affects: "" }, { affects: "All" }, { allBrands: false, brands: [] }, { note: "x".repeat(121) }, { startedAt: Date.UTC(2026, 0, 2), expectedEndAt: Date.UTC(2026, 0, 1) }, { startedAt: "soon" }];
  for (const extra of bad) assert.equal((await w.on(extra)).status, 400, JSON.stringify(extra));
  assert.equal(w.store.size, 0);
});

test("ON records never expire; ended ones are kept 90 days", async (t) => {
  const w = world(t);
  const on = await w.on();
  assert.equal(w.store.get(STATE_KEY).expiration, undefined);
  assert.equal(w.store.get(STATE_KEY).expirationTtl, undefined);
  await w.admin("off", { rev: on.rev, id: on.active.id });
  const [, ended] = [...w.store].find(([key]) => key.startsWith(ENDED_PREFIX));
  assert.ok(Math.abs(ended.expiration * 1000 - Date.now() - 90 * DAY) < 60_000);
});

test("toggle log: every ON, edit, switch and OFF with who and when, newest first, kept 90 days", async (t) => {
  const w = world(t);
  const on = await w.on({ note: "Bank side" });
  assert.equal(on.logged.what, "PG maintenance ON");
  const edited = await w.admin("edit", { rev: on.rev, id: on.active.id, affects: "Deposit", brands: ["EZ"], allBrands: false }, "faiz");
  const switched = await w.admin("switch", { rev: edited.rev, feature: "quickTicket", on: true });
  await w.admin("off", { rev: switched.rev, id: on.active.id }, "faiz");
  const { log } = await w.admin("log");
  assert.deepEqual(log.map((line) => [line.what, line.who]), [["PG maintenance OFF", "faiz@test.local"], ["Quick PG ticket switch ON", "mexha@test.local"], ["PG maintenance edited", "faiz@test.local"], ["PG maintenance ON", "mexha@test.local"]]);
  assert.match(log[3].detail, /^Affects: Both · Brands: All · Start: .* · Expected end: Not confirmed · Note: Bank side$/);
  assert.match(log[0].detail, /Affects: Deposit · Brands: EZ/);
  for (const [key, entry] of w.store) if (key.startsWith(LOG_PREFIX)) assert.ok(Math.abs(entry.expiration * 1000 - Date.now() - 90 * DAY) < 60_000);
});

test("toggle log: a refused change leaves no line, a log that cannot be saved does not undo the change, and it needs a login", async (t) => {
  const w = world(t);
  await w.on();
  await w.admin("off", { rev: 99, id: "x" });
  await w.admin("on", { rev: 1, affects: "Both", allBrands: true });
  assert.equal((await w.admin("log")).log.length, 1);
  assert.equal((await w.admin("log", {}, "stranger")).status, 401);
  assert.equal((await w.admin("tracking", {}, "stranger")).status, 401);
  const put = w.env.UNKNOWN_TICKS.put;
  w.env.UNKNOWN_TICKS.put = async (key, ...rest) => { if (key.startsWith(LOG_PREFIX)) throw new Error("busy"); return put(key, ...rest); };
  const switched = await w.switchOn("banner");
  assert.deepEqual([switched.status, switched.switches.banner.on, switched.logged.unsaved], [200, true, true]);
});

test("OFF: when the history cannot be saved the maintenance stays ON", async (t) => {
  const w = world(t);
  const on = await w.on();
  w.putFails = true;
  assert.equal((await w.admin("off", { rev: on.rev, id: on.active.id })).status, 502);
  w.putFails = false;
  assert.ok(w.state().active);
  assert.equal((await w.admin("off", { rev: on.rev, id: "gone" })).status, 409);
});

test("history: only what was running in the chosen days, newest first", async (t) => {
  const w = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  for (const note of ["first", "second"]) {
    const on = await w.on({ note });
    t.mock.timers.tick(DAY);
    await w.admin("off", { rev: on.rev, id: on.active.id });
  }
  const names = async (from, to) => (await w.admin("history", { fromMs: Date.UTC(2026, 11, from), toMs: Date.UTC(2026, 11, to) })).history.map((record) => record.note);
  assert.deepEqual(await names(1, 9), ["second", "first"]);
  assert.deepEqual(await names(1, 2), ["first"], "a last day is not counted in twice");
  assert.deepEqual(await names(4, 9), []);
  assert.equal((await w.admin("history", {})).status, 400);
});

test("agents get nothing while the switches are OFF, no names when ON, and the green message for ten minutes", async (t) => {
  const w = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  assert.deepEqual((await w.agents()).features, { banner: false, tierGlow: false, quickTicket: false }, "all OFF with nothing saved");
  const on = await w.on();
  assert.equal((await w.agents()).active, null);
  const switched = await w.switchOn("banner");
  assert.equal(switched.switches.banner.by, "mexha@test.local");
  const seen = await w.agents();
  assert.deepEqual(seen.features, { banner: true, tierGlow: false, quickTicket: false });
  assert.equal(seen.active.affects, "Both");
  assert.doesNotMatch(JSON.stringify(seen), /test\.local|createdBy|updatedBy/);
  await w.admin("off", { rev: switched.rev, id: on.active.id });
  t.mock.timers.tick(GREEN_MS - 1000);
  assert.equal((await w.agents()).ended.id, on.active.id);
  t.mock.timers.tick(1000);
  assert.equal((await w.agents()).ended, null);
  assert.equal((await w.admin("switch", { rev: w.state().rev, feature: "banner", on: "yes" })).status, 400);
  assert.equal((await w.admin("switch", { rev: w.state().rev, feature: "other", on: true })).status, 400);
});

test("the admin page gets the banner before the switch is ON, marked admin only; agents still get nothing", async (t) => {
  const w = world(t);
  const preview = async () => JSON.parse((await agentHandler({ httpMethod: "GET", env: w.env, queryStringParameters: { preview: "1" } })).body);
  const on = await w.on();
  const seen = await preview();
  assert.deepEqual([seen.active.id, seen.adminOnly, seen.features], [on.active.id, true, { banner: true, tierGlow: false, quickTicket: false }]);
  assert.doesNotMatch(JSON.stringify(seen), /test\.local/);
  const agents = await w.agents();
  assert.deepEqual([agents.active, agents.features.banner, agents.adminOnly], [null, false, undefined]);
  await w.switchOn("banner");
  assert.equal((await preview()).adminOnly, undefined);
  assert.ok((await w.agents()).active);
});

test("back ON within ten minutes: the green message goes", async (t) => {
  const w = world(t);
  await w.switchOn("banner");
  const on = await w.on();
  await w.admin("off", { rev: on.rev, id: on.active.id });
  assert.ok((await w.agents()).ended);
  await w.on();
  assert.equal((await w.agents()).ended, null);
});

test("when the storage cannot be read, agents and admins are told so instead of 'nothing is under maintenance'", async (t) => {
  const w = world(t);
  await w.on();
  w.down = true;
  assert.equal((await w.agents()).status, 503);
  assert.equal((await w.admin("list")).status, 503);
  assert.equal((await w.admin("on", { rev: 1, affects: "Both", allBrands: true })).status, 503);
  w.down = false;
  assert.ok(w.state().active);
});

test("MAINTENANCE_SOURCE: manual by default; console falls back to manual with one warning and no call", (t) => {
  world(t);
  const logs = [];
  const log = (line) => logs.push(line);
  const state = { active: { id: "a" } };
  assert.equal(maintenanceSource({}, log), "manual");
  assert.equal(logs.length, 0);
  assert.equal(getActiveMaintenance({ MAINTENANCE_SOURCE: "console" }, state, log), state.active);
  assert.equal(maintenanceSource({ MAINTENANCE_SOURCE: "console" }, log), "manual");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /console.*manual/);
});

test("test area: needs a login, takes only fake players, answers TEST-0001, and is given nothing to save with", async (t) => {
  const w = world(t);
  const post = async (body, token = "mexha") => { const result = await testHandler({ httpMethod: "POST", env: w.env, body: JSON.stringify({ accountKey: "lc1", agentToken: token, ...body }) }); return { status: result.statusCode, ...JSON.parse(result.body) }; };
  assert.equal((await post({ action: "options" }, "wrong")).status, 401);
  assert.equal((await post({ action: "options" })).fields.length, 10);
  const made = await post({ action: "create", number: 1, fields: { member_id: "TESTPLAYER01", amount: 5 } });
  assert.deepEqual([made.ref, made.wouldSend.amount], ["TEST-0001", 5]);
  assert.equal((await post({ action: "create", fields: { member_id: "realplayer" } })).status, 400);
  assert.equal(answer.length, 1, "it never receives the environment");
  assert.equal(w.store.size, 0);
  assert.ok(w.calls.every((url) => url.endsWith("/v2/info")));
});

test("test mode: every other endpoint refuses before it reads, saves or calls anything", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("no real call in test mode"); };
  const env = new Proxy({}, { get(_, name) { calls += 1; throw new Error(`test mode touched ${String(name)}`); } });
  let checked = 0;
  try {
    for (const file of readdirSync(new URL(".", import.meta.url))) {
      // ticket-image only reads one picture and has its own answer format; the test area has no pictures.
      if (!file.endsWith(".js") || file.endsWith(".test.js") || ["_middleware.js", "feature-test.js", "ticket-image.js"].includes(file)) continue;
      const { onRequest } = await import(`./${file}`);
      const res = await onRequest({ request: new Request(`https://widget.test/${file.slice(0, -3)}`, { method: "POST", headers: { "X-Test-Mode": "1", "Content-Type": "application/json" }, body: "{}" }), env });
      assert.equal(res.status, 403, file);
      assert.equal((await res.json()).testMode, true, file);
      checked += 1;
    }
  } finally { globalThis.fetch = original; }
  assert.ok(checked > 30, `${checked} endpoints checked`);
  assert.equal(calls, 0);
  assert.equal(typeof testArea, "function");
});
