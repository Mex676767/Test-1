// The daily check of the profile Worker and scripts/inquiry-catchup.mjs: missing inquiries, and a Total Claim that is lower than
// the claims in the claim database. The real Workers' code on a fake Lark; made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { AT, SECRET, T, world } from "./profile-world.mjs";
import { inquiryCatchup } from "../scripts/inquiry-catchup.mjs";
import { nextCheck } from "../profile-server/src/daily-check.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ms = (text) => Date.parse(`${text}+08:00`);
const FIVE = ms("2026-12-30T17:00:00");
const start = (t, over = {}) => world(t, { write: false, read: true, inquiries: true, daily: true, ...over });
const until = (w, time) => w.pass(time - Date.now());
const day = async (w, n = 0) => { await until(w, FIVE + n * DAY + 8 * MIN); }; // the check of that day, and the batch after it
const quiet = { status: "Done", releasedAmount: "", claimSecret: false };
const lines = (w) => w.sheet.rows().map(([date, time, brand, username, inquiry, count, id]) => ({ date, time, brand, username, inquiry, count, id }));
const problems = async (w, kind = "check") => (await w.hub.overview()).problems.filter((item) => item.kind === kind);
const profile = (w, over = {}, at = "2026-12-29T15:30:00") => w.player({ createdAt: ms(at), ...over, fields: { "Total Claim": 0, ...over.fields } });
const claimed = (w, amount, over = {}, line = {}) => { const id = w.openCase({ Inquiry: ["TOP LTV"], "Released amount": amount, "Claim Secret": true, ...over }, { createdAt: ms("2026-12-29T12:00:00") }); w.claimLine(id, amount, line); return id; };
const memory = () => { const kept = {}; return { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = structuredClone(value); } }; };
const script = async (w, mode, over = {}) => { w.said = []; w.dryRuns ||= memory(); return inquiryCatchup({ url: "https://profile.test", secret: SECRET, mode, old: { lines: 0, count: 0 }, pause: (time) => w.pass(time), log: (line) => w.said.push(String(line)), dryRuns: w.dryRuns, question: async () => "YES", ...over }); };
const writesTo = (w, tables) => w.calls.filter((call) => tables.includes(call.table) && call.kind !== "search" && call.kind !== "get" && call.kind !== "fields").length;

test("a player gets a Player Profile row later: the case is added once, with the case time, in all three places", async (t) => {
  const w = await start(t), made = ms("2026-12-30T09:12:00"), id = w.openCase({ Inquiry: ["KYC", "TOP P&L"] }, { createdAt: made });
  assert.equal((await w.save(id, { inquiry: ["KYC", "TOP P&L"], ...quiet })).ok, true); await w.settle(); await w.pass(6 * MIN);
  assert.deepEqual([w.counted(), lines(w).length, w.inquiryRow()], [[], 0, null]);
  w.row(T.inquiry, { Username: "other1", Brand: "RM" }); w.sheet.tabs[0].lines.push([46_000, "10:00", "RM", "byhand", "KYC", 1, null]);
  profile(w, {}, "2026-12-30T15:30:00"); await day(w);
  assert.deepEqual(w.counted(), ["KYC:1", "TOP P&L:1"]);
  const row = w.inquiryRow(); assert.deepEqual([row.KYC, row["Internal bonus"], row["Total Inquiries"], row["Last Inquiry Time"]], [1, 1, 2, made]);
  assert.deepEqual(lines(w).map(({ username, inquiry, time, id: caseId }) => [username, inquiry, time, caseId]), [["byhand", "KYC", "10:00", null], ["player1", "KYC", "09:12", id], ["player1", "TOP P&L", "09:12", id]]);
  assert.ok(w.sheet.calls.every(({ path, method }) => !(path === "dimension_range" && method !== "POST")), "no line is moved or deleted");
  const before = JSON.stringify([w.inquiryRow(), lines(w)]); await day(w, 1); await day(w, 2);
  assert.equal(JSON.stringify([w.inquiryRow(), lines(w)]), before);
  assert.deepEqual([(await w.hub.overview()).daily.last.added, writesTo(w, [T.pnl, T.TC, T.ZYRA, T.log])], [0, 0]);
});
test("a late P&L sync: the row comes after 17:00, the next day's check picks it up, for both parts", async (t) => {
  const w = await start(t), id = w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-30T09:00:00") });
  w.oldClaim(50); await day(w); assert.deepEqual([w.counted(), await problems(w)], [[], []]);
  const recordId = profile(w, {}, "2026-12-30T21:40:00"); await until(w, FIVE + 6 * HOUR); assert.deepEqual(w.counted(), []);
  await day(w, 1); assert.deepEqual([w.counted(), lines(w)[0].id, w.inquiryRow()["Last Inquiry Time"]], [["KYC:1"], id, ms("2026-12-30T09:00:00")]);
  assert.deepEqual((await problems(w)).map((item) => item.id), [`low:${recordId}`]);
});
test("no Player Profile row, \"No Inquiry\", no inquiry, a brand without a table, too old: nothing is saved", async (t) => {
  const w = await start(t); profile(w, { fields: { Username: "player2" } });
  w.openCase({ Inquiry: ["KYC"] }); w.openCase({ Inquiry: ["No Inquiry"], Username: "player2" }); w.openCase({ Username: "player2" }); w.openCase({ Inquiry: ["KYC"], Brand: "AS" });
  w.openCase({ Inquiry: ["KYC"], Username: "player2" }, { createdAt: ms("2026-12-28T22:16:59"), modifiedAt: AT });
  await day(w); assert.deepEqual([w.hub.all("SELECT * FROM cases").length, w.hub.all("SELECT * FROM held").length, lines(w).length, writesTo(w, [T.inquiry])], [0, 0, 0, 0]);
  // 7 days: a case of 30/12 is not looked at any more on 8 January.
  w.dailyOn = false; w.restart(); profile(w); await until(w, FIVE + 8 * DAY); w.dailyOn = true; w.restart(); await w.hub.plan(); await day(w, 9); assert.deepEqual([w.counted(), (await w.hub.overview()).daily.last.added], [[], 0]);
});
test("a counted case that was edited is not touched, and one that waits is left to its batch", async (t) => {
  const w = await start(t); profile(w); const id = w.openCase({}, { createdAt: AT });
  await w.save(id, { inquiry: ["KYC"], ...quiet }); await w.settle(); await w.pass(6 * MIN);
  w.tables[T.ca].get(id).fields.Inquiry = ["Feedback"]; w.tables[T.ca].get(id).last_modified_time = Date.now(); // by hand in Lark
  await until(w, FIVE - 2 * MIN); const late = w.openCase({}, { createdAt: Date.now() }); await w.save(late, { inquiry: ["Game Tips"], ...quiet }); await w.settle();
  await day(w); assert.deepEqual([w.counted(), (await w.hub.overview()).daily.last.added], [["KYC:1", "Game tips:1"], 0]);
});
test("adding only what is missing never changes a counted case, not even when it is asked to", async (t) => {
  const w = await start(t); profile(w); await w.pass(HOUR); const id = w.openCase({}, { createdAt: AT }), player = { username: "player1", brand: "RM" };
  await w.save(id, { inquiry: ["KYC"], ...quiet }); await w.settle(); await w.pass(6 * MIN);
  const item = { caseId: id, createdAt: AT, modifiedAt: Date.now() + MIN, inquiry: ["Feedback"], table: T.ca }, { answers } = await w.hub.book.cases({ mode: "add", onlyMissing: true, players: [{ player, cases: [item] }] });
  await w.pass(6 * MIN); assert.deepEqual([answers[0][0].verdict, w.counted()], ["known", ["KYC:1"]]);
});

test("Total Claim 0 with old claims is listed with its numbers; without old claims it is not; nothing is corrected", async (t) => {
  const w = await start(t), id = profile(w), none = profile(w, { fields: { Username: "player2" } });
  w.oldClaim(50); w.oldClaim(30, { thread: "TX" }); w.oldClaim(null); w.oldClaim(99, { brand: "VS" }); w.oldClaim(20, { inquiry: "12hour VIP Deposit Boost" });
  await day(w); const list = await problems(w); assert.deepEqual(list.map((item) => [item.id, item.brand, item.code]), [[`low:${id}`, "RM", "low"]]); assert.ok(!JSON.stringify(list).includes(none));
  for (const words of [id, "Profile total: RM0.", "Total found: RM80 in 2 claims."]) assert.ok(list[0].reason.includes(words), words);
  assert.ok(!JSON.stringify(list).includes("player1")); assert.deepEqual([w.profile(id)["Total Claim"], w.writes().length, (await w.hub.overview()).unwritten], [0, 0, 0]);
});
test("one claim in two monthly tables counts once; the same chat with other threads counts each time", async (t) => {
  const w = await start(t), id = profile(w, { fields: { "Total Claim": -18 } });
  const claim = { thread: "T1", inquiry: "TOP LTV" }; w.oldClaim(18, claim); w.oldClaim(18, { ...claim, source: "August" });
  await day(w); assert.deepEqual(await problems(w), []);
  w.oldClaim(18, { ...claim, thread: "T2" }); w.oldClaim(18, { ...claim, thread: "T3" }); await day(w, 1);
  const [item] = await problems(w); assert.equal(item.id, `low:${id}`); assert.match(item.reason, /Profile total: -RM18\. Total found: RM54 in 3 claims/);
});
test("without a thread ID nothing is put together, and the claims are named", async (t) => {
  const w = await start(t); profile(w); const a = w.oldClaim(18, { thread: "" }), b = w.oldClaim(18, { thread: "" }); await day(w);
  const [item] = await problems(w); assert.match(item.reason, /RM36 in 2 claims/); assert.ok(item.reason.includes(`Without a thread ID, so each was counted by itself: ${a}, ${b}.`));
});
test("a total that is lower but not 0 is listed: a new claim cannot hide a wrong start", async (t) => {
  const w = await start(t), id = profile(w, { fields: { "Total Claim": -18 } }); w.oldClaim(100); claimed(w, 18); await day(w);
  const [item] = await problems(w); assert.equal(item.id, `low:${id}`); assert.match(item.reason, /-RM18\. Total found: RM118 in 2 claims/);
});
test("old and new together: the same record ID once, undone claims and the Booster not, a total that is right or higher not listed", async (t) => {
  const w = await start(t); profile(w, { fields: { "Total Claim": -386 } }); profile(w, { fields: { Username: "player2", "Total Claim": -500 } }); w.oldClaim(60, { username: "PLAYER2" });
  const both = claimed(w, 300); w.oldClaim(200, { case_id: both }); // the claim log is newer
  const undone = claimed(w, 40); w.claimLine(undone, -40, { program: "undo:ltvTest", at: Date.now() - 30 * MIN }); claimed(w, 70, {}, { program: "vipBooster", inquiry: "12hour VIP Deposit Booster" });
  w.oldClaim(86); claimed(w, 25, {}, { at: FIVE - 2 * MIN }); // may still be on its way
  await day(w); assert.deepEqual([await problems(w), w.writes().length], [[], 0]);
});
test("two programs on one case are two claims", async (t) => {
  const w = await start(t); profile(w); const id = claimed(w, 18); w.claimLine(id, 18, { program: "halloween" }); await day(w); assert.match((await problems(w))[0].reason, /RM36 in 2 claims/);
});
test("the same bonus on one record ID counts once, with the newest amount; undos still count", async (t) => {
  const w = await start(t, {}), id = profile(w, { fields: { "Total Claim": -18 } }), twice = claimed(w, 18, {}, { at: AT - 3 * HOUR }); w.claimLine(twice, 18, { at: AT - 2 * HOUR, thread: "other" });
  await day(w); assert.deepEqual(await problems(w), []);
  w.claimLine(twice, 30, { at: AT - HOUR }); await day(w, 1); assert.match((await problems(w))[0].reason, /RM30 in 1 claim\./);
  w.claimLine(twice, -66, { program: "undo:ltvTest", at: AT - HOUR + 1 }); w.claimLine(twice, 20, { at: AT - HOUR + 2 }); await day(w, 2); // undone, then claimed again
  w.claimLine(twice, 5, { at: AT - HOUR + 3, inquiry: "7D" }); await day(w, 3); const [item] = await problems(w); assert.equal(item.id, `low:${id}`); assert.match(item.reason, /RM25 in 2 claims/);
});
test("an old claim is found by its own username, never listed as without a player", async (t) => {
  const w = await start(t, { daily: false }); profile(w); w.oldClaim(50); w.oldClaim(40, { username: "nobody1" }); w.oldClaim(30, { username: "" }); await w.pass(HOUR);
  w.claimLine("recGone00001", 88, {}); w.claimLine("recGone00001", -88, { program: "undo:ltvTest" }); w.claimLine("recGone00002", 7, {});
  const got = await script(w, "dry"); assert.deepEqual([got.lowAll, got.low[0].found, got.lostAll, got.noRow], [1, 5_000, 1, { lines: 3, claimed: 9_500, undone: 8_800 }]);
  assert.match(w.said.join("\n"), /3 lines with an amount, RM95 claimed and RM88 undone\. You counted 8 lines/); assert.ok(!/LOOK: many more|nobody1/.test(w.said.join("\n")));
});
test("no new case for 24 hours: the admin page says so, until the new table is there", async (t) => {
  const w = await start(t); profile(w); w.openCase({}, { createdAt: FIVE - HOUR }); await day(w); assert.deepEqual([(await w.hub.overview()).daily.last.noNew, (await w.hub.overview()).daily.last.newest], [false, FIVE - HOUR]);
  await day(w, 1); assert.equal((await w.hub.overview()).daily.last.noNew, true);
  await script(w, "dry"); assert.match(w.said.join("\n"), /LOOK: the newest case is more than 24 hours old/);
  w.openCase({}, { createdAt: Date.now() }); await script(w, "dry"); assert.equal((await w.hub.overview()).daily.last.noNew, false); await day(w, 2); assert.equal((await w.hub.overview()).daily.last.noNew, false);
  const none = await start(t); await day(none); assert.deepEqual([(await none.hub.overview()).daily.last.noNew, (await none.hub.overview()).daily.last.newest], [true, 0]);
});
test("only rows made since 29/12/2026 00:00 and in the last 7 days", async (t) => {
  const w = await start(t); profile(w, {}, "2026-12-28T23:59:59"); const id = profile(w, { fields: { Username: "player2" } }, "2026-12-29T00:00:00");
  w.oldClaim(50); w.oldClaim(50, { username: "player2" }); await day(w); assert.deepEqual((await problems(w)).map((item) => item.id), [`low:${id}`]);
  const late = await start(t); profile(late, {}, "2026-12-29T15:30:00"); await until(late, FIVE + 6 * DAY); late.oldClaim(50); await day(late, 7); assert.deepEqual(await problems(late), []);
});
test("a claim whose Customer Approaching row is gone, or has no username, is listed and never guessed", async (t) => {
  const w = await start(t); profile(w); w.claimLine("recGone00001", 88, {}); const nameless = claimed(w, 12, { Username: "" }); await day(w);
  const [item, ...more] = await problems(w); assert.deepEqual([item.id, more], ["lost:claims", []]); assert.ok(item.reason.startsWith("2 claims")); for (const words of ["RM recGone00001 RM88", `RM ${nameless} RM12`]) assert.ok(item.reason.includes(words));
  await w.hub.daily.resolve(item.id, "accept"); await day(w, 1); assert.deepEqual(await problems(w), []);
  w.claimLine("recGone00002", 5, {}); await day(w, 2); assert.match((await problems(w))[0].reason, /^1 claim .*recGone00002/);
});
test("the admin's buttons: seen stays away until more is missing; Retry takes a corrected row off; a line stays until then", async (t) => {
  const w = await start(t), id = profile(w); w.oldClaim(50); await day(w);
  assert.match((await w.hub.daily.resolve(`low:${id}`, "retry")).problem, /still lower: RM0, and the claims are RM50/);
  await w.hub.daily.resolve(`low:${id}`, "accept"); await day(w, 1); assert.deepEqual(await problems(w), []);
  w.oldClaim(20); await day(w, 2); assert.equal((await problems(w)).length, 1);
  w.tables[T.ZYRA].get(id).fields["Total Claim"] = -70; assert.deepEqual(await w.hub.daily.resolve(`low:${id}`, "retry"), {}); assert.deepEqual(await problems(w), []);
  await day(w, 3); assert.deepEqual([await problems(w), w.profile(id)["Total Claim"]], [[], -70]);
});
test("the copy is old but Lark is right by now: not listed. More than 50: 50 lines and one with the number", async (t) => {
  const w = await start(t), id = profile(w); w.oldClaim(50); await until(w, FIVE - MIN); w.tables[T.ZYRA].get(id).fields["Total Claim"] = -50; await until(w, FIVE + MIN); assert.deepEqual(await problems(w), []);
  for (let i = 0; i < 53; i++) { profile(w, { fields: { Username: `many${i}` } }, "2026-12-30T20:00:00"); w.oldClaim(10, { username: `many${i}` }); }
  await day(w, 1); const list = await problems(w); assert.equal(list.filter((item) => item.code === "low").length, 50); assert.match(list.find((item) => item.code === "more").reason, /^3 more/);
});

test("OFF is the default and does nothing; ON begins at the next 17:00", async (t) => {
  const w = await start(t, { daily: false }); profile(w); w.oldClaim(50); w.openCase({ Inquiry: ["KYC"] }); await day(w);
  assert.deepEqual([w.counted(), await problems(w), w.claimCalls, (await w.hub.overview()).daily], [[], [], 0, { on: false, next: 0, last: null }]);
  w.dailyOn = true; w.restart(); await w.hub.plan(); assert.equal((await w.hub.overview()).daily.next, FIVE + DAY); await day(w, 1); assert.deepEqual([w.counted().length, (await problems(w)).length], [1, 1]);
  w.dailyOn = false; w.restart(); await w.hub.plan(); assert.equal((await w.hub.overview()).daily.next, 0);
  assert.deepEqual([nextCheck(FIVE - 1), nextCheck(FIVE)], [FIVE, FIVE + DAY]);
});
test("Lark or the claim database is down at 17:00: agents go on saving, it is tried again, and nothing is doubled", async (t) => {
  const w = await start(t), id = w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-30T09:00:00") }); profile(w); w.oldClaim(50);
  await until(w, FIVE - 2 * MIN); w.claimDown = true; await until(w, FIVE + 5 * MIN); // the case is in, the second part is not
  assert.deepEqual([w.counted(), (await problems(w)).length], [["KYC:1"], 0]);
  // Lark stops too. The agent's save is answered, and is kept.
  w.down = true; w.tables[T.ca].get(id).fields.Inquiry = ["KYC"]; const who = { username: "player1", brand: "RM" }, answer = await w.hub.book.event({ caseId: id, createdAt: ms("2026-12-30T09:00:00"), table: T.ca, player: who, was: who, before: ["KYC"], after: ["KYC"], at: Date.now() });
  assert.deepEqual(answer, { kept: true }); await until(w, FIVE + 25 * MIN);
  w.down = false; w.claimDown = false; await until(w, FIVE + 50 * MIN);
  assert.deepEqual([w.counted(), lines(w).length, w.inquiryRow()["Total Inquiries"], (await problems(w)).map((item) => item.code)], [["KYC:1"], 1, 1, ["low"]]);
  // A whole evening down: the admin is told, and the next day everything is looked at again.
  w.claimDown = true; await day(w, 1); await until(w, FIVE + DAY + 2 * HOUR); assert.ok((await problems(w)).some((item) => item.id === "daily:failed")); w.claimDown = false; await day(w, 2); assert.deepEqual((await problems(w)).map((item) => item.code), ["low"]);
});
test("the site cannot reach the profile Worker: the agent's save works, and the check does not double it later", async (t) => {
  const w = await start(t); profile(w); const id = w.openCase({}, { createdAt: ms("2026-12-30T10:00:00") }); w.serverDown = true;
  assert.equal((await w.save(id, { inquiry: ["KYC"], ...quiet })).ok, true); await w.settle(); w.tables[T.ca].get(id).fields.Inquiry = ["KYC"]; w.serverDown = false;
  await day(w); assert.deepEqual(w.counted(), ["KYC:1"]); await w.save(id, { inquiry: ["KYC"], ...quiet }); await w.settle(); await w.pass(6 * MIN); assert.deepEqual([w.counted(), lines(w).length, w.inquiryRow()["Total Inquiries"]], [["KYC:1"], 1, 1]);
});

test("the script: a dry run writes nothing and names nobody; --add needs it and YES; twice adds nothing", async (t) => {
  const w = await start(t, { daily: false }); w.sheet.old("2026-12-27", "14:05", "RM", "player1", "KYC", 2); profile(w); await w.pass(HOUR); await w.oldIn();
  const ids = [w.openCase({ Inquiry: ["KYC"] }), w.openCase({ Inquiry: ["Feedback", "KYC"] })]; w.openCase({ Inquiry: ["KYC"], Username: "stranger" }); w.oldClaim(50, { thread: "" }); w.claimLine("recGone00001", 7, {});
  const old = { lines: 1, count: 2 }, before = JSON.stringify([w.sheet.rows(), w.inquiryRow(), w.hub.all("SELECT * FROM cases")]);
  await assert.rejects(script(w, "add", { old }), /no dry run in the last 60 minutes/);
  const got = await script(w, "dry", { old }), said = w.said.join("\n");
  assert.equal(JSON.stringify([w.sheet.rows(), w.inquiryRow(), w.hub.all("SELECT * FROM cases")]), before); assert.deepEqual(await problems(w), []);
  assert.deepEqual([got.missing.cases, got.missing.players, got.missing.brands, got.missing.noRow, got.lowAll, got.lostAll], [2, 1, { RM: { cases: 2, players: 1 } }, { cases: 1, players: 1 }, 1, 1]);
  for (const words of ["Missing inquiries: 2 cases, 1 player", "Old lines in the database: 1 lines, 2 inquiries", "OK, the same.", "found RM50", "recGone00001", "DRY RUN: nothing was written"]) assert.ok(said.includes(words), words);
  assert.ok(!/player1|stranger/.test(said));
  await assert.rejects(script(w, "add", { old, question: async () => "yes" }), /Not confirmed/); await assert.rejects(script(w, "add", { old: { lines: 5, count: 5 } }), /old lines are not right/); assert.equal(w.hub.all("SELECT * FROM cases").length, 0);
  const added = await script(w, "add", { old }); assert.deepEqual([added.added, added.written, added.missing.cases], [2, true, 0]); assert.match(w.said.join("\n"), /nothing is missing/);
  assert.deepEqual([w.inquiryRow().KYC, w.inquiryRow().Feedback, lines(w).slice(1).map((line) => line.id)], [4, 1, [ids[0], ids[1], ids[1]]]); assert.deepEqual(await problems(w), [], "--add is about inquiries only");
  assert.equal((await script(w, "add", { old })).added, 0); assert.deepEqual([w.inquiryRow().KYC, lines(w).length], [4, 4]);
});
test("the script stops above 30 cases, in the Worker too, and when another check runs or the claim Worker is old", async (t) => {
  const w = await start(t, { daily: false }); profile(w); await w.pass(HOUR); await w.oldIn(); for (let i = 0; i < 31; i++) w.openCase({ Inquiry: ["KYC"] }, { createdAt: AT - i * MIN });
  await script(w, "dry"); assert.match(w.said.join("\n"), /more than 30 cases, so --add refuses/); await assert.rejects(script(w, "add"), /more than 30/);
  const { id } = await w.hub.daily.start("add"); await assert.rejects(script(w, "dry"), /Another check is still running/); await w.pass(5_000); assert.match((await w.hub.daily.result(id)).error, /31 cases are missing/); assert.deepEqual(w.counted(), []);
  w.claimBook.claimlines = undefined; await assert.rejects(script(w, "dry"), /claim log Worker is still the old version/);
});

test("a claim whose row has no amount or no tick is listed, for every player; nothing is changed; it goes when the row is filled in", async (t) => {
  const w = await start(t), empty = claimed(w, 18, { Username: "nobody", Inquiry: [], "Released amount": null, "Claim Secret": false }), unticked = claimed(w, 20, { "Claim Secret": false }), good = claimed(w, 30);
  const undone = claimed(w, 5, { "Released amount": null, "Claim Secret": false }); w.claimLine(undone, -5, { program: "undo:ltvTest" });
  await day(w); const list = await problems(w), before = writesTo(w, [T.ca, T.pnl, T.TC, T.ZYRA, T.log]);
  assert.deepEqual(list.map((item) => [item.id, item.code, item.brand]).sort(), [[`empty:${empty}`, "empty", "RM"], [`empty:${unticked}`, "empty", "RM"]].sort());
  const text = (id) => list.find((item) => item.id === `empty:${id}`).reason;
  assert.match(text(empty), /A claim of RM18 \(TOP LTV\).*no Released amount and no tick at Claim Secret.*Nothing was changed/); assert.match(text(unticked), /the row in Customer Approaching has no tick at Claim Secret/);
  assert.ok(!JSON.stringify(list).includes("nobody") && !JSON.stringify(list).includes(good)); assert.equal(before, 0);
  Object.assign(w.tables[T.ca].get(empty).fields, { "Released amount": 18, "Claim Secret": true }); await w.hub.daily.resolve(`empty:${unticked}`, "accept"); await day(w, 1);
  assert.deepEqual(await problems(w), []); assert.equal(writesTo(w, [T.ca]), 0);
  const last = (await w.hub.overview()).daily.last; assert.deepEqual([last.empty, last.lost], [1, 0]);
});
test("a claim whose row is gone is listed until it is seen; a row that was replaced with the owner's OK is not", async (t) => {
  const w = await start(t), gone = claimed(w, 18), other = claimed(w, 25), next = claimed(w, 18); w.tables[T.ca].delete(gone); w.tables[T.ca].delete(other);
  await day(w); const [item] = await problems(w); assert.equal(item.id, "lost:claims"); assert.ok(item.reason.includes(`RM ${gone} RM18`) && item.reason.includes(`RM ${other} RM25`), item.reason);
  w.replaced = `${gone} = ${next}`; w.restart(); await day(w, 1);
  const [left] = await problems(w); assert.ok(!left.reason.includes(gone) && left.reason.includes(other), left.reason);
  const id = profile(w, { fields: { "Total Claim": -18 } }, "2026-12-31T18:00:00"); await day(w, 2); assert.ok(!(await problems(w)).some((one) => one.id === `low:${id}`), "the replaced claim counts once for the player");
  await w.hub.daily.resolve("lost:claims", "accept"); await day(w, 3); assert.deepEqual(await problems(w), []);
});
