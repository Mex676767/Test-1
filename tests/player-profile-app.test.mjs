import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { AT, SECRET, T, world } from "./profile-world.mjs";
import { handler as lookup } from "../functions/lark-search.js";
import { handler as playerName } from "../functions/player-name.js";
import { handler as admin } from "../functions/player-profile-admin.js";
import { forgetProfileAccess } from "../functions/_lib/profile-access.js";
import { forgetSwitches } from "../functions/_lib/profile-server.js";
import { lookupChatAccess } from "../functions/_lib/chat-access.js";
import { isHiddenPath } from "../functions/_middleware.js";
import { topUp } from "../scripts/profile-topup.mjs";
import { COPY_EVERY_MS, LINKS_EVERY_MS, ROWS_WARNING } from "../profile-server/src/hub.js";

const parse = (response) => ({ status: response.statusCode, ...JSON.parse(response.body) });
const look = async (w, over = {}) => { const r = parse(await lookup(w.event({ username: "player1", brand: "RM", picName: "Amy", preview: true, ...over }))); await w.settle(); return r; };
const rename = async (w, name, over = {}) => { const [pnl] = [...(w.tables[T.pnl]?.values() || [])]; const r = parse(await playerName(w.event({ recordId: pnl?.record_id || "", username: "player1", brand: "RM", expectedName: "Mr. Tan", name, ...over }))); await w.settle(); return r; };

// ---- lookup and name ----
test("read switch ON: the name comes from the profile, with one extra Lark search, and no wallet or claim number is sent", async (t) => {
  const off = await world(t); off.inPnl(); off.player({ fields: { Name: "Mr. New" } }); await look(off);
  const before = off.calls.filter((c) => c.kind === "search").length;
  const w = await world(t, { read: true }); w.inPnl(); w.player({ fields: { Name: "Mr. New" } });
  const { row } = await look(w);
  assert.equal(row.customerName, "Mr. New");
  assert.deepEqual(row.profile, { hasRow: true, name: "Mr. New" });
  assert.doesNotMatch(JSON.stringify(row), /wallet|Total Claim|Balance|Current SW|-500|1500|2000/i);
  assert.equal(w.calls.filter((c) => c.kind === "search").length - before, 1);
});
test("no row or no name: the P&L name; opening a chat never adds a row", async (t) => {
  const unnamed = await world(t, { read: true }); unnamed.inPnl(); unnamed.player();
  assert.equal((await look(unnamed)).row.customerName, "Mr. Tan");
  const none = await world(t, { read: true }); none.inPnl();
  const { row } = await look(none);
  assert.deepEqual([row.customerName, row.profile], ["Mr. Tan", { hasRow: false, name: "" }]);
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
test("merged but not live yet: every answer and every Lark call is the one of today, and nothing reaches the profile server but the question if it is ON", async (t) => {
  const day = async (options, setup) => {
    const w = await world(t, { write: false, seeded: false, ...options }); w.inPnl(); w.player({ fields: { Name: "Other Name" } }); setup?.(w); forgetSwitches();
    const c = w.openCase(), answers = [await look(w, { preview: false }), await w.save(c), await w.save(c, { releasedAmount: "RM28" }), await w.undo(c), await w.save(w.openCase({ Username: "player2" })), await rename(w, "Mr. X")];
    await w.settle(); await w.pass(2 * 86_400_000);
    // The claim columns and the time a case was made are read in the same call; everything else must be equal.
    const calls = w.calls.map(({ table, method, rest, body }) => ({ table, method, rest, body: { ...body, field_names: undefined, automatic_fields: undefined } })).map((call) => JSON.stringify(call)).sort();
    return { w, calls, answers: JSON.parse(JSON.stringify(answers, (key, value) => (/^(created|last_modified)_time$/.test(key) ? undefined : value))) };
  };
  await day({ server: false }); // Lark's column list is kept from the first time on
  const today = await day({ server: false }), merged = await day({});
  assert.deepEqual(merged.answers, today.answers); assert.deepEqual(merged.calls, today.calls); assert.ok(today.calls.length > 10);
  assert.deepEqual([...new Set(merged.w.sent.map((s) => s.what))], ["switches"]);
  assert.deepEqual([merged.w.writes().length, merged.w.kv.map.size], [0, today.w.kv.map.size]);
  // The new server hangs: one save in 15 seconds waits 2 seconds, no other one does.
  const hangs = await day({}, (w) => { w.serverHangs = true; }); assert.deepEqual(hangs.answers, today.answers);
  const again = performance.now(); await hangs.w.save(hangs.w.openCase()); const first = performance.now() - again;
  const more = performance.now(); await hangs.w.save(hangs.w.openCase()); const second = performance.now() - more;
  assert.ok(first < 3_000, `first ${first}`); assert.ok(second < 500, `second ${second}`);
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
  const w = await world(t, { read: true }); w.inPnl(); w.oldClaim(50, { at: Date.parse("2026-08-05T10:00:00+08:00") }); w.claimDown = true;
  const silent = await rename(w, "Mr. X"); assert.deepEqual([silent.status, w.profiles().length], [502, 0]); assert.match(silent.error, /Try again in a moment/); w.claimDown = false;
  assert.equal((await rename(w, "Mr. X")).ok, true);
  assert.deepEqual([w.profiles()[0].Name, w.profiles()[0]["Total Claim"], w.profiles()[0]["Total Bonuses Claimed"], w.profiles()[0]["Last Claim Date"]], ["Mr. X", -50, 1, Date.parse("2026-08-05T00:00:00+08:00")]);
  w.onLark = (c) => { if (c.table === T.ZYRA) throw new Error("no connection"); };
  assert.equal((await rename(w, "Mr. Y")).status, 502);
  assert.ok(!w.calls.some((c) => c.table === T.pnl && c.method === "PUT"));
});
test("a claim costs 2 Lark calls more, also the first time a player is seen", async (t) => {
  const count = async (options, times) => { const w = await world(t, options); w.inPnl(); w.player(); for (let i = 0; i < times; i++) { await w.save(w.openCase()); await w.settle(); } return w.calls.length; };
  const first = await count({}, 1) - await count({ server: false, write: false }, 1), second = await count({}, 2) - await count({ server: false, write: false }, 2) - first;
  assert.deepEqual([first, second], [2, 2]);
});

// ---- links ----
const link = (w, over) => w.hub.link({ player: { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" }, telegram: false, at: AT, url: "https://my.livechatinc.com/chats/C1/T1", ...over });
test("links: one removed row among many never makes more than 50 calls in one alarm, and the inquiries still go", async (t) => {
  const w = await world(t, { inquiries: true, read: true }), ids = []; for (let i = 0; i < 80; i++) ids.push(w.player({ fields: { Username: `many${i}` } }));
  for (let done = (await w.hub.copyStep({ restart: true })).done; !done;) ({ done } = await w.hub.copyStep());
  for (let i = 0; i < 80; i++) await w.hub.link({ player: { username: `many${i}`, brand: "RM", group: "ZYRA", key: `RM|many${i}` }, telegram: false, url: `https://my.livechatinc.com/chats/C${i}/T${i}`, at: Date.now() });
  w.tables[T.ZYRA].delete(ids[0]); const c = w.openCase({ Username: "many5" }); await w.save(c, { inquiry: ["KYC"], releasedAmount: "", claimSecret: false }); await w.settle(); await w.pass(20 * 60_000);
  assert.ok(w.mostCalls > 30 && w.mostCalls <= 50, String(w.mostCalls)); assert.equal(w.inquiryRow("many5").KYC, 1); assert.equal(w.profiles().filter((row) => row["Link LC"] || Object.values(row).some((value) => String(value?.link || "").includes("livechatinc"))).length, 79);
});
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

// ---- the copy of the two tables ----
test("the copy: both tables read at once, then within every hour; unchanged rows are not written again; removed and double rows are noticed", async (t) => {
  const w = await world(t, { write: false, seeded: false }); const gone = w.player({ fields: { Username: "leaves" } }); w.player(); w.player({ fields: { Username: "other" } });
  await w.hub.setSwitch({ name: "read", on: true, by: "a@x.test" }); await w.pass(60_000);
  const names = async () => (await w.hub.players()).rows.map((row) => row.username);
  assert.deepEqual(await names(), ["leaves", "other", "player1"]);
  assert.deepEqual((await w.hub.overview()).tables.map(({ group, rows, warning }) => [group, rows, warning]), [["TC", 0, false], ["ZYRA", 3, false]]);
  const written = w.hubStorage.sqlWrites, calls = w.calls.length;
  await w.pass(3_600_000);
  assert.equal(w.hubStorage.sqlWrites, written, "nothing changed in Lark, nothing written");
  assert.equal(w.calls.length - calls, 2, "one page of 500 rows for each table");
  w.tables[T.ZYRA].delete(gone); const twin = w.player(); [...w.tables[T.ZYRA].values()].find((row) => row.fields.Username === "other").fields.Tier = "Tier V";
  await w.pass(3_600_000);
  assert.deepEqual(await names(), ["other", "player1", "player1"]);
  assert.equal((await w.hub.players({ q: "other" })).rows[0].tier, "Tier V", "a change from Lark is there within the hour");
  assert.equal((await w.hub.overview()).problems[0].code, "duplicate");
  w.tables[T.ZYRA].delete(twin); await w.pass(3_600_000);
  assert.deepEqual((await w.hub.overview()).problems, [], "one row again: solved by itself");
  await w.hubStorage.put("counts", { ZYRA: { rows: ROWS_WARNING + 1, at: 1 } });
  assert.equal((await w.hub.overview()).tables[1].warning, true);
  assert.equal(w.writes().length, 0);
});
test("the copy: a page that did not change is not compared row by row; a reading that stops half-way still finds the rows that are gone; once a day all is compared", async (t) => {
  const w = await world(t, { read: true }); for (let i = 0; i < 1_100; i++) w.player({ fields: { Username: `many${i}` } }); await w.pass(COPY_EVERY_MS + 60_000);
  const asked = []; const { sql } = w.hubStorage, exec = sql.exec; sql.exec = (query, ...values) => { if (/FROM rows WHERE (record_id IN|grp)/.test(query)) asked.push(query.slice(0, 20)); return exec(query, ...values); };
  await w.pass(COPY_EVERY_MS + 60_000); assert.equal(asked.length, 0, "nothing changed: no row is read");
  const all = [...w.tables[T.ZYRA].keys()]; w.tables[T.ZYRA].delete(all[3]); let calls = 0;
  w.onLark = (call) => { if (call.kind === "search" && call.table === T.ZYRA && ++calls === 3) throw new Error("no connection"); };
  await w.pass(COPY_EVERY_MS); w.onLark = null; await w.pass(COPY_EVERY_MS); assert.equal((await w.hub.players({ q: "many3" })).rows.some((row) => row.username === "many3"), false); assert.equal((await w.hub.players()).total, 1_099);
  // Something went wrong in the copy itself: the daily full comparison puts it right.
  w.hub.sql.exec("UPDATE rows SET fields = '{}', tier = 'wrong' WHERE username = 'many7'"); await w.pass(2 * COPY_EVERY_MS); assert.equal((await w.hub.players({ q: "many7", tier: "wrong" })).total, 1); await w.pass(24 * 3_600_000); assert.equal((await w.hub.players({ q: "many7", tier: "wrong" })).total, 0);
});
test("the copy: several pages; a page that was on its way does not go over what the app just wrote; an error starts again later; write switch only = once a night", async (t) => {
  const w = await world(t, { read: true }); w.inPnl(); const id = w.player(); const c = w.openCase();
  for (let i = 0; i < 1_100; i++) w.player({ fields: { Username: `many${i}` } });
  let during = true, down = false;
  w.onLark = async (call, run) => { if (call.kind !== "search" || call.table !== T.ZYRA || call.body.filter?.conditions?.length) return; if (down) throw new Error("no connection"); if (during) { during = false; const old = await run(); await w.save(c); await w.settle(); return old; } };
  await w.pass(COPY_EVERY_MS + 60_000);
  assert.equal(during, false); assert.equal(w.profile(id)["Total Claim"], -518);
  assert.equal((await w.hub.players({ q: "player1" })).rows[0].total, -518);
  assert.equal((await w.hub.players()).total, 1_101);
  down = true; w.player({ fields: { Username: "late" } }); await w.pass(COPY_EVERY_MS + 60_000);
  assert.equal((await w.hub.players()).total, 1_101, "nothing is lost while Lark is down");
  down = false; await w.pass(15 * 60_000); assert.equal((await w.hub.players()).total, 1_102);
  const night = await world(t); const calls = night.calls.length; await night.pass(86_400_000);
  assert.equal(night.calls.length - calls, 2);
});

// ---- who may open the section ----
const PEOPLE = {
  owner: { login: "uOwner", email: "owner@x.test", role: "owner" }, vice: { login: "uVice", email: "vice@x.test", role: "viceowner" }, boss: { login: "uBoss", email: "boss@x.test", role: "administrator" },
  leader: { login: "uLead", email: "lead@x.test", role: "normal", tag: "Leader" }, agent: { login: "uAgent", email: "agent@x.test", role: "normal", tag: "Agent" },
  qa: { login: "uQa", email: "qa@x.test", role: "normal", tag: "QA" }, untagged: { login: "uNone", email: "none@x.test", role: "normal", tag: "" }, stranger: { login: "uNew", email: "new@x.test", role: "normal" },
};
const office = (w, account = "lc1") => {
  w.asked = { roles: 0 }; w.liveChatDown = false;
  for (const { login, email, tag } of Object.values(PEOPLE)) if (tag !== undefined) w.row(T.logins, { "LiveChat Account": account, "LiveChat Login": login, "Livechat Email": email, "Agent Name": `96 ${login}`, ...(tag ? { Role: tag } : {}) }, { id: `rec${login}00000` });
  w.livechat = async (url, options) => {
    const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const byToken = PEOPLE[String(options.headers.Authorization).replace("Bearer ", "")];
    if (url.endsWith("/v2/info")) return byToken ? answer({ account_id: byToken.login, email: byToken.email }) : answer({ error: "bad" }, 401);
    assert.match(url, /configuration\/action\/get_agent$/); w.asked.roles += 1;
    if (w.liveChatDown) return answer({ error: { message: "down" } }, 503);
    const found = Object.values(PEOPLE).find((person) => person.email === JSON.parse(options.body).id);
    return answer({ id: found.email, account_id: found.login, role: found.role });
  };
};
const ask = async (w, who, action, extra = {}) => { const r = parse(await admin(w.event({ accountKey: "lc1", agentToken: who, action, ...extra }))); await w.settle(); return r; };
const ACTIONS = [["list"], ["switch", { name: "write", on: true, confirmed: true }], ["retry", { id: "x" }], ["accept", { id: "x", confirmed: true }], ["players"], ["player", { id: "rec00000001" }], ["rename", { id: "rec00000001", name: "X" }], ["refresh"]];
test("Player Profile: LiveChat owner, vice owner, admin and Leader may; agent, QA, no tag and no row are refused for every action", async (t) => {
  const w = await world(t, { write: false, read: true }); office(w); w.player();
  for (const who of ["owner", "vice", "boss", "leader"]) assert.equal((await ask(w, who, "list")).ok, true, who);
  for (const who of ["agent", "qa", "untagged", "stranger"]) for (const [action, extra] of ACTIONS) {
    const refused = await ask(w, who, action, { ...extra, role: "Leader", email: "boss@x.test", name: extra?.name || "96 uLead", login: "uLead", via: "LiveChat admin" });
    assert.deepEqual([refused.status, refused.notAdmin, refused.rows, refused.player], [403, true, undefined, undefined], `${who} ${action}`);
  }
  assert.equal((await ask(w, "nobody", "list")).status, 401);
  assert.equal((await w.hub.switches()).write, false);
});
test("Player Profile: a Leader only on the LiveChat account of their own row", async (t) => {
  const w = await world(t); office(w, "lc2");
  assert.equal((await ask(w, "leader", "list")).status, 403);
  assert.equal((await ask(w, "leader", "list", { accountKey: "lc2" })).ok, true);
});
test("Player Profile: the answer is kept 5 minutes; a tag or a LiveChat role that was taken away stops working then", async (t) => {
  const w = await world(t); office(w);
  for (const who of ["leader", "boss"]) { await ask(w, who, "list"); await ask(w, who, "list"); }
  assert.equal(w.asked.roles, 2, "LiveChat is asked once per person");
  delete w.tables[T.logins].get("recuLead00000").fields.Role; PEOPLE.boss.role = "normal"; t.after(() => { PEOPLE.boss.role = "administrator"; });
  w.offset += 5 * 60_000 + 1_000;
  for (const who of ["leader", "boss"]) assert.equal((await ask(w, who, "list")).status, 403, who);
});
test("Player Profile: one source down = the other decides; both down = refused", async (t) => {
  const w = await world(t); office(w); let larkDown = false;
  w.onLark = (call) => { if (larkDown && call.table === T.logins) throw new Error("no connection"); };
  w.liveChatDown = true;
  assert.equal((await ask(w, "leader", "list")).ok, true); assert.equal((await ask(w, "boss", "list")).status, 403);
  w.liveChatDown = false; assert.equal((await ask(w, "boss", "list")).ok, true, "a no while LiveChat was down is not kept");
  forgetProfileAccess(); larkDown = true;
  assert.equal((await ask(w, "boss", "list")).ok, true); assert.equal((await ask(w, "leader", "list")).status, 403);
  forgetProfileAccess(); w.liveChatDown = true;
  for (const who of ["boss", "leader"]) assert.equal((await ask(w, who, "list")).status, 503, who);
});

// ---- switches and the log ----
test("nothing is ON before go-live, the admin page cannot turn anything ON or OFF, and every change is logged; write needs the old claims first", async (t) => {
  const w = await world(t, { write: false, seeded: false }); office(w);
  const start = await ask(w, "boss", "list"); assert.deepEqual([start.switches.read.on, start.switches.write.on, start.catchUp], [false, false, null]);
  await assert.rejects(w.hub.setSwitch({ name: "write", on: true, by: "x" }), /old claims/);
  await w.hub.goLive({ claims: 3, by: "Go-live script", via: "script" });
  for (const who of ["boss", "leader"]) assert.equal((await ask(w, who, "switch", { name: "write", on: false, confirmed: true })).status, 400, who);
  const on = await ask(w, "boss", "list");
  assert.deepEqual([on.switches.write.on, on.switches.read.on, on.seeded.claims, on.log.map((line) => line.name).sort(), on.log[0].on, on.log[0].by, on.log[0].via], [true, true, 3, ["read", "write"], true, "Go-live script", "script"]); assert.ok(on.log[0].at >= AT);
});
test("write switch ON again: the page asks for the top-up with the time it was OFF, until a top-up ran", async (t) => {
  const w = await world(t, { write: false }); office(w); const turn = (on) => w.hub.setSwitch({ name: "write", on, by: "x" });
  assert.equal((await turn(true)).catchUp.from, Date.parse("2026-12-28T19:42:00+08:00"), "the first time: since the totals were filled");
  await w.hub.toppedUp({ epoch: (await w.hub.switches()).epoch }); assert.equal((await ask(w, "boss", "list")).catchUp, null);
  const offAt = (await turn(false)).switches.write.at; assert.equal((await ask(w, "boss", "list")).catchUp, null, "nothing to catch up while it is OFF");
  w.offset += 3_600_000; const again = await turn(true);
  assert.deepEqual(again.catchUp, { from: offAt, to: again.switches.write.at });
  const { epoch } = await w.hub.switches(); w.offset += 1_000; await turn(false); w.offset += 1_000; await turn(true);
  await w.hub.toppedUp({ epoch }); assert.equal((await ask(w, "boss", "list")).catchUp.from, offAt, "a top-up from before it was OFF again does not count");
});
test("'Fixed by hand' asks for a confirmation and is logged with the person", async (t) => {
  const w = await world(t); office(w); w.inPnl(); const id = w.player(); const c = w.openCase(); await w.save(c); await w.settle();
  w.profile(id)["Total Claim"] = -5; await w.undo(c); await w.settle();
  const [item] = (await ask(w, "leader", "list")).problems; assert.equal(item.claimId, c);
  assert.equal((await ask(w, "leader", "accept", { id: item.id })).status, 400);
  const done = await ask(w, "leader", "accept", { id: item.id, confirmed: true });
  assert.deepEqual(done.problems, []);
  const { at, ...line } = done.log[0]; assert.ok(at); assert.deepEqual(line, { what: "fixed", claimId: c, brand: "RM", by: "lead@x.test", via: "Leader" });
});

// ---- the player table ----
const table = async (w, query = {}) => ask(w, "leader", "players", { query });
test("player table: columns, search, filters, sorting and 50 rows per page, without a Lark call", async (t) => {
  const w = await world(t, { read: true }); office(w); await ask(w, "leader", "list");
  for (let i = 0; i < 120; i++) w.player({ fields: { Username: `p${String(i).padStart(3, "0")}`, Name: i === 7 ? "Ms. O'Neil 100%" : "", "Current SW": { type: 2, value: [1000 + i] }, "Total Claim": -i, "Total Bonuses Claimed": i % 10, Tier: { type: 1, value: [{ text: i % 2 ? "Tier 3" : "Tier V" }] }, "VIP Status": { type: 1, value: [{ text: "VVIP" }] }, ...(i === 5 ? { "Former VVIP": "Yes" } : {}) } });
  w.player({ table: T.TC, fields: { Username: "0123", Brand: "JOM", "Balance SW": -40, "Total Claim": -90 } });
  await w.pass(COPY_EVERY_MS + 60_000); const calls = w.calls.filter((c) => c.table !== T.logins).length;
  const first = await table(w);
  assert.deepEqual([first.total, first.pages, first.rows.length, first.rows[0].username, first.syncing], [121, 3, 50, "0123", false]); assert.ok(first.syncedAt > AT);
  assert.deepEqual({ ...first.rows[2], id: "" }, { id: "", username: "p001", name: "", brand: "RM", tier: "Tier 3", vip: "VVIP", former: "", current: 1001, total: -1, balance: 1000, claims: 1, inquiries: 0, lastInquiry: "", lastInquiryAt: 0 });
  assert.deepEqual([(await table(w, { page: 3 })).rows.length, (await table(w, { page: 99 })).page], [21, 3]);
  const names = async (query) => (await table(w, query)).rows.map((row) => row.username);
  assert.deepEqual(await names({ q: "P01" }), Array.from({ length: 10 }, (_, i) => `p01${i}`)); assert.deepEqual(await names({ q: "o'neil 100%" }), ["p007"]); assert.deepEqual(await names({ q: "%" }), ["p007"]);
  assert.deepEqual(await names({ group: "TC" }), ["0123"]); assert.deepEqual(await names({ brand: "JOM" }), ["0123"]); assert.deepEqual(await names({ former: "Yes" }), ["p005"]);
  assert.deepEqual([(await table(w, { tier: "Tier V", vip: "VVIP" })).total, (await table(w, { tier: "(empty)" })).total], [60, 1]);
  assert.deepEqual((await names({ sort: "balance" })).slice(0, 2), ["0123", "p000"]); assert.equal((await names({ sort: "claims", down: true }))[0], "0123");
  assert.deepEqual((await table(w, { sort: "username; DROP TABLE rows", q: "'; DELETE FROM rows; --" })).total, 0); assert.equal((await table(w)).total, 121);
  assert.deepEqual([first.options.tier, first.options.brand], [["(empty)", "Tier 3", "Tier V"], [{ group: "TC", code: "JOM" }, { group: "ZYRA", code: "RM" }]]);
  assert.equal(w.calls.filter((c) => c.table !== T.logins).length, calls);
});
test("player table: one player opened, a claim shows straight away, the name can be edited; read switch OFF sends nothing", async (t) => {
  const w = await world(t, { read: true }); office(w); w.inPnl(); const id = w.player({ fields: { "Latest TG Link": { link: "https://my.livechatinc.com/chats/A/B", text: "x" }, "Latest LC Link": { link: "javascript:alert(1)", text: "x" } } });
  await w.pass(COPY_EVERY_MS + 60_000); await w.save(w.openCase()); await w.settle();
  assert.deepEqual([(await table(w)).rows[0].total, (await table(w)).rows[0].claims], [-518, 11]);
  const { player } = await ask(w, "leader", "player", { id });
  assert.deepEqual([player.wallet, player.counts.length, player.counts.find((item) => item.name === "Grace Period").count, player.tg, player.lc], [{ current: 2000, total: -518, balance: 1482 }, 13, 5, "https://my.livechatinc.com/chats/A/B", ""]);
  assert.ok(player.lastClaim > 0);
  assert.equal((await ask(w, "leader", "rename", { id, name: " " })).status, 400);
  assert.equal((await ask(w, "leader", "rename", { id, name: " Mr. New " })).player.name, "Mr. New");
  assert.deepEqual([w.profile(id).Name, (await table(w, { q: "mr. new" })).total], ["Mr. New", 1]); assert.ok(!w.calls.some((c) => c.table === T.pnl && c.method === "PUT"));
  await w.hub.setSwitch({ name: "read", on: false, by: "a@x.test" });
  for (const [action, extra] of [["players"], ["player", { id }], ["rename", { id, name: "Z" }], ["refresh"]]) assert.deepEqual(await ask(w, "leader", action, extra), { status: 200, ok: true, off: true }, action);
  assert.equal(w.profile(id).Name, "Mr. New");
});
test("player table: Refresh reads Lark again in the background, at most every 5 minutes", async (t) => {
  const w = await world(t, { read: true }); office(w); w.player(); await w.pass(COPY_EVERY_MS + 60_000); const pages = () => w.calls.filter((c) => c.kind === "search" && !c.body.filter?.conditions?.length && [T.TC, T.ZYRA].includes(c.table)).length;
  await w.pass(6 * 60_000); const before = pages();
  assert.equal((await ask(w, "leader", "refresh")).syncing, true); await ask(w, "leader", "refresh"); await w.pass(60_000);
  assert.equal(pages() - before, 2); assert.equal((await ask(w, "leader", "refresh")).syncing, false); await w.pass(60_000); assert.equal(pages() - before, 2);
});
test("the Worker refuses a request without the secret, and its folder is hidden on the site", async (t) => {
  const w = await world(t);
  for (const headers of [{}, { Authorization: "Bearer wrong" }]) assert.equal((await fetch("https://profile.test/overview", { method: "POST", headers })).status, 401);
  assert.equal((await fetch("https://profile.test/toString", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` } })).status, 404);
  assert.ok(isHiddenPath("/profile-server/src/ledger.js")); assert.ok(w);
});

// ---- the script ----
const START = Date.parse("2026-12-28T19:42:00+08:00"), H = 3_600_000;
const start = (w, mode, over = {}) => topUp({ url: "https://profile.test", secret: SECRET, tables: [T.ca], mode, pause: async () => {}, log: () => {}, dryRuns: w.dryRuns ||= memory(), question: async () => "YES", ...over });
const memory = () => { const kept = {}; return { kept, read: (part) => kept[part] || null, write: (part, value) => { kept[part] = JSON.parse(JSON.stringify(value)); } }; };
// As in the guide: a dry run before the old claims are saved.
const run = async (w, mode, over = {}) => { if (mode === "save-old") await start(w, "dry-run", over); return start(w, mode, over); };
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
  assert.ok(w.calls.every((c) => ["search", "get"].includes(c.kind))); assert.ok(w.sent.every((s) => ["casescleaned", "scan", "known", "switches"].includes(s.what)));
  assert.ok(!JSON.stringify(result).includes("player1"), "no player names");
});
test("script: go-live in order: old claims (that turns everything ON), top-up; a second run adds nothing, an old case then only moves the difference", async (t) => {
  const { w, id, old, fresh } = await goLive(t);
  await assert.rejects(run(w, "top-up"), /--save-old/);
  assert.equal((await run(w, "save-old")).saved, 1); assert.equal(w.writes().length, 0);
  const { read, write } = await w.hub.switches(); assert.deepEqual([read, write], [true, true]); assert.ok((await w.hub.overview()).catchUp);
  assert.equal((await run(w, "save-old")).saved, 0);
  await run(w, "top-up"); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [-527, 12]);
  const again = await run(w, "top-up"); await w.settle();
  assert.deepEqual([again.sent, w.profile(id)["Total Claim"]], [0, -527]);
  await w.save(old, { releasedAmount: "RM28" }); await w.save(fresh, { releasedAmount: "RM20" }); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], -537);
});
test("script: the top-up stops when old claims are not saved; what changed while the switch was OFF is caught up", async (t) => {
  const { w, id, old, fresh } = await goLive(t);
  await w.hub.goLive({ claims: 0, by: "a@x.test" });
  await assert.rejects(run(w, "top-up"), /--save-old/); assert.equal(w.writes().length, 0);
  await run(w, "save-old"); await run(w, "top-up"); await w.settle();
  await w.hub.setSwitch({ name: "write", on: false, by: "a@x.test" }); w.offset += H;
  await w.undo(fresh); await w.save(old, { releasedAmount: "RM19" }); await w.settle(); assert.equal(w.profile(id)["Total Claim"], -527);
  await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" });
  assert.equal((await run(w, "dry-run")).table[0]["Edits/undos"], 2);
  await run(w, "top-up"); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [-508, 11]);
});
test("--save-old refuses without a dry run of the last 60 minutes with the same tables, shows its numbers and needs YES", async (t) => {
  const { w } = await goLive(t); const shown = [], log = (text) => shown.push(text); let asked = 0;
  const nothing = async () => { const { read, write } = await w.hub.switches(); assert.deepEqual([read, write, await w.hubStorage.get("seeded"), w.sent.some((s) => ["seed", "golive"].includes(s.what))], [false, false, undefined, false]); };
  const sentBefore = w.sent.length;
  await assert.rejects(start(w, "save-old"), /no dry run in the last 60 minutes/); assert.equal(w.sent.length, sentBefore, "not even read");
  await start(w, "dry-run"); w.offset += 61 * 60_000;
  await assert.rejects(start(w, "save-old"), /no dry run in the last 60 minutes/);
  await start(w, "dry-run"); w.offset += 59 * 60_000;
  await assert.rejects(start(w, "save-old", { tables: ["tblOther0001"] }), /other tables/);
  for (const answer of ["", "yes", "y", "NO", undefined]) await assert.rejects(start(w, "save-old", { log, question: async () => { asked++; return answer; } }), /Not confirmed/);
  assert.equal(asked, 5); await nothing();
  assert.match(shown.join("\n"), /RM: old claims 1 \(RM18\), to add 2 \(RM27\).*not decided 3/); assert.match(shown.join("\n"), /the same numbers/);
  assert.ok(!shown.join("\n").includes("player1") && !JSON.stringify(w.dryRuns.kept).includes("player1"), "no player names");
  w.openCase(sw(5), { createdAt: START + H }); shown.length = 0;
  await start(w, "save-old", { log, question: async () => { await nothing(); return " YES "; } });
  assert.match(shown.join("\n"), /CHANGED since the dry run/); assert.match(shown.join("\n"), /to add 3 \(RM32\)/);
  assert.equal((await w.hub.switches()).write, true);
});
test("--save-old that stops at any request turns nothing ON; run again it ends the same, and the top-up counts nothing twice", async (t) => {
  const whole = await goLive(t); let requests = 0;
  for (let i = 0; i < 30; i++) whole.w.openCase({ Username: `many${i}`, ...sw(3) }, { createdAt: START - H });
  await start(whole.w, "dry-run"); await start(whole.w, "save-old", { fetcher: (...args) => { requests++; return fetch(...args); } });
  await run(whole.w, "top-up"); await whole.w.settle();
  const right = whole.w.profile(whole.id)["Total Claim"], claims = (await whole.w.hub.overview()).seeded.claims;
  assert.ok(requests > 8); assert.equal(claims, 31);
  for (let stopAt = 1; stopAt <= requests; stopAt++) {
    const { w, id } = await goLive(t); let n = 0;
    for (let i = 0; i < 30; i++) w.openCase({ Username: `many${i}`, ...sw(3) }, { createdAt: START - H });
    await start(w, "dry-run");
    await assert.rejects(start(w, "save-old", { fetcher: async (...args) => { if (++n >= stopAt) throw new TypeError("cable out"); return fetch(...args); } }), /no answer/, `request ${stopAt}`);
    const { read, write } = await w.hub.switches(); assert.deepEqual([read, write, w.writes().length], [false, false, 0], `request ${stopAt}`);
    await start(w, "save-old"); await run(w, "top-up"); await w.settle();
    assert.deepEqual([w.profile(id)["Total Claim"], (await w.hub.overview()).seeded.claims], [right, claims], `request ${stopAt}`);
  }
});
test("--save-old: an old claim edited after it stopped halfway moves only the difference; a lost last answer is not taken for a stop", async (t) => {
  const { w, id, old } = await goLive(t); await start(w, "dry-run");
  await assert.rejects(start(w, "save-old", { fetcher: (url, options) => (String(url).endsWith("/golive") ? Promise.reject(new TypeError("cable out")) : fetch(url, options)) }), /Nothing was turned ON/);
  await w.save(old, { releasedAmount: "RM20" }); await w.settle(); assert.equal(w.writes().length, 0);
  await start(w, "save-old", { fetcher: async (url, options) => { const answer = await fetch(url, options); if (String(url).endsWith("/golive")) throw new TypeError("answer lost"); return answer; } });
  assert.equal((await w.hub.switches()).write, true);
  await run(w, "top-up"); await w.settle(); assert.equal(w.profile(id)["Total Claim"], -529);
});
test("claims changed by hand in Lark: not seen by themselves; --top-up follows an added, edited and unticked claim, never a deleted row", async (t) => {
  const { w, id } = await goLive(t); await run(w, "save-old"); await run(w, "top-up"); await w.settle();
  const cases = []; for (const amount of [10, 20, 40]) { const c = w.openCase(); await w.save(c, { releasedAmount: `RM${amount}` }); cases.push(c); } await w.settle();
  const total = () => w.profile(id)["Total Claim"], before = total(); w.offset += H;
  const byHand = (c, fields) => { const row = w.tables[T.ca].get(c); Object.assign(row.fields, fields); row.last_modified_time = Date.now(); };
  w.openCase(sw(5)); byHand(cases[0], { "Released amount": 15 }); byHand(cases[1], { "Claim Secret": false }); w.tables[T.ca].delete(cases[2]);
  w.offset += H; await w.settle(); await w.pass(24 * H); assert.equal(total(), before, "nothing happens by itself");
  await run(w, "top-up"); await w.settle(); assert.equal(total(), before - 5 - 5 + 20);
  await run(w, "top-up"); await w.settle(); assert.equal(total(), before - 5 - 5 + 20);
});
test("--top-up never adds a claim again that the app has already forgotten: it is listed", async (t) => {
  const { w, id } = await goLive(t); await run(w, "save-old"); await run(w, "top-up"); await w.settle(); const total = w.profile(id)["Total Claim"];
  w.offset += 130 * 24 * H; await w.ledgerFor("RM|player1").run();
  await assert.rejects(run(w, "top-up"), /--save-old/); await run(w, "save-old"); const result = await run(w, "top-up"); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], total); assert.ok(result.problems.filter((item) => item.why === "forgotten").length >= 2);
});
test("P&L check: 0 when both agree, and it names who would get another Left Secret Wallet; after the new formula it is 0", async (t) => {
  const { w, id } = await goLive(t); assert.equal((await run(w, "dry-run")).pnl, undefined, "not before go-live");
  for (const c of w.tables[T.ca].values()) c.fields["Claim Secret"] = false; // only the numbers of P&L matter here
  await w.hub.goLive({ claims: 0, by: "x" }); w.profile(id)["Total Claim"] = 0;
  assert.deepEqual((await run(w, "dry-run")).pnl, { rows: 1, differs: [] });
  w.openCase({ ...sw(7), Username: "nobody" }); const none = w.inPnl({ Username: "nobody" }); w.openCase({ ...sw(9), Brand: "AS" }); const as = w.inPnl({ Brand: "AS" });
  w.inPnl({ Username: "two" }); for (const n of [3, 4]) w.player({ fields: { Username: "two", "Total Claim": -n } }); w.profile(id)["Total Claim"] = -2; w.inPnl({ Username: "new1", "Secret Wallet": 50 });
  const { rows, differs } = (await run(w, "dry-run")).pnl;
  assert.equal(rows, 5); assert.deepEqual(differs.map((item) => [item.why, item.now, item.profile]), [["total", 0, -200], ["none", -700, 0], ["brand", -900, 0], ["several", 0, -700]]);
  assert.deepEqual([differs[1].recordId, differs[2].recordId], [none, as]); assert.ok(!JSON.stringify(differs).includes("nobody"), "no player names");
  w.newFormula = true; const after = (await run(w, "dry-run")).pnl.differs; assert.deepEqual(after, []);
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
  assert.deepEqual([w.profiles().length, added["Total Claim"], added["Total Bonuses Claimed"], added.Name], [2, -15, 2, "Ms. Lee"]);
});

test("script: old case rows that were deleted lower nothing and stop nothing; an undo nobody can see any more is shown", async (t) => {
  const { w, id, old, undone, unclear } = await goLive(t);
  const keep = w.openCase({ Inquiry: ["Game Tips"] }, { createdAt: START - H });
  w.tables[T.ca].delete(undone); w.tables[T.ca].delete(keep); w.tables[T.ca].delete(unclear);
  assert.deepEqual((await run(w, "dry-run")).problems.find((p) => p.caseId === undone), { brand: "(no brand)", caseId: undone, why: "removed" });
  await run(w, "save-old"); await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" }); await run(w, "top-up"); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], -527);
  w.tables[T.ca].delete(old); await run(w, "top-up"); await w.settle(); assert.equal(w.profile(id)["Total Claim"], -527);
  await w.save(w.openCase()); await w.settle(); assert.equal(w.profile(id)["Total Claim"], -545);
});
test("script: a backup copy with other record IDs counts nothing twice, also when a case was edited after it; a copy with its own times is left out", async (t) => {
  const { w, id, fresh } = await goLive(t); const said = [];
  for (const row of [...w.tables[T.ca].values()]) w.row("tblBackup001", row.fields, { createdAt: row.created_time, modifiedAt: row.last_modified_time });
  w.tables[T.ca].get(fresh).fields["Released amount"] = 25;
  for (let i = 0; i < 100; i++) w.row("tblBackup002", { Username: "player1", Brand: "RM", ...sw(18) }, { createdAt: START + 9 * H });
  const tables = [T.ca, "tblBackup001", "tblBackup002"], log = (line) => said.push(line);
  const dry = await run(w, "dry-run", { tables, log });
  assert.deepEqual([dry.toAdd, dry.twice, dry.leftOut], [2, 6, ["tblBackup002"]]); assert.ok(said.some((line) => /LEFT OUT/.test(line)));
  await run(w, "save-old", { tables }); await w.hub.setSwitch({ name: "write", on: true, by: "a@x.test" }); await run(w, "top-up", { tables }); await w.settle();
  assert.equal(w.profile(id)["Total Claim"], -532);
});

// ---- the widget ----
test("widget: no wallet view, and nothing in it asks for one", () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  assert.doesNotMatch(read("app.js"), /renderWallet|refreshWallet|Total Claim|Balance SW|Current SW|player-profile-admin/);
  assert.doesNotMatch(read("style.css"), /wallet/i);
  assert.throws(() => read("functions/player-profile.js"), /ENOENT/);
});
