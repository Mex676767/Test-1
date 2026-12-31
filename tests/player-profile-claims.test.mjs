import test from "node:test";
import assert from "node:assert/strict";
import { AT, T, world } from "./profile-world.mjs";
import { malaysiaMidnight } from "../functions/_lib/lark.js";
import { KEEP_MS } from "../profile-server/src/ledger.js";
import { forgetSwitches } from "../functions/_lib/profile-server.js";

const MIN = 60_000, HOUR = 60 * MIN;

const sums = (f) => ({ total: f["Total Claim"], balance: f["Balance SW"], count: f["Total Bonuses Claimed"], grace: f["Grace Period"], ltv: f["TOP LTV"] });
const START = { total: -500, balance: 1500, count: 10, grace: 4, ltv: 1 };
const claimed = async (t, options) => { const w = await world(t, options); w.inPnl(); const id = w.player(); const c = w.openCase(); assert.equal((await w.save(c)).ok, true); await w.settle(); return { w, id, c }; };

test("a new claim of RM18: -500 becomes -518, balance, counters and date follow", async (t) => {
  const { w, id } = await claimed(t);
  assert.deepEqual(sums(w.profile(id)), { total: -518, balance: 1482, count: 11, grace: 5, ltv: 1 });
  assert.equal(w.profile(id)["Last Claim Date"], malaysiaMidnight(AT));
});
test("edit up, edit down, another bonus, undo", async (t) => {
  const { w, id, c } = await claimed(t);
  const after = async (change) => { await change; await w.settle(); return sums(w.profile(id)); };
  assert.deepEqual(await after(w.save(c, { releasedAmount: "RM28" })), { total: -528, balance: 1472, count: 11, grace: 5, ltv: 1 });
  assert.deepEqual(await after(w.save(c, { releasedAmount: "RM18" })), { total: -518, balance: 1482, count: 11, grace: 5, ltv: 1 });
  assert.deepEqual(await after(w.save(c, { inquiry: ["TOP LTV"] })), { total: -518, balance: 1482, count: 11, grace: 4, ltv: 2 });
  assert.deepEqual(await after(w.undo(c)), START);
  assert.deepEqual(await after(w.save(c)), { total: -518, balance: 1482, count: 11, grace: 5, ltv: 1 }, "claimed again after the undo");
});
test("the same claim, a refresh and the same undo sent twice count once; unticking Claim Secret is an undo", async (t) => {
  const { w, id, c } = await claimed(t);
  await Promise.all([w.save(c), w.save(c)]); await w.settle();
  assert.equal(sums(w.profile(id)).total, -518);
  await Promise.all([w.undo(c), w.undo(c)]); await w.undo(c); await w.settle();
  assert.deepEqual(sums(w.profile(id)), START);
  await w.save(c); await w.save(c, { claimSecret: false }); await w.settle();
  assert.deepEqual(sums(w.profile(id)), START);
});
test("a late repeat of an older save never comes back after the undo", async (t) => {
  const { w, id, c } = await claimed(t);
  const old = w.sent.find((s) => s.what === "claim").body;
  await w.undo(c); await w.settle();
  await w.ledgerFor("RM|player1").event({ ...old, player: { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" } }); await w.settle();
  assert.deepEqual(sums(w.profile(id)), START);
});
test("two claims for one player at the same moment both count", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player();
  const cases = [w.openCase(), w.openCase(), w.openCase()];
  await Promise.all(cases.map((c, i) => w.save(c, { releasedAmount: `RM${10 * (i + 1)}.10` }))); await w.settle();
  assert.deepEqual(sums(w.profile(id)), { total: -560.3, balance: 1439.7, count: 13, grace: 7, ltv: 1 });
});

test("Lark timed out after it saved: read again, not counted twice", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const c = w.openCase();
  let lost = 0;
  w.onLark = (call, run) => { if (call.table === T.ZYRA && call.kind === "update" && !lost++) { run(); throw new Error("timed out"); } };
  assert.equal((await w.save(c)).ok, true); await w.settle();
  await w.pass(60_000);
  assert.equal(sums(w.profile(id)).total, -518);
  assert.equal(w.writes().length, 1, "the row was read, not written again");
  assert.deepEqual((await w.hub.overview()).problems, []);
});
test("Lark timed out and had NOT saved: written once by the retry, also after the Worker restarted", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const c = w.openCase();
  let lost = 0;
  w.onLark = (call) => { if (call.table === T.ZYRA && call.kind === "update" && !lost++) throw new Error("timed out"); };
  await w.save(c); await w.settle();
  w.ledgerFor("RM|player1", { restart: true });
  await w.pass(60_000);
  assert.deepEqual(sums(w.profile(id)), { total: -518, balance: 1482, count: 11, grace: 5, ltv: 1 });
});
test("the answer was lost, then Lark was down: when the claim is found in the row, it is off the admin's list too", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); let left = 3, wrote = false;
  w.onLark = (call, run) => { if (call.table !== T.ZYRA || !left || (!wrote && call.kind !== "update")) return null; left -= 1; if (!wrote) { wrote = true; run(); } throw new Error("timed out"); };
  await w.save(w.openCase()); await w.settle(); await w.pass(12 * 3_600_000);
  assert.equal(sums(w.profile(id)).total, -518); const { problems, unwritten } = await w.hub.overview(); assert.deepEqual([problems, unwritten], [[], 0]);
});
test("Lark down for the profile: the claim is saved, waits, is listed after 5 tries, and Retry works", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const c = w.openCase();
  let down = true;
  w.onLark = (call) => { if (down && call.table === T.ZYRA) throw new Error("no connection"); };
  assert.equal((await w.save(c)).ok, true); await w.settle();
  assert.equal(w.tables[T.ca].get(c).fields["Released amount"], 18);
  assert.deepEqual((await w.hub.overview()).problems, []);
  await w.pass(11 * 60_000);
  assert.equal((await w.hub.overview()).problems[0].code, "pending", "more than 10 minutes");
  await w.pass(5 * 60_000);
  const [item] = (await w.hub.overview()).problems;
  assert.deepEqual([item.code, item.brand, item.claimId], ["failed", "RM", c]);
  down = false;
  assert.deepEqual(await w.ledgerFor("RM|player1").retry({ caseId: c }), { problem: "" });
  assert.equal(sums(w.profile(id)).total, -518);
  assert.deepEqual((await w.hub.overview()).problems, []);
});
test("the profile server cannot be reached: the claim is saved and the change is sent later, once", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const c = w.openCase();
  w.serverDown = true;
  assert.equal((await w.save(c)).ok, true); await w.settle();
  assert.equal([...w.kv.map.keys()].filter((k) => k.startsWith("profile-out:") && !/:(inquiry|casedate)$/.test(k)).length, 1); // the date is a report of its own: the Worker says it is off
  w.serverDown = false;
  const { sendOutbox } = await import("../functions/_lib/profile-server.js");
  await sendOutbox(w.env, { force: true }); await sendOutbox(w.env, { force: true }); await w.settle();
  assert.equal(sums(w.profile(id)).total, -518);
  assert.equal([...w.kv.map.keys()].filter((k) => k.startsWith("profile-out:")).length, 0);
});

test("no row, player in P&L: starts from Left SW minus SW read before the claim, with the name, then the claim", async (t) => {
  const w = await world(t); w.inPnl({ Username: "Player1" });
  w.openCase({ "Claim Secret": true, "Released amount": 100, Inquiry: ["TOP LTV"] }, { createdAt: AT - 9 * 86_400_000 });
  const c = w.openCase(); await w.save(c); await w.settle();
  const [f, ...more] = w.profiles();
  assert.equal(more.length, 0);
  assert.deepEqual([f.Username, f.Brand, f.Name, f["Total Claim"], f["Balance SW"], f["Total Bonuses Claimed"], f["Grace Period"], f["TOP LTV"]], ["Player1", "RM", "Mr. Tan", -118, 1882, 1, 1, 0]);
});
test("no row, player not in P&L: starts from 0 (and the first case is a brand of the other table)", async (t) => {
  const w = await world(t); const c = w.openCase({ Brand: "JOM" }); await w.save(c); await w.settle();
  const [f] = w.profiles(T.TC);
  assert.deepEqual([f["Total Claim"], f["Balance SW"], f["Total Bonuses Claimed"], f.Name], [-18, -18, 1, undefined]);
});
test("no row, two agents at the same time: one row, both claims", async (t) => {
  const w = await world(t); w.inPnl();
  const a = w.openCase(), b = w.openCase({ "Agent Name": "Ben" });
  await Promise.all([w.save(a), w.save(b, { agentName: "Ben", releasedAmount: "RM30" })]); await w.settle();
  assert.equal(w.profiles().length, 1);
  assert.deepEqual([w.profiles()[0]["Total Claim"], w.profiles()[0]["Total Bonuses Claimed"]], [-48, 2]);
});
test("a new row fails, then retries: the kept starting total is used, the claim is not counted twice", async (t) => {
  for (const saved of [false, true]) {
    const w = await world(t); w.inPnl(); const c = w.openCase();
    let lost = 0;
    w.onLark = (call, run) => { if (call.table === T.ZYRA && call.kind === "create" && lost++ < 2) { if (saved) run(); throw new Error("timed out"); } };
    await w.save(c); await w.settle();
    const reads = w.calls.filter((call) => call.table === T.pnl).length;
    await w.pass(5 * 60_000);
    assert.equal(w.profiles().length, 1);
    assert.equal(w.profiles()[0]["Total Claim"], -18, saved ? "it had been saved" : "it had not been saved");
    // The kept Total Claim is used; P&L is only read again for the wallet, right before the row is really asked for again.
    assert.equal(w.calls.filter((call) => call.table === T.pnl).length - reads, saved ? 0 : 2);
  }
});
test("the starting total could not be read before the claim: nothing is guessed, it is listed", async (t) => {
  const w = await world(t); w.inPnl(); const c = w.openCase();
  let down = true;
  w.onLark = (call) => { if (down && call.table === T.pnl) throw new Error("no connection"); };
  assert.equal((await w.save(c)).ok, true); down = false; await w.settle();
  assert.equal(w.profiles().length, 0);
  assert.equal((await w.hub.overview()).problems[0].code, "start");
});

test("the same username in two brands: only the right row changes; capital letters: one match works, two do not write", async (t) => {
  const w = await world(t);
  const other = w.player({ fields: { Brand: "VS" } }), mine = w.player({ fields: { Username: "PLAYER1" } });
  await w.save(w.openCase()); await w.settle();
  assert.deepEqual([w.profile(mine)["Total Claim"], w.profile(other)["Total Claim"]], [-518, -500]);
  const two = await world(t);
  two.player({ fields: { Username: "PLAYER1" } }); two.player({ fields: { Username: "Player1" } });
  await two.save(two.openCase()); await two.settle();
  assert.equal(two.writes().length, 0);
  assert.equal((await two.hub.overview()).problems[0].code, "duplicate");
});
test("the booster, a claim without Claim Secret and brand AS change nothing", async (t) => {
  const w = await world(t); const id = w.player(); w.player({ fields: { Brand: "AS" } });
  await w.save(w.openCase(), { inquiry: ["12hour VIP Deposit Booster"] });
  await w.save(w.openCase(), { claimSecret: false });
  await w.save(w.openCase({ Brand: "AS" })); await w.settle();
  assert.deepEqual(sums(w.profile(id)), START);
  assert.equal(w.writes().length, 0);
  assert.deepEqual((await w.hub.overview()).problems, []);
});
test("an inquiry without a counter: only the money; two bonuses: the first with a counter; no amount: only the count", async (t) => {
  const w = await world(t); const id = w.player();
  await w.save(w.openCase(), { inquiry: ["Complain"] }); await w.settle();
  assert.deepEqual(sums(w.profile(id)), { ...START, total: -518, balance: 1482 });
  await w.save(w.openCase(), { inquiry: ["Complain", "TOP LTV", "Grace Period"], releasedAmount: "RM2" }); await w.settle();
  assert.deepEqual(sums(w.profile(id)), { total: -520, balance: 1480, count: 11, grace: 4, ltv: 2 });
  await w.save(w.openCase(), { inquiry: ["Redeem Code"], releasedAmount: "" }); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Redeem Code"], w.profile(id)["Total Bonuses Claimed"]], [-520, 1, 12]);
});
test("Current SW empty: the saved balance moves by the same difference; Current SW wins when it is there", async (t) => {
  const w = await world(t); const id = w.player({ fields: { "Balance SW": 40 } }); const c = w.openCase();
  await w.save(c); await w.settle(); assert.equal(w.profile(id)["Balance SW"], 22);
  await w.undo(c); await w.settle(); assert.equal(w.profile(id)["Balance SW"], 40);
  w.inPnl(); await w.save(c); await w.settle(); assert.equal(w.profile(id)["Balance SW"], 1482);
});
test("Balance SW always comes from Lark's own Current SW and Total Claim, also after both were corrected by hand", async (t) => {
  const w = await world(t, { read: true }); w.inPnl({ "Secret Wallet": 900 }); const id = w.player(); await w.pass(3_700_000);
  Object.assign(w.profile(id), { "Current SW": { type: 2, value: [2500] }, "Total Claim": -600, "Balance SW": 1900 });
  await w.save(w.openCase()); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Balance SW"]], [-618, 1882]);
});
test("a new row's Balance SW uses the wallet of now, not the one read before the claim", async (t) => {
  const w = await world(t); w.inPnl(); let fail = true;
  w.onLark = (call) => { if (call.kind === "create" && fail) { fail = false; [...w.tables[T.pnl].values()][0].fields["Secret Wallet"] = 3000; throw new Error("no connection"); } };
  const early = w.openCase(); await w.save(early, { status: "x" }); await w.settle(); await w.pass(60_000);
  assert.deepEqual([w.profiles()[0]["Total Claim"], w.profiles()[0]["Balance SW"], w.profiles().length], [-18, 2982, 1]);
});
test("an old claim whose case row is deleted: listed once, never the full amount, never tried for ever", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player();
  const c = w.openCase({ Inquiry: ["Grace Period"], "Released amount": 18, "Claim Secret": true }, { createdAt: Date.parse("2026-12-28T10:00:00+08:00") });
  w.onLark = (call) => { if (call.kind === "update" && call.table === T.ca) setImmediate(() => w.tables[T.ca].delete(c)); };
  await w.save(c, { releasedAmount: "RM28" }); await w.settle();
  assert.equal((await w.hub.overview()).problems[0].code, "old"); assert.equal(w.profile(id)["Total Claim"], -500);
});
test("the last claim date only moves forward, and stays after an undo", async (t) => {
  const w = await world(t); const later = malaysiaMidnight(AT + 5 * 86_400_000); const id = w.player({ fields: { "Last Claim Date": later } });
  const c = w.openCase(); await w.save(c); await w.settle(); assert.equal(w.profile(id)["Last Claim Date"], later);
  await w.undo(c); await w.settle(); assert.equal(w.profile(id)["Last Claim Date"], later);
});
test("past a limit nothing is written and it is listed; 'fixed by hand' takes the claim over without a write", async (t) => {
  const { w, id, c } = await claimed(t);
  w.profile(id)["Total Claim"] = -5; const writes = w.writes().length;
  await w.undo(c); await w.settle();
  assert.equal(w.writes().length, writes);
  assert.equal((await w.hub.overview()).problems[0].code, "limit");
  await w.ledgerFor("RM|player1").accept({ caseId: c });
  assert.deepEqual((await w.hub.overview()).problems, []);
  assert.equal(w.writes().length, writes);
});
test("a stuck claim holds the player's next one back only until it is solved", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const a = w.openCase(), b = w.openCase();
  let lost = 0;
  w.onLark = (call) => { if (call.table === T.ZYRA && call.kind === "update" && !lost++) { w.profile(id)["Total Claim"] = -777; throw new Error("timed out"); } };
  await w.save(a); await w.settle(); await w.save(b, { releasedAmount: "RM5" }); await w.settle(); await w.pass(30_000);
  assert.equal(w.profile(id)["Total Claim"], -777, "somebody changed the row by hand: no blind write");
  w.profile(id)["Total Claim"] = -518; w.profile(id)["Total Bonuses Claimed"] = 11; w.profile(id)["Grace Period"] = 5;
  await w.ledgerFor("RM|player1").accept({ caseId: a }); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [-523, 12]);
  assert.deepEqual((await w.hub.overview()).problems, []);
});

// ---- claims from before the start time ----
const OLD = { createdAt: Date.parse("2026-12-20T12:00:00+08:00") };
const oldCase = (w) => w.openCase({ Inquiry: ["Grace Period"], Status: "Given", "Released amount": 18, "Claim Secret": true }, OLD);
const seed = (w, caseId) => w.ledgerFor("RM|player1").seed({ player: { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" }, claims: [{ caseId, cents: 1800, counter: "Grace Period", at: OLD.createdAt }] });
test("an old case that was saved as already applied: no change, an edit, an undo", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); const c = oldCase(w); await seed(w, c);
  await w.save(c); await w.settle(); assert.deepEqual(sums(w.profile(id)), START); assert.equal(w.writes().length, 0);
  await w.save(c, { releasedAmount: "RM28" }); await w.settle(); assert.deepEqual(sums(w.profile(id)), { ...START, total: -510, balance: 1490 });
  await w.save(c); await w.settle(); await w.undo(c); await w.undo(c); await w.settle();
  assert.deepEqual(sums(w.profile(id)), { total: -482, balance: 1518, count: 9, grace: 3, ltv: 1 }, "18 given back once");
});
test("an old case nobody saved here: never the full amount, always the admin list", async (t) => {
  for (const change of [(w, c) => w.save(c, { releasedAmount: "RM28" }), (w, c) => w.undo(c), (w, c) => w.save(c)]) {
    const w = await world(t); w.inPnl(); const id = w.player(); const c = oldCase(w);
    await change(w, c); await w.settle();
    assert.deepEqual(sums(w.profile(id)), START);
    assert.equal((await w.hub.overview()).problems[0].code, "old");
  }
});
test("a row the Google script added after the claim already has it", async (t) => {
  const w = await world(t); w.inPnl(); const c = w.openCase();
  let down = true; w.onLark = (call) => { if (down && [T.ZYRA].includes(call.table) && call.kind !== "search") throw new Error("no connection"); };
  await w.save(c); await w.settle(); down = false;
  w.offset += 1_000; const id = w.player({ createdAt: Date.now(), fields: { "Total Claim": -18, "Total Bonuses Claimed": 1, "Grace Period": 1 } });
  await w.pass(60_000);
  assert.deepEqual([w.profiles().length, w.profile(id)["Total Claim"], w.profile(id)["Total Bonuses Claimed"]], [1, -18, 1]);
});
test("an old claim of a player whose row the app adds: the edit moves the money only", async (t) => {
  const w = await world(t); w.inPnl(); const old = oldCase(w); await seed(w, old);
  await w.save(w.openCase(), { inquiry: ["TOP LTV"] }); await w.settle();
  assert.equal(w.profiles()[0]["Total Claim"], -36);
  await w.save(old, { releasedAmount: "RM28" }); await w.settle(); assert.equal(w.profiles()[0]["Total Claim"], -46);
  await w.undo(old); await w.settle();
  assert.deepEqual([w.profiles()[0]["Total Claim"], w.profiles()[0]["Total Bonuses Claimed"]], [-18, 1]);
});

// ---- after the owner changed P&L's "Left Secret Wallet" to Secret Wallet + Total Claim of the profile ----
const left = (w) => { const total = w.profiles().reduce((sum, row) => sum + row["Total Claim"], 0); assert.equal(w.profiles().length, 1); return total; };
test("new formula: claims, edits and undos as before; a player without a row starts from 0", async (t) => {
  const w = await world(t); w.newFormula = true; w.inPnl(); const a = w.openCase(), b = w.openCase();
  await w.save(a); await w.settle(); assert.equal(left(w), -18);
  await w.save(b, { releasedAmount: "RM30" }); await w.save(a, { releasedAmount: "RM10" }); await w.settle(); assert.equal(left(w), -40);
  await w.undo(b); await w.settle(); assert.deepEqual([left(w), w.profiles()[0]["Balance SW"], w.profiles()[0]["Total Bonuses Claimed"]], [-10, 1990, 1]);
});
test("new formula: a claim that could not reach the profile at once is still taken off, once, whatever was down", async (t) => {
  // P&L could not be read before the claim: listed with the old formula (nobody can tell), written with the new one.
  const w = await world(t); w.newFormula = true; w.inPnl(); let down = true;
  w.onLark = (call) => { if (down && call.table === T.pnl) throw new Error("no connection"); };
  await w.save(w.openCase()); down = false; await w.settle(); await w.pass(MIN); assert.equal(left(w), -18); assert.deepEqual((await w.hub.overview()).problems, []);
  // The profile server was down, and another claim of the player made the row first.
  const s = await world(t); s.newFormula = true; s.inPnl(); const first = s.openCase(); s.serverDown = true; await s.save(first); await s.settle(); s.serverDown = false; forgetSwitches(); s.offset += MIN;
  await s.save(s.openCase(), { releasedAmount: "RM30" }); await s.settle(); await s.pass(HOUR);
  assert.equal(left(s), -48); assert.equal([...s.kv.map.keys()].filter((key) => key.startsWith("profile-out:")).length, 0);
  // The Google script added the row (from 0) while the claim was waiting; another claim went first.
  const g = await world(t); g.newFormula = true; g.inPnl(); const c = g.openCase(); let off = true;
  g.onLark = (call) => { if (off && call.table === T.ZYRA && call.kind !== "search") throw new Error("no connection"); };
  await g.save(c); await g.settle(); g.offset += 1_000; g.row(T.ZYRA, { Username: "player1", Brand: "RM", "Total Claim": 0, "Total Bonuses Claimed": 0 }, { createdAt: Date.now() }); off = false;
  await g.save(g.openCase(), { releasedAmount: "RM30" }); await g.settle(); await g.pass(HOUR); assert.equal(left(g), -48);
});
test("Lark down for days: tried again every hour until it works, and Status counts the claim until then", async (t) => {
  const w = await world(t); w.inPnl(); const id = w.player(); let down = true;
  w.onLark = (call) => { if (down && call.table === T.ZYRA) throw new Error("no connection"); };
  await w.save(w.openCase()); await w.settle(); assert.equal((await w.hub.overview()).unwritten, 1); await w.pass(2 * 24 * HOUR);
  assert.deepEqual([(await w.hub.overview()).unwritten, (await w.hub.overview()).problems[0].code], [1, "failed"]);
  down = false; await w.pass(HOUR + MIN);
  assert.equal(w.profile(id)["Total Claim"], -518); assert.deepEqual([(await w.hub.overview()).unwritten, (await w.hub.overview()).problems], [0, []]);
});

test("the retention clean-up removes old rows: the profile does not change; claims are kept 120 days", async (t) => {
  const { w, id, c } = await claimed(t); const before = { ...w.profile(id) };
  w.tables[T.ca].delete(c); await w.pass(100 * 86_400_000);
  assert.deepEqual(w.profile(id), before);
  assert.equal(KEEP_MS, 120 * 86_400_000);
  assert.ok((await w.ledgerFor("RM|player1").known({ caseIds: [c] }))[c]);
  await w.pass(25 * 86_400_000);
  assert.deepEqual(await w.ledgerFor("RM|player1").known({ caseIds: [c] }), {});
  assert.deepEqual(w.profile(id), before);
});
test("another brand on a saved case: given back on the old row, taken on the new one", async (t) => {
  const { w, id, c } = await claimed(t); const other = w.player({ fields: { Brand: "VS" } });
  await w.save(c, { brand: "VS" }); await w.settle();
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(other)["Total Claim"]], [-500, -518]);
});
test("the app never sends a column that belongs to Lark or the Google script", async (t) => {
  const w = await world(t); w.inPnl(); const c = w.openCase();
  await w.save(c); await w.settle(); await w.save(c, { releasedAmount: "RM20" }); await w.undo(c); await w.settle();
  const sent = w.writes().flatMap((call) => Object.keys(call.body.fields));
  for (const name of ["Tier", "VIP Status", "Current SW", "Former VVIP"]) assert.ok(!sent.includes(name));
  assert.ok(w.writes().filter((call) => call.kind === "update").every((call) => !("Username" in call.body.fields) && !("Brand" in call.body.fields)));
  const { checkWritable } = await import("../functions/_lib/player-profile.js");
  assert.throws(() => checkWritable({ Tier: "V" }));
});
test("write switch OFF: nothing is written and no row is added; turned OFF with a change waiting, it goes on after ON", async (t) => {
  const w = await world(t, { write: false }); const id = w.player();
  await w.save(w.openCase()); await w.settle(); await w.pass(86_400_000);
  assert.equal(w.writes().length, 0); assert.deepEqual(sums(w.profile(id)), START);
  const on = await world(t); on.inPnl(); const mine = on.player(); let down = true;
  on.onLark = (call) => { if (down && call.table === T.ZYRA) throw new Error("no connection"); };
  await on.save(on.openCase()); await on.settle();
  await on.hub.setSwitch({ name: "write", on: false, by: "a@x.test" }); down = false; await on.pass(3_600_000);
  assert.equal(sums(on.profile(mine)).total, -500);
  await on.hub.setSwitch({ name: "write", on: true, by: "a@x.test" }); await on.settle(); await on.pass(60_000);
  assert.equal(sums(on.profile(mine)).total, -518);
});
