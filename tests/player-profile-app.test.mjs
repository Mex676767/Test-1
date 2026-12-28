import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { AT, SECRET, T, world } from "./profile-world.mjs";
import { handler as lookup } from "../functions/lark-search.js";
import { handler as playerName } from "../functions/player-name.js";
import { handler as wallet } from "../functions/player-profile.js";
import { handler as admin } from "../functions/player-profile-admin.js";
import { forgetAdminLogins } from "../functions/_lib/admin-login.js";
import { forgetSwitches } from "../functions/_lib/profile-server.js";
import { lookupChatAccess } from "../functions/_lib/chat-access.js";
import { isHiddenPath } from "../functions/_middleware.js";
import { topUp } from "../scripts/profile-topup.mjs";
import { LINKS_EVERY_MS, ROWS_WARNING } from "../profile-server/src/hub.js";

const parse = (response) => ({ status: response.statusCode, ...JSON.parse(response.body) });
const look = async (w, over = {}) => { const r = parse(await lookup(w.event({ username: "player1", brand: "RM", picName: "Amy", preview: true, ...over }))); await w.settle(); return r; };
const rename = async (w, name, over = {}) => { const [pnl] = [...(w.tables[T.pnl]?.values() || [])]; const r = parse(await playerName(w.event({ recordId: pnl?.record_id || "", username: "player1", brand: "RM", expectedName: "Mr. Tan", name, ...over }))); await w.settle(); return r; };

// ---- lookup and name ----
test("read switch ON: name and the three wallet numbers come from the profile, with one extra Lark search", async (t) => {
  const off = await world(t); off.inPnl(); off.player({ fields: { Name: "Mr. New" } }); await look(off);
  const before = off.calls.filter((c) => c.kind === "search").length;
  const w = await world(t, { read: true }); w.inPnl(); w.player({ fields: { Name: "Mr. New" } });
  const { row } = await look(w);
  assert.equal(row.customerName, "Mr. New");
  assert.deepEqual(row.profile, { hasRow: true, name: "Mr. New", wallet: { current: 2000, total: -500, balance: 1500 } });
  assert.equal(w.calls.filter((c) => c.kind === "search").length - before, 1);
});
test("no Current SW: the saved balance; no row or no name: the P&L name; opening a chat never adds a row", async (t) => {
  const w = await world(t, { read: true }); w.player();
  assert.deepEqual((await look(w)).row.profile.wallet, { current: null, total: -500, balance: 1500 });
  const none = await world(t, { read: true }); none.inPnl();
  const { row } = await look(none);
  assert.deepEqual([row.customerName, row.profile.hasRow, row.profile.wallet], ["Mr. Tan", false, null]);
  assert.equal(none.writes().length, 0);
});
test("both switches OFF, no profile server, a broken profile table or an unreadable switch: the lookup answers as today", async (t) => {
  const answer = async (setup, options) => { const w = await world(t, options); w.inPnl(); w.player({ fields: { Name: "Mr. New" } }); setup?.(w); const r = await look(w); return { ...r, row: { ...r.row, pnlRecordId: "" } }; };
  const today = await answer(null, { server: false, write: false });
  assert.equal(today.row.customerName, "Mr. Tan"); assert.ok(!("profile" in today.row));
  assert.deepEqual(await answer(null, { write: false }), today);
  assert.deepEqual(await answer((w) => { w.onLark = (c) => { if (c.table === T.ZYRA) throw new Error("no connection"); }; }, { read: true }), today);
  assert.deepEqual(await answer((w) => { w.serverDown = true; forgetSwitches(); }, { read: true }), today);
});
test("both switches OFF: saving, editing and undoing a claim sends Lark exactly what it sent before", async (t) => {
  const sent = async (options) => {
    const w = await world(t, options); w.inPnl(); w.player(); const c = w.openCase();
    await w.save(c); await w.save(c, { releasedAmount: "RM28" }); await w.undo(c); await w.settle();
    return w.calls.filter((call) => call.method === "PUT" || call.kind === "create").map(({ table, method, rest, body }) => ({ table, method, rest, body }));
  };
  assert.deepEqual(await sent({ write: false }), await sent({ write: false, server: false }));
});
test("name edit: read ON writes only the profile and survives a P&L sync; read OFF writes P&L as today", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); const id = w.player();
  assert.deepEqual(await rename(w, "  <b>Mr. X</b> "), { status: 200, ok: true, customerName: "<b>Mr. X</b>", savedTo: "profile" });
  assert.deepEqual(w.writes().map((c) => c.body.fields), [{ Name: "<b>Mr. X</b>" }]);
  [...w.tables[T.pnl].values()][0].fields["Title name"] = "Synced Name";
  assert.equal((await look(w)).row.customerName, "<b>Mr. X</b>");
  assert.equal([...w.tables[T.pnl].values()][0].fields["Title name"], "Synced Name", "P&L is not touched");
  for (const bad of ["", "   ", "x".repeat(61), "a\nb"]) assert.equal((await rename(w, bad)).status, 400);
  assert.equal(w.profile(id).Name, "<b>Mr. X</b>");
  const off = await world(t); off.inPnl(); off.player();
  assert.equal((await rename(off, "Mr. X")).ok, false, "the fake P&L has no column list, so today's check answers");
  assert.equal(off.writes().length, 0);
});
test("a name edit may add the player's row, with the starting total; a failed one is reported, never sent to P&L", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); w.openCase({ "Claim Secret": true, "Released amount": 50 });
  assert.equal((await rename(w, "Mr. X")).ok, true);
  assert.deepEqual([w.profiles()[0].Name, w.profiles()[0]["Total Claim"], w.profiles()[0]["Total Bonuses Claimed"]], ["Mr. X", -50, 0]);
  w.onLark = (c) => { if (c.table === T.ZYRA) throw new Error("no connection"); };
  assert.equal((await rename(w, "Mr. Y")).status, 502);
  assert.ok(!w.calls.some((c) => c.table === T.pnl && c.method === "PUT"));
});
test("the wallet is read again after a claim without a Lark call", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); w.player(); const c = w.openCase(); await w.save(c); await w.settle();
  const calls = w.calls.length;
  assert.deepEqual(parse(await wallet(w.event({ username: "player1", brand: "RM" }))), { status: 200, ok: true, wallet: { current: 2000, total: -518, balance: 1482 }, pending: false });
  assert.equal(w.calls.length, calls);
  const off = await world(t); assert.equal(parse(await wallet(off.event({ username: "player1", brand: "RM" }))).wallet, null);
});
test("a claim costs 2 Lark calls more, and 4 more the first time a player is seen", async (t) => {
  const count = async (options, times) => { const w = await world(t, options); w.inPnl(); w.player(); for (let i = 0; i < times; i++) { await w.save(w.openCase()); await w.settle(); } return w.calls.length; };
  const first = await count({}, 1) - await count({ server: false, write: false }, 1), second = await count({}, 2) - await count({ server: false, write: false }, 2) - first;
  assert.deepEqual([first, second], [3, 2]);
});

// ---- links ----
const link = (w, over) => w.hub.link({ player: { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" }, telegram: false, at: AT, url: "https://my.livechatinc.com/chats/C1/T1", ...over });
test("links: one batch every 5 minutes, the newest of each kind, no older one, none for a player without a row", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); const id = w.player(); await look(w, { preview: false });
  await link(w, { at: AT + 5, url: "https://my.livechatinc.com/chats/C1/T2" }); await link(w, {}); // older
  await link(w, { telegram: true, url: "https://my.livechatinc.com/chats/C1/T3" });
  await w.hub.link({ player: { username: "nobody", brand: "RM", group: "ZYRA", key: "RM|nobody" }, telegram: false, at: AT, url: "https://my.livechatinc.com/chats/C9/T9" });
  assert.equal(w.writes().length, 0);
  await w.pass(LINKS_EVERY_MS + 1_000);
  assert.deepEqual([w.writes().length, w.writes()[0].kind, w.writes()[0].body.records.length], [1, "batch", 1]);
  assert.deepEqual([w.profile(id)["Latest LC Link"].link, w.profile(id)["Latest TG Link"].link], ["https://my.livechatinc.com/chats/C1/T2", "https://my.livechatinc.com/chats/C1/T3"]);
  await link(w, { at: AT + 9, url: "https://my.livechatinc.com/chats/C1/T2" }); await link(w, {}); await w.pass(LINKS_EVERY_MS * 2);
  assert.equal(w.writes().length, 1, "an unchanged or older link is not written");
  await w.hub.setSwitch({ name: "write", on: false, by: "a@x.test" }); await link(w, { at: AT + 99, url: "https://my.livechatinc.com/chats/C1/T7" }); await w.pass(LINKS_EVERY_MS * 2);
  assert.equal(w.writes().length, 1);
});
test("a lookup hands over the chat's own link, the time the conversation started and whether it is Telegram", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); w.player();
  w.livechat = async (url) => new Response(JSON.stringify(url.includes("/v2/info") ? { account_id: "amy", email: "amy@x.test" }
    : { id: "C1", users: [{ id: "amy@x.test", type: "agent", visibility: "all" }, { id: "cust", type: "customer" }], thread: { id: "T1", created_at: "2026-12-30T01:00:00Z", events: [{ type: "message", author_id: "cust", text: "hi" }] } }));
  const url = "https://my.livechatinc.com/chats/C1/T1";
  const access = await lookupChatAccess(w.env, { accountKey: "lc1", agentToken: "tok" }, url);
  assert.deepEqual([access.readOnly, access.chat], [false, { link: url, startedAt: Date.parse("2026-12-30T01:00:00Z"), telegram: false }]);
  await look(w, { preview: false, link: url, chatAccess: { accountKey: "lc1", agentToken: "tok" } });
  assert.deepEqual(w.sent.find((s) => s.what === "looked").body.link, { telegram: false, url, at: Date.parse("2026-12-30T01:00:00Z") });
});

// ---- backup copy ----
test("the nightly copy reads both tables, counts rows, warns above 18,000 and lists two rows for one player", async (t) => {
  const w = await world(t, { write: false, seeded: false }); w.player(); w.player(); w.player({ fields: { Username: "other" } });
  await w.hub.setSwitch({ name: "read", on: true, by: "a@x.test" }); await w.pass(60_000);
  const seen = await w.hub.overview();
  assert.deepEqual(seen.tables.map(({ group, rows, warning }) => [group, rows, warning]), [["TC", 0, false], ["ZYRA", 3, false]]);
  assert.equal(seen.problems[0].code, "duplicate");
  await w.hubStorage.put("counts", { ZYRA: { rows: ROWS_WARNING + 1, at: 1, startedAt: 0 } });
  assert.equal((await w.hub.overview()).tables[1].warning, true);
  assert.equal(w.writes().length, 0);
});

// ---- admin ----
const people = { boss: "Boss@x.test", agent: "agent@x.test" };
const asAdmin = async (w, who, action, extra = {}) => { w.livechat = async (url, options) => { assert.match(url, /accounts\.livechat\.com\/v2\/info/); const email = people[String(options.headers.Authorization).slice(7)]; return new Response(JSON.stringify(email ? { account_id: "x", email } : { error: "bad" }), { status: email ? 200 : 401 }); }; return parse(await admin(w.event({ accountKey: "lc1", agentToken: who, action, email: "boss@x.test", ...extra }))); };
test("admin section: only a login on the list, checked by the server; an empty list means nobody", async (t) => {
  forgetAdminLogins();
  const w = await world(t, { write: false }); w.env.PROFILE_ADMIN_EMAILS = "boss@x.test, second@x.test";
  for (const action of ["list", "switch", "retry", "accept"]) assert.equal((await asAdmin(w, "agent", action, { name: "write", on: true, confirmed: true })).status, 403);
  assert.equal((await asAdmin(w, "nobody", "list")).status, 401);
  assert.equal((await w.hub.switches()).write, false);
  assert.equal((await asAdmin(w, "boss", "list")).ok, true);
  w.env.PROFILE_ADMIN_EMAILS = " "; assert.equal((await asAdmin(w, "boss", "list")).status, 403);
  delete w.env.PROFILE_ADMIN_EMAILS; assert.equal((await asAdmin(w, "boss", "list")).status, 403);
});
test("switches: OFF by default, ask for a confirmation, log who and when; write needs the old claims first", async (t) => {
  forgetAdminLogins();
  const w = await world(t, { write: false, seeded: false }); w.env.PROFILE_ADMIN_EMAILS = "boss@x.test";
  const start = await asAdmin(w, "boss", "list"); assert.deepEqual([start.switches.read.on, start.switches.write.on], [false, false]);
  assert.equal((await asAdmin(w, "boss", "switch", { name: "read", on: true })).status, 400);
  const refused = await asAdmin(w, "boss", "switch", { name: "write", on: true, confirmed: true }); assert.equal(refused.status, 400); assert.match(refused.error, /old claims/);
  await w.hub.seeded({ claims: 3 });
  const on = await asAdmin(w, "boss", "switch", { name: "write", on: true, confirmed: true });
  assert.equal(on.switches.write.on, true); assert.deepEqual([on.log[0].name, on.log[0].on, on.log[0].by], ["write", true, "boss@x.test"]); assert.ok(on.log[0].at >= AT);
});
test("the Worker refuses a request without the secret, and its folder is hidden on the site", async (t) => {
  const w = await world(t);
  for (const headers of [{}, { Authorization: "Bearer wrong" }]) assert.equal((await fetch("https://profile.test/overview", { method: "POST", headers })).status, 401);
  assert.equal((await fetch("https://profile.test/toString", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` } })).status, 404);
  assert.ok(isHiddenPath("/profile-server/src/ledger.js")); assert.ok(w);
});

// ---- the script ----
const START = Date.parse("2026-12-28T19:42:00+08:00"), H = 3_600_000;
const run = (w, mode, over = {}) => topUp({ url: "https://profile.test", secret: SECRET, tables: [T.ca], mode, pause: async () => {}, log: () => {}, ...over });
const sw = (amount, over = {}) => ({ Inquiry: ["Grace Period"], "Released amount": amount, "Claim Secret": true, ...over });
const logLine = (w, caseId, at, amount, program = "gracePeriod") => w.row(T.log, { "CA Record ID": caseId, "Claim Time": at, Program: program, Amount: amount });
async function goLive(t) {
  const w = await world(t, { write: false, seeded: false }); w.inPnl(); const id = w.player();
  const old = w.openCase(sw(18), { createdAt: START - H }), fresh = w.openCase(sw(20), { createdAt: START + H });
  const late = w.openCase(sw(7), { createdAt: START - H, modifiedAt: START + H }); logLine(w, late, START + H, 7);
  const edited = w.openCase(sw(28), { createdAt: START - H, modifiedAt: START + H }); logLine(w, edited, START - H, 18);
  const undone = w.openCase({ Inquiry: [] }, { createdAt: START - H, modifiedAt: START + H }); logLine(w, undone, START - H, 18); logLine(w, undone, START + H, -18, "undo:gracePeriod");
  const unclear = w.openCase(sw(9), { createdAt: START - H, modifiedAt: START + H });
  w.row(T.log, { "Claim Time": START, Program: "x", Amount: 1 });
  return { w, id, old, fresh, late, edited, undone, unclear };
}
test("script: the dry run writes nothing and shows claims, RM and the undecided ones per brand", async (t) => {
  const { w, edited, undone, unclear } = await goLive(t);
  const result = await run(w, "dry-run");
  assert.deepEqual(result.table, [{ Brand: "RM", "Old claims to save": 1, "Old RM": 18, "Claims to add": 2, "RM to add": 27, "Edits/undos": 0, "New rows": 0, Problems: 3 }]);
  assert.deepEqual(result.problems.map((p) => [p.caseId, p.why]).sort(), [[edited, "changed"], [undone, "changed"], [unclear, "unclear"]].sort());
  assert.equal(result.withoutId, 1);
  assert.ok(w.calls.every((c) => ["search", "get"].includes(c.kind))); assert.ok(w.sent.every((s) => ["scan", "known"].includes(s.what)));
  assert.ok(!JSON.stringify(result).includes("player1"), "no player names");
});
test("script: go-live in order: old claims, switch, top-up; a second run adds nothing, an old case then only moves the difference", async (t) => {
  const { w, id, old, fresh } = await goLive(t);
  await assert.rejects(run(w, "top-up"), /OFF/);
  assert.equal((await run(w, "save-old")).saved, 1); assert.equal(w.writes().length, 0);
  assert.equal((await run(w, "save-old")).saved, 0);
  await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" });
  await run(w, "top-up"); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [-527, 12]);
  const again = await run(w, "top-up"); await w.settle();
  assert.deepEqual([again.sent, w.profile(id)["Total Claim"]], [0, -527]);
  await w.save(old, { releasedAmount: "RM28" }); await w.save(fresh, { releasedAmount: "RM20" }); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], -537);
});
test("script: the top-up stops when old claims are not saved; what changed while the switch was OFF is caught up", async (t) => {
  const { w, id, old, fresh } = await goLive(t);
  await w.hub.seeded({ claims: 0 }); await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" });
  await assert.rejects(run(w, "top-up"), /--save-old/); assert.equal(w.writes().length, 0);
  await run(w, "save-old"); await run(w, "top-up"); await w.settle();
  await w.hub.setSwitch({ name: "write", on: false, by: "a@x.test" }); w.offset += H;
  await w.undo(fresh); await w.save(old, { releasedAmount: "RM19" }); await w.settle(); assert.equal(w.profile(id)["Total Claim"], -527);
  await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" });
  assert.equal((await run(w, "dry-run")).table[0]["Edits/undos"], 2);
  await run(w, "top-up"); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [-508, 11]);
});
test("script: a row created later already includes older claims; no row: one is added; several tables", async (t) => {
  const w = await world(t, { write: false, seeded: false }); w.inPnl(); const id = w.player({ createdAt: START + 5 * H });
  w.openCase(sw(20), { createdAt: START + H }); w.row("tblJanuary01", { Username: "player1", Brand: "RM", ...sw(5) }, { createdAt: START + 6 * H });
  w.inPnl({ Username: "player2", "Title name": "Ms. Lee" }); w.openCase({ Username: "player2", ...sw(11) }, { createdAt: START + H }); w.openCase({ Username: "player2", ...sw(4) }, { createdAt: START - H });
  w.openCase({ Brand: "AS", ...sw(3) });
  const tables = [T.ca, "tblJanuary01"];
  const dry = await run(w, "dry-run", { tables });
  assert.deepEqual([dry.table[0]["Old claims to save"], dry.table[0]["Claims to add"], dry.table[0]["New rows"], dry.skipped], [2, 2, 1, 1]);
  await run(w, "save-old", { tables }); await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" }); await run(w, "top-up", { tables }); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], -505);
  const added = w.profiles().find((f) => f.Username === "player2");
  assert.deepEqual([w.profiles().length, added["Total Claim"], added["Total Bonuses Claimed"], added.Name], [2, -15, 1, "Ms. Lee"]);
});

// ---- the widget ----
const source = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const fn = (name) => source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
test("widget: the wallet view, nothing when it is not loaded, and the name shown as plain text", () => {
  const api = vm.runInNewContext(`${fn("escapeHtml")}\n${fn("renderWallet")}\n({ renderWallet, escapeHtml })`);
  const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(text(api.renderWallet({ current: 2000, total: -518.5, balance: 1481.5 })), "Current SW RM2,000 Total Claim -RM518.50 Balance SW RM1,481.50");
  assert.equal(text(api.renderWallet({ current: null, total: -18, balance: 40 })), "Current SW — Total Claim -RM18 Balance SW RM40 SW not in P&amp;L");
  assert.equal(api.renderWallet(null), ""); assert.equal(api.renderWallet(undefined), "");
  assert.equal(api.escapeHtml("<b>x</b>"), "&lt;b&gt;x&lt;/b&gt;");
});
