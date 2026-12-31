// A new Player Profile row begins with the player's old claims (profile-server/src/start-total.js). The real site and the real
// Workers' code on a fake Lark; made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { T, world } from "./profile-world.mjs";
import { handler as claimLog } from "../functions/claim-log.js";
import { sendOutbox } from "../functions/_lib/profile-server.js";
import { playerOf } from "../functions/_lib/player-profile.js";
import { malaysiaMidnight } from "../functions/_lib/lark.js";
import { handleRequest } from "../claim-server/src/routes.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const PLAYER = playerOf("player1", "RM");
const start = async (t, over = {}) => { const w = await world(t, over); w.newFormula = true; if (!over.notInPnl) w.inPnl(); return w; };
const ledger = (w) => w.ledgerFor(PLAYER.key);
const problems = async (w) => (await w.hub.overview()).problems;
const codes = async (w) => (await problems(w)).map((item) => item.code);
const row = (w) => { assert.equal(w.profiles().length, 1, "one row"); return w.profiles()[0]; };
const total = (w) => row(w)["Total Claim"];
const seed = (w, claims) => ledger(w).seed({ player: PLAYER, claims });
// A case of the player in Customer Approaching with a line in the claim log, made two hours ago.
const logged = (w, amount, over = {}, line = {}) => { const id = w.openCase({ Inquiry: ["TOP LTV"], "Released amount": amount, "Claim Secret": true, ...over }, { createdAt: Date.now() - 2 * HOUR }); w.claimLine(id, amount, line); return id; };
const claim = async (w, over = {}, id = w.openCase()) => { assert.equal((await w.save(id, over)).ok, true); await w.settle(); return id; };

// ---- 1. the total, the counters and the date ----
test("old claims RM100 and a new one of RM18: -118, for a player in P&L and for one who is not", async (t) => {
  for (const notInPnl of [false, true]) {
    const w = await start(t, { notInPnl }); w.oldClaim(60); w.oldClaim(40, { inquiry: "Grace Period" }); await claim(w);
    const f = row(w);
    assert.deepEqual([f["Total Claim"], f["Balance SW"], f["Total Bonuses Claimed"], f["TOP P&L"], f["Grace Period"], f["TOP LTV"]], [-118, notInPnl ? -118 : 1882, 3, 1, 2, 0]);
    assert.equal(f["Last Claim Date"], malaysiaMidnight(Date.now())); assert.deepEqual(await problems(w), []);
  }
});
test("no old claims: as before; old claims of another brand or another player are not taken", async (t) => {
  const w = await start(t); w.oldClaim(50, { brand: "VS" }); w.oldClaim(70, { username: "player11" }); await claim(w);
  assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w)["Balance SW"]], [-18, 1, 1982]);
});
test("old claims, the claim log and capital letters in the old username: each claim once", async (t) => {
  const w = await start(t); w.oldClaim(20, { username: "Player1" }); logged(w, 30);
  const both = w.oldClaim(40, { thread: "TH-X" }); w.claimLine(both, 40, { thread: "TH-X", inquiry: "TOP P&L" }); // the same record ID in both
  w.oldClaim(15, { thread: "TH-Y" }); w.oldClaim(15, { thread: "TH-Y" }); // the same row in two monthly tables
  w.oldClaim(7, { thread: "" }); w.oldClaim(7, { thread: "" }); // nothing says these two are the same
  await claim(w); assert.equal(total(w), -(20 + 30 + 40 + 15 + 7 + 7 + 18));
});
test("a claim that only the claim log has, on a case with other capital letters or a space in the username; not a longer name", async (t) => {
  for (const [name, all] of [["Player1", 148], ["player1 ", 148], ["player10", 118]]) { const w = await start(t); w.oldClaim(100); logged(w, 30, { Username: name }); await claim(w); assert.equal(total(w), -all, name); }
});
test("a very short username that is part of more than 5,000 others: the exact name is searched, and the row is made", async (t) => {
  const w = await start(t); for (let i = 0; i < 5_001; i++) w.openCase({ Username: `other-player1-${i}` }); w.oldClaim(100); logged(w, 30); await claim(w); assert.equal(total(w), -148);
});
test("undone in the claim log, or partly undone: only what stayed open", async (t) => {
  const w = await start(t), at = Date.now() - HOUR; w.oldClaim(100);
  const gone = logged(w, 30, {}, { at }); w.claimLine(gone, -30, { program: "undo:ltvTest", at: at + MIN });
  const again = logged(w, 28, {}, { at }); w.claimLine(again, -28, { program: "undo:ltvTest", at: at + MIN }); w.claimLine(again, 38, { at: at + 2 * MIN });
  await claim(w); assert.equal(total(w), -(100 + 38 + 18));
});
test("a row that a name edit adds has the old claims too, with the day of the newest one; a date nobody knows stays empty", async (t) => {
  const w = await start(t), at = Date.parse("2026-11-20T15:00:00+08:00"); w.oldClaim(60, { at }); w.oldClaim(40, { at: 0 });
  assert.deepEqual(await ledger(w).name({ player: PLAYER, name: "Mr. New" }), { name: "Mr. New" });
  assert.deepEqual([row(w).Name, total(w), row(w)["Total Bonuses Claimed"], row(w)["Last Claim Date"]], ["Mr. New", -100, 2, malaysiaMidnight(at)]);
  const none = await start(t); none.oldClaim(40, { at: 0 }); await ledger(none).name({ player: PLAYER, name: "Mr. New" }); assert.deepEqual([total(none), "Last Claim Date" in row(none)], [-40, false]);
});

// ---- 2. never twice ----
test("the new claim is in the claim database already, is saved again, and is reported again later: once", async (t) => {
  const w = await start(t); w.oldClaim(100); const c = w.openCase(); w.claimLine(c, 18, { inquiry: "Grace Period" }); // an hour old: the save came late
  await claim(w, {}, c); assert.equal(total(w), -118);
  const report = w.sent.find(({ what }) => what === "claim").body;
  await claim(w, {}, c); await w.api("claim", report); await w.api("claim", { ...report, at: report.at + 5, until: report.until + 5 }); await w.pass(HOUR);
  assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-118, 2]);
});
test("an undo right after the row was made: back to -100, the counters too; claimed again: -118", async (t) => {
  const w = await start(t); w.oldClaim(100); const c = await claim(w);
  await w.undo(c); await w.settle(); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w)["Grace Period"], row(w)["TOP P&L"]], [-100, 1, 0, 1]);
  await claim(w, {}, c); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-118, 2]);
});
test("an old claim that is in the total: its own late report changes nothing, an edit and an undo move the difference", async (t) => {
  const w = await start(t); w.oldClaim(100); const x = logged(w, 30); await claim(w); assert.deepEqual([total(w), row(w)["TOP LTV"]], [-148, 1]);
  const at = Date.now() - 2 * HOUR; await w.api("claim", { player: PLAYER, was: PLAYER, caseId: x, before: null, after: { cents: 3000, counter: "TOP LTV" }, at, from: at, until: at });
  assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-148, 3]);
  await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM50" }, x); assert.equal(total(w), -168);
  await claim(w, { inquiry: ["Birthday"], releasedAmount: "RM50" }, x); assert.deepEqual([total(w), row(w)["TOP LTV"], row(w).Birthday], [-168, 0, 1]);
  await w.undo(x); await w.settle(); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w).Birthday], [-118, 2, 0]); assert.deepEqual(await problems(w), []);
});
test("a report that waited while the profile server was down: the old claim is counted once, before or after the row was made", async (t) => {
  // Its line in the claim log is old enough to be counted, and the ledger does not know the claim yet.
  const w = await start(t); w.oldClaim(100); const x = w.openCase(); w.serverDown = true; await w.save(x, { inquiry: ["TOP LTV"], releasedAmount: "RM30" }); await w.settle(); w.claimLine(x, 30, { at: Date.now() });
  await w.pass(20 * MIN); w.serverDown = false; const { forgetSwitches } = await import("../functions/_lib/profile-server.js"); forgetSwitches();
  await w.api("claim", { player: PLAYER, was: PLAYER, caseId: w.openCase(), before: null, after: { cents: 1800, counter: "Grace Period" }, at: Date.now(), from: Date.now(), until: Date.now() });
  assert.equal(total(w), -148); await sendOutbox(w.env, { force: true }); await w.settle(); await w.pass(HOUR);
  assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w)["TOP LTV"]], [-148, 3, 1]);
});
test("a claim of the last minutes that has not reported itself is left out, and counts with its own report", async (t) => {
  const w = await start(t); w.oldClaim(100); const x = w.openCase(); w.claimLine(x, 30, { at: Date.now() - MIN }); await claim(w); assert.equal(total(w), -118);
  await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM30" }, x); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-148, 3]);
});
// The claim log has the change already, the report comes after another claim made the row.
const change = async (t, amount) => {
  const w = await start(t); w.oldClaim(100); const x = logged(w, 30), at = Date.now() - 2 * MIN; w.claimLine(x, -30, { program: "undo:ltvTest", at }); if (amount) w.claimLine(x, amount, { at });
  await claim(w); assert.equal(total(w), -118); assert.equal((await ledger(w).known({ caseIds: [x] }))[x].state, "new"); w.ledgerFor(PLAYER.key, { restart: true });
  const after = amount ? { cents: amount * 100, counter: "TOP LTV" } : null, report = { player: PLAYER, was: PLAYER, caseId: x, before: { cents: 3000, counter: "TOP LTV" }, after, at, from: at, until: at };
  await w.api("claim", report); await w.api("claim", report); await w.pass(HOUR); return { w, x };
};
test("an old claim was edited a moment before the row was made, its report comes later: the new amount, once, not listed", async (t) => {
  const { w } = await change(t, 50); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w)["TOP LTV"], await codes(w)], [-168, 3, 1, []]);
});
test("an old claim was undone a moment before the row was made, its report comes later: not listed, and a later claim on it counts", async (t) => {
  const { w, x } = await change(t, 0); assert.deepEqual([total(w), await codes(w)], [-118, []]);
  await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM5" }, x); await w.pass(HOUR); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], await codes(w)], [-123, 3, []]);
});
test("two claims at the same moment: one row, the old claims once, both new ones", async (t) => {
  const w = await start(t); w.oldClaim(100); const cases = [w.openCase(), w.openCase(), w.openCase()];
  await Promise.all(cases.map((c, i) => w.save(c, { releasedAmount: `RM${10 * (i + 1)}` }))); await w.settle(); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-160, 4]);
});
test("a claim that changed while the row was being written keeps its turn", async (t) => {
  const w = await start(t); w.oldClaim(100); const x = logged(w, 30); let once = true;
  w.onLark = async (call) => { if (once && call.table === T.ZYRA && call.kind === "create") { once = false; const at = Date.now(); await ledger(w).event({ player: PLAYER, caseId: x, before: { cents: 3000, counter: "TOP LTV" }, after: { cents: 5000, counter: "TOP LTV" }, at, from: at, until: at }); } };
  await claim(w); await w.pass(MIN); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-168, 3]); assert.deepEqual(await problems(w), []);
});
test("the answer of the new row was lost, also over a restart, with 150 old claims: one row, all of them known afterwards", async (t) => {
  for (const arrived of [true, false]) {
    const w = await start(t), old = []; for (let i = 0; i < 150; i++) old.push(w.oldClaim(1, { inquiry: "TOP P&L" })); let lost = 0;
    w.onLark = (call, run) => { if (call.table === T.ZYRA && call.kind === "create" && !lost++) { if (arrived) run(); throw new Error("timed out"); } };
    await claim(w); w.ledgerFor(PLAYER.key, { restart: true }); await w.pass(HOUR); assert.deepEqual([total(w), row(w)["TOP P&L"], row(w)["Total Bonuses Claimed"]], [-168, 150, 151]);
    w.ledgerFor(PLAYER.key, { restart: true }); const known = await ledger(w).known({ caseIds: old }); assert.ok(Object.keys(known).length === 150 && Object.values(known).every((one) => one.state === "base" && one.cents === 100 && !one.pending));
  }
});

// ---- 3. the Google script ----
const scriptRow = (w, amount, count = 1) => w.row(T.ZYRA, { Username: "player1", Brand: "RM", "Total Claim": -amount, "Balance SW": 2000 - amount, "Total Bonuses Claimed": count });
test("the script's row was there before the claim: only the claim is added", async (t) => {
  const w = await start(t); w.oldClaim(100); scriptRow(w, 100); w.offset += MIN; await claim(w); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-118, 2]);
});
test("the script's row comes between the claim and the app's write: the claim counts once, whether its total has the claim or not", async (t) => {
  for (const has of [false, true]) for (const later of [0, 50]) {
    const w = await start(t); w.oldClaim(100); let saved = false, added = false;
    w.onLark = (call) => { if (call.table === T.ca && call.kind === "update") saved = true; else if (saved && !added && call.table === T.ZYRA) { added = true; w.offset += later; scriptRow(w, has ? 118 : 100, has ? 2 : 1); } };
    await claim(w); await w.pass(HOUR); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], w.writes().filter((call) => call.kind === "create").length], [-118, 2, 0], `${has} ${later}`); assert.deepEqual(await problems(w), []);
  }
});
test("the script's row comes while the app reads the claim database: the app looks again and adds none", async (t) => {
  const w = await start(t); w.oldClaim(100); let added = false;
  w.onLark = (call) => { if (!added && call.table === T.pnl) { added = true; w.offset += 50; scriptRow(w, 100); } };
  await claim(w); await w.pass(HOUR); assert.deepEqual([total(w), w.writes().filter((call) => call.kind === "create").length], [-118, 0]);
});
test("the script's total fits neither way: the times decide, as before", async (t) => {
  const w = await start(t); w.oldClaim(100); let down = true;
  w.onLark = (call) => { if (down && call.table === T.ZYRA && call.kind === "create") throw Object.assign(new Error("no connection")); };
  await claim(w); down = false; w.offset += 1_000; scriptRow(w, 150); await w.pass(HOUR); assert.equal(total(w), -150);
});
test("the script adds its row right after the app's: listed within a minute or two, and no claim is written until it is solved", async (t) => {
  const w = await start(t); w.oldClaim(100); await claim(w); const second = scriptRow(w, 118); await w.pass(2 * MIN);
  assert.deepEqual(await codes(w), ["duplicate"]); await claim(w); assert.deepEqual(w.profiles().map((f) => f["Total Claim"]), [-118, -118]);
  w.tables[T.ZYRA].delete(second); for (const { claimId } of await problems(w)) if (claimId) await ledger(w).retry({ caseId: claimId }); await w.settle(); assert.equal(total(w), -136);
});

// ---- 4. the claim database is empty, or does not answer ----
test("the claim database is silent: the claim is saved at once, no row, tried again, and then the row is right", async (t) => {
  const w = await start(t); w.oldClaim(100); w.claimDown = true; const c = await claim(w);
  assert.equal(w.tables[T.ca].get(c).fields["Released amount"], 18); await claim(w, { releasedAmount: "RM5" }); assert.equal(w.profiles().length, 0);
  await w.pass(3 * HOUR); assert.equal(w.profiles().length, 0); assert.deepEqual(await codes(w), ["failed", "failed"]); assert.equal((await w.hub.overview()).unwritten, 2);
  w.claimDown = false; await w.pass(HOUR + MIN); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-123, 3]); assert.deepEqual(await problems(w), []);
});
test("no answer at all: given up after 10 seconds, not for ever", async (t) => {
  const { claimSource } = await import("../profile-server/src/start-total.js"); t.mock.timers.enable({ apis: ["setTimeout"] });
  const asked = claimSource({ CLAIM_LOG: { idFromName: (n) => n, get: () => ({ ask: () => new Promise(() => {}) }) } })(PLAYER, []), refused = assert.rejects(asked, /no answer in time/); t.mock.timers.tick(10_000); await refused;
});
test("a claim database that was never filled, or a claim Worker of the old version, is no \"no old claims\"", async (t) => {
  for (const change of [(w) => w.claimBook.setState({ copied: false }), (w) => { w.claimBook.playerclaims = undefined; }]) { const w = await start(t); w.oldClaim(100); await change(w); await claim(w); await w.pass(20 * MIN); assert.equal(w.profiles().length, 0); assert.deepEqual(await codes(w), ["failed"]); }
});

test("the claims of a player are not offered on the internet, also with the right key", async () => {
  const env = { CLAIM_LOG_SECRET: "x".repeat(40), CLAIM_LOG: { idFromName: () => "", get: () => ({ ask: async () => ({ ok: true }) }) } };
  const ask = async (what) => (await handleRequest(new Request(`https://claims.test/${what}`, { method: "POST", headers: { Authorization: `Bearer ${env.CLAIM_LOG_SECRET}` }, body: "{}" }), env)).status;
  assert.deepEqual([await ask("status"), await ask("playerclaims")], [200, 404]);
});

// ---- 5. the dates of the last claims ----
test("the dates that waited for the row are written into it", async (t) => {
  const w = await start(t, { dates: true, read: true }), at = Date.now() - 3 * DAY, x = w.oldClaim(100, { at });
  await ledger(w).dateLook({ player: PLAYER, what: "fill", cases: [{ caseId: x, log: { "TOP P&L": at } }] });
  const c = w.openCase(), now = Date.now(), answer = await claimLog(w.event({ agentName: "Amy", username: "player1", brand: "RM", caRecordId: c, accountKey: "lc1", chatId: "CHAT1", threadId: "TH1", eventTime: now, claim: { program: "gracePeriod", inquiry: "Grace Period", amount: "18" } })); assert.equal(answer.statusCode, 200);
  await claim(w, {}, c); await w.pass(5 * MIN); assert.deepEqual([total(w), row(w)["Last TOP P&L"], row(w)["Last Grace Period"], row(w)["TOP P&L"]], [-118, at, now, 1]);
});

// ---- 6. which claims count ----
test("without an amount and the 12hour Booster: not in the total and not in the counters", async (t) => {
  const w = await start(t); w.oldClaim(100); w.oldClaim(null, { inquiry: "Birthday" }); w.oldClaim(12, { inquiry: "12hour VIP Deposit Booster" }); logged(w, 8, { Inquiry: ["12hour VIP Deposit Booster"] }, { inquiry: "12hour VIP Deposit Booster" });
  await claim(w); assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"], row(w).Birthday], [-118, 2, 0]);
});
test("open in the claim log, but the row has no tick or another bonus: counts by the claim log, and the daily check finds nothing", async (t) => {
  const w = await start(t, { daily: true, read: true, inquiries: true }); w.oldClaim(100); logged(w, 30, { "Claim Secret": false }); logged(w, 20, { Inquiry: ["Birthday"] }); const c = await claim(w); w.claimLine(c, 18, { inquiry: "Grace Period", at: Date.now() });
  assert.equal(total(w), -168); await w.pass(DAY); assert.ok((await w.hub.overview()).daily.last); assert.ok(!(await codes(w)).includes("low"));
});
test("what the app itself knows of an old claim goes before the claim log: an edit, an undo", async (t) => {
  const w = await start(t); w.oldClaim(100); const a = logged(w, 30), b = logged(w, 20); await seed(w, [{ caseId: a, cents: 3000, counter: "TOP LTV", at: 1 }, { caseId: b, cents: 2000, counter: "TOP LTV", at: 1 }]);
  await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM35" }, a); await w.undo(b); await w.settle(); assert.equal(w.profiles().length, 0, "an old claim alone adds no row");
  await claim(w); assert.deepEqual([total(w), row(w)["TOP LTV"]], [-153, 1]);
});
test("an old claim nobody saved here, edited or undone before the player has a row: right, and not on the problem list", async (t) => {
  const w = await start(t); w.oldClaim(100); const x = logged(w, 30); await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM50" }, x); assert.equal(total(w), -150); assert.deepEqual(await problems(w), []);
  const u = await start(t); u.oldClaim(100); await u.undo(logged(u, 30)); await u.settle(); assert.equal(u.profiles().length, 0); await claim(u); assert.equal(total(u), -118); assert.deepEqual(await problems(u), []);
});
test("an old claim nobody saved here is edited while another claim makes the row: both are in the total, nothing is listed", async (t) => {
  const w = await start(t); w.oldClaim(100); const x = logged(w, 30); w.claimDown = true; await claim(w); await claim(w, { inquiry: ["TOP LTV"], releasedAmount: "RM50" }, x); w.claimDown = false; await w.pass(HOUR);
  assert.deepEqual([total(w), row(w)["Total Bonuses Claimed"]], [-168, 3]); assert.deepEqual(await problems(w), []);
});
test("a deleted row of Customer Approaching: the claim still counts when the app knows whose it was", async (t) => {
  const w = await start(t, { dates: true }), x = logged(w, 30), at = Date.now() - HOUR; await ledger(w).dateLook({ player: PLAYER, what: "fill", cases: [{ caseId: x, log: { "TOP LTV": at } }] }); w.tables[T.ca].delete(x); await claim(w); assert.equal(total(w), -48);
});
test("a row that was replaced by another one, with the owner's OK, counts once", async (t) => {
  const w = await start(t), x = logged(w, 30); const was = "recReplaced01"; w.replaced = `${was}=${x}`; w.claimBook.sql.exec("UPDATE lines SET case_id = ?", was); await claim(w); assert.equal(total(w), -48);
});
test("a player without a row keeps every old claim and undo, also after 120 days", async (t) => {
  const w = await start(t); await seed(w, [{ caseId: "recGone000001", cents: 4000, counter: "TOP LTV", at: 1 }]); const x = w.oldClaim(30); await seed(w, [{ caseId: x, cents: 3000, counter: "", at: 1 }]);
  await ledger(w).event({ player: PLAYER, caseId: x, before: { cents: 3000, counter: "" }, after: null, at: Date.now(), from: Date.now(), until: Date.now() }); await w.settle();
  await w.pass(200 * DAY); await claim(w); assert.equal(total(w), -58);
});

// ---- 7. the P&L column, only to compare ----
const monthly = (w, left) => { [...w.tables[T.pnl].values()][0].fields["Left SW (old monthly formula)"] = left; };
test("P&L's old formula takes off more: the claim database's total is written, and one line on the problem list", async (t) => {
  const w = await start(t); w.oldClaim(100); monthly(w, 2000 - 100 - 18 - 40); await claim(w); assert.equal(total(w), -118);
  const [item, ...more] = await problems(w); assert.equal(more.length, 0); assert.deepEqual([item.code, item.kind, item.brand], ["low", "check", "RM"]); assert.match(item.reason, /-RM118\. P&L takes off: RM158\./); assert.ok(!item.reason.includes("player1"));
  assert.match((await w.hub.daily.resolve(item.id, "retry")).problem, /still lower/); row(w)["Total Claim"] = -158; assert.deepEqual(await w.hub.daily.resolve(item.id, "retry"), {}); assert.deepEqual(await problems(w), []);
});
test("the P&L column says the same, has the new claim already, has less, is empty, 0, not a number or not there: no line", async (t) => {
  for (const left of [1900, 1882, 1990, "", 0, "x", undefined]) { const w = await start(t); w.oldClaim(100); monthly(w, left); await claim(w); assert.equal(total(w), -118); assert.deepEqual(await problems(w), [], String(left)); }
});

// ---- everything together ----
test("100 made-up days: the total is always the sum of the claims that are open, with one row", async (t) => {
  let seedOf = Number(process.env.SEED) || 7; const random = (n) => { seedOf = (seedOf * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seedOf / 2_147_483_648) * n); };
  for (let round = 0; round < 100; round++) {
    const w = await start(t, { notInPnl: random(3) === 0 }), open = new Map(); let lost = random(2);
    for (let i = random(4); i > 0; i--) { const amount = 1 + random(50); open.set(w.oldClaim(amount), amount); }
    for (let i = random(4); i > 0; i--) { const amount = 1 + random(50), id = logged(w, amount); open.set(id, amount); if (random(2)) await seed(w, [{ caseId: id, cents: amount * 100, counter: "TOP LTV", at: 1 }]); }
    const cases = [...open.keys()].filter((id) => w.tables[T.ca]?.has(id)); w.claimDown = random(4) === 0;
    w.onLark = (call, run) => { if (lost && call.table === T.ZYRA && call.kind === "create") { lost -= 1; if (random(2)) run(); throw new Error("timed out"); } };
    for (let step = 0; step < 5; step++) {
      w.offset += 1_000;
      const old = random(3) === 0 && cases.length, id = old ? cases[random(cases.length)] : w.openCase(), amount = 1 + random(50); if (!old) cases.push(id);
      const was = open.get(id), undone = was && random(2);
      // The claim log has the click at once. Sometimes another claim is saved before this one is.
      if (was) w.claimLine(id, -was, { program: "undo:ltvTest", at: Date.now() - 1 }); if (!undone) w.claimLine(id, amount, { at: Date.now() });
      if (random(3) === 0) { const between = w.openCase(); cases.push(between); open.set(between, 3); await w.save(between, { inquiry: ["TOP LTV"], releasedAmount: "RM3" }); w.claimLine(between, 3, { at: Date.now() }); await w.settle(); w.offset += 1_000; }
      if (undone) { await w.undo(id); open.delete(id); } else { await w.save(id, { inquiry: ["TOP LTV"], releasedAmount: `RM${amount}` }); open.set(id, amount); }
      if (random(2)) await w.settle(); if (random(3) === 0) await w.pass(random(30) * MIN); if (step === 3) w.claimDown = false;
    }
    w.offset += 1_000; await claim(w, { releasedAmount: "RM1" }); await w.pass(3 * HOUR); const sum = 1 + [...open.values()].reduce((all, amount) => all + amount, 0);
    assert.equal(total(w), -sum, `round ${round}: ${JSON.stringify(await problems(w))}`);
  }
});
