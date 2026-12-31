import test from "node:test";
import assert from "node:assert/strict";
import { COLUMNS, sheetToken } from "../claim-server/src/lark-claims.js";
import { TAB_ROWS } from "../claim-server/src/book.js";
import { CLAIM_FIELDS } from "../functions/_lib/claim-history.js";
import { isHiddenPath } from "../functions/_middleware.js";
import { SECRET, URL_, world } from "./claim-world.mjs";

const MIN = 60_000;
const ask = async (what, body = {}, secret = SECRET) => { const r = await fetch(`${URL_}/${what}`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

test("the same 11 columns in the same order, and a tab of 180,909 lines", () => {
  assert.deepEqual(COLUMNS, [...CLAIM_FIELDS, "ATL Approved By"]);
  assert.equal(COLUMNS.length, 11);
  assert.equal(TAB_ROWS, 180_909);
});

test("the first copy: every row once, undo lines and doubles too, empty rows not; all three match; QA export is switched after YES", async (t) => {
  const w = world(t);
  for (let i = 0; i < 1_203; i++) w.old({ Amount: i % 7 ? 18.5 : -18.5, Program: i % 7 ? "ltvTest" : "undo:ltvTest", ...(i === 5 ? { "ATL Approved By": "Siti", Amount: 450 } : {}) });
  w.old({ "Chat ID": "0123", "Claim Time": w.now - 90 * MIN, "CA Record ID": "recX" }); w.old({ "Chat ID": "0123", "Thread ID": "", "Claim Time": null, "CA Record ID": "" });
  const twice = { "Chat ID": "TWICE", "Thread ID": "T", "Claim Time": w.now - 80 * MIN, "CA Record ID": "recY" }; w.old(twice); w.old(twice);
  w.row({}); w.row({ "Chat ID": "" });
  const before = structuredClone([...w.base]);
  const { matches } = await w.script("start");
  assert.equal(matches, true, w.log.join("\n"));
  assert.equal(w.asked, 1);
  assert.equal(w.lines().length, 1_207);
  assert.equal(w.sheet.rows().length, 1_207);
  assert.match(w.log.join("\n"), /Base table +1,207 +RM [\d,.]+\nDatabase +1,207 +RM [\d,.]+\nLark Sheet +1,207/);
  assert.match(w.log.join("\n"), /2 empty rows/);
  assert.deepEqual([...w.base], before, "no row of the Base table is changed");
  assert.ok(w.baseCalls.every(({ kind }) => kind !== "create"), "and none is added");
  const tab = w.sheet.named("Claim Log 1");
  assert.deepEqual(tab.lines[0], COLUMNS); assert.equal(tab.columns, 20, "the owner's own tab keeps its columns");
  const times = w.sheet.rows().map((row) => row[8]).filter(Boolean);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), "in order of time");
  assert.ok(w.sheet.rows().some((row) => row[0] === "0123"), "a number-like ID keeps its zero");
  assert.equal(w.sheet.overlap, 0, "one sheet call at a time");
  // A second run adds nothing, and does not ask again.
  await w.script("start");
  assert.deepEqual([w.lines().length, w.sheet.rows().length, w.asked], [1_207, 1_207, 0]);
});

test("the copy stops halfway and is started again, with claims coming in: nothing is left behind, nothing is twice", async (t) => {
  const w = world(t);
  for (let i = 0; i < 1_100; i++) w.old();
  await ask("copy", { pageToken: "" });
  await w.claim(20); await w.claim(25, { env: w.secondSite });
  await w.pass(MIN);
  assert.equal(w.sheet.rows().length, 0, "the sheet waits for the old rows");
  assert.equal(w.base.size, 1_102, "the Base table does not wait");
  assert.equal((await w.script("start")).matches, true, w.log.join("\n"));
  assert.deepEqual([w.lines().length, w.sheet.rows().length, w.base.size], [1_102, 1_102, 1_102]);
});

test("a claim goes to all three places, with its ATL name; sending it again changes nothing", async (t) => {
  const w = world(t);
  await w.script("start");
  const at = w.now += 5_000;
  for (let i = 0; i < 3; i++) assert.deepEqual((await w.claim(450, { atl: "Siti", eventTime: at })).warnings, []);
  await w.pass(MIN);
  for (let i = 0; i < 2; i++) await w.claim(450, { atl: "Siti", eventTime: at });
  await w.pass(10 * MIN);
  assert.deepEqual([w.lines().length, w.base.size, w.sheet.rows().length], [1, 1, 1]);
  const [base] = w.base.values(), [sheet] = w.sheet.rows();
  assert.deepEqual(base.fields, { "Chat ID": "CHATA", "Thread ID": "THA", "LiveChat Account": "lc1", "Agent Name": "Amy", Brand: "RM", Program: "ltvTest", Inquiry: "LTV", Amount: 450, "Claim Time": at, "CA Record ID": "recCaseA", "ATL Approved By": "Siti" });
  assert.deepEqual(sheet.map((v, i) => (i === 8 ? Math.round((v - 25_569) * 86_400_000) - 8 * 3_600_000 : v)), COLUMNS.map((name) => base.fields[name]));
  assert.equal(w.lines()[0].base_id, base.record_id);
  assert.equal((await w.script()).matches, true);
});

test("an undo takes back every bonus of that agent on the case, once; a later claim is not undone", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18); await w.claim(30, { program: "topPnl" }); await w.claim(5, { agentName: "Ben" });
  const undone = w.now += 1_000;
  await w.undo({ eventTime: undone }); await w.claim(40);
  await w.undo({ eventTime: undone });
  await w.pass(5 * MIN);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:18", "topPnl:30", "ltvTest:5", "undo:ltvTest:-18", "undo:topPnl:-30", "ltvTest:40"]);
  assert.deepEqual(w.baseShort().sort(), w.short(w.lines()).sort());
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
});

test("a claim that arrives after its own undo: the undo looks again", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18);
  const late = w.now += 1_000;
  await w.undo(); await w.pass(MIN);
  await w.claim(30, { eventTime: late }); await w.pass(MIN);
  assert.equal(w.lines().reduce((sum, line) => sum + line.amount, 0), 0, JSON.stringify(w.short(w.lines())));
  assert.equal((await w.script()).matches, true);
});

const sum = (w) => w.lines().reduce((total, line) => total + line.amount, 0);
test("an undo that comes in after a later undo takes nothing back twice, and leaves a later claim alone", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18); const late = w.now += 1_000; await w.claim(20); await w.undo(); await w.pass(MIN);
  await w.undo({ eventTime: late }); await w.pass(MIN);
  assert.equal(sum(w), 0, JSON.stringify(w.short(w.lines())));
  await w.claim(30, { program: "topPnl" }); const second = w.now += 1_000; await w.claim(40, { program: "topPnl" }); await w.pass(MIN);
  await w.undo({ eventTime: second }); await w.pass(MIN);
  assert.equal(sum(w), 40);
});

test("a claim of the second site that lands after our undo is undone as well, unless that site undid it", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18); const between = w.now += 1_000; await w.undo(); await w.pass(MIN);
  await w.claim(30, { eventTime: between, env: w.secondSite }); await w.pass(10 * MIN);
  assert.equal(sum(w), 0, JSON.stringify(w.short(w.lines())));
  w.down.base = true; await w.claim(5); await w.undo(); await w.pass(60 * MIN); w.down.base = false;
  await w.pass(10 * MIN);
  await w.claim(7, { env: w.secondSite }); await w.undo({ env: w.secondSite }); await w.undo(); await w.pass(10 * MIN);
  assert.equal(sum(w), 0, JSON.stringify(w.short(w.lines())));
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
});

test("a row deleted by hand in the Base table is named by the check, and does not block it", async (t) => {
  const w = world(t);
  for (let i = 0; i < 3; i++) w.old();
  await w.script("start");
  const [id] = w.base.keys(); w.base.delete(id);
  assert.equal((await w.script()).matches, true);
  assert.match(w.log.join("\n"), new RegExp(`1 rows \\(RM 18\\.00\\) were deleted in the Base table[\\s\\S]*${id}[\\s\\S]*apart from the rows deleted`));
  assert.equal(w.lines().length, 3);
});

test("two agents, one moment: a sheet row that was written over with the other one is seen", async (t) => {
  const w = world(t);
  await w.script("start");
  const twin = { "Chat ID": "C", "Thread ID": "T", "Claim Time": w.now }; w.old({ ...twin, "Agent Name": "Amy" }); w.old({ ...twin, "Agent Name": "Ben" });
  await w.pass(10 * MIN);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
  const { lines } = w.sheet.named("Claim Log 1"); lines[2] = [...lines[1]];
  assert.equal((await w.script()).matches, false);
});

test("the sheet took the lines, its answer was lost, and somebody sorted it: still not written twice", async (t) => {
  const w = world(t);
  w.old(); await w.script("start"); // the tab is there: the lost answer is the one for the lines
  let lost = 0;
  w.sheet.fail = (path, run) => { if (path !== "values_batch_update" || lost++) return null; run(); return new Response(JSON.stringify({ code: 1, msg: "timeout" })); };
  for (let i = 0; i < 4; i++) await w.claim(18 + i);
  await w.pass(4_000); const tab = w.sheet.named("Claim Log 1");
  assert.equal(w.sheet.rows().length, 5); tab.lines.splice(1, 5, ...tab.lines.slice(1, 6).reverse());
  assert.equal(w.lines().filter((line) => line.sheet).length, 4);
  await w.pass(10 * MIN);
  assert.equal(w.sheet.rows().length, 5);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
});

test("the Base table is not set in the Worker: said in the check, and tried once a minute, not all the time", async (t) => {
  const w = world(t);
  await w.script("start");
  delete w.workerEnv.LARK_TABLE_BONUS_CLAIM_LOG;
  let runs = 0; const run = w.book.run.bind(w.book); w.book.run = () => { runs += 1; return run(); };
  await w.claim(18); await w.pass(60 * MIN);
  assert.ok(runs <= 65, String(runs));
  assert.match((await ask("status")).trouble.base, /not set/);
});

test("the second site: its lines are picked up from the Base table within 5 minutes, and an undo sees them at once", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18, { env: w.secondSite });
  assert.equal(w.lines().length, 0);
  await w.pass(5 * MIN + 1_000);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:18"]);
  await w.claim(20, { env: w.secondSite }); await w.undo(); await w.pass(2_000);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:18", "ltvTest:20", "undo:ltvTest:-38"]);
  // The other way round: the second site undoes a claim of this one, through the Base table.
  await w.claim(50); await w.pass(MIN); await w.undo({ env: w.secondSite }); await w.pass(6 * MIN);
  assert.equal(w.lines().reduce((sum, line) => sum + line.amount, 0), 0);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
  assert.equal(w.secondSite.UNKNOWN_TICKS.names("claim-out:").length, 0);
});

test("a row that came into the Base table late, or without a time, is found by the daily look at the whole table", async (t) => {
  const w = world(t);
  for (let i = 0; i < 2_600; i++) w.old();
  await w.script("start"); await w.pass(10 * MIN); // today's look is done
  w.old({ "Claim Time": w.now - 20 * 86_400_000 }); w.old({ "Claim Time": null });
  await w.pass(10 * MIN);
  assert.equal(w.lines().length, 2_600);
  await w.pass(24 * 60 * MIN);
  assert.equal(w.lines().length, 2_602);
  assert.equal(w.sheet.rows().length, 2_602);
});

test("after --stop-base: new lines are not written to the Base table, the second site's lines still come in; --start-base sends what it missed", async (t) => {
  const w = world(t);
  for (let i = 0; i < 5; i++) w.old();
  await w.script("start");
  await assert.rejects(w.script("stop-base", "no"), /Not confirmed/);
  await w.claim(1); await w.pass(MIN); assert.equal(w.base.size, 6, "no YES: still written to");
  await w.script("stop-base");
  await w.claim(60); await w.pass(MIN);
  assert.deepEqual([w.base.size, w.lines().length, w.sheet.rows().length], [6, 7, 7]);
  await w.claim(70, { env: w.secondSite }); await w.pass(6 * MIN);
  assert.deepEqual([w.base.size, w.lines().length, w.sheet.rows().length], [7, 8, 8]);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
  assert.match(w.log.join("\n"), /DATABASE AND SHEET MATCH/);
  await w.script("start-base");
  assert.deepEqual([w.base.size, w.lines().length], [8, 8]);
  assert.match(w.log.join("\n"), /ALL THREE MATCH/);
});

test("the sheet is down: the claim is saved, and the sheet gets the line later, once", async (t) => {
  const w = world(t);
  await w.script("start");
  w.down.sheet = true;
  assert.deepEqual((await w.claim(18)).warnings, []); await w.claim(19); await w.pass(30 * MIN);
  assert.deepEqual([w.lines().length, w.base.size, w.sheet.rows().length], [2, 2, 0]);
  assert.match((await ask("status")).trouble.sheet, /busy/);
  w.down.sheet = false; await w.pass(5 * MIN);
  assert.equal(w.sheet.rows().length, 2);
  assert.deepEqual((await ask("status")).trouble, {});
});

test("the sheet wrote the lines but its answer was lost, also over a restart: not written twice", async (t) => {
  const w = world(t);
  w.old(); await w.script("start"); // the tab is there: the lost answer is the one for the lines
  let lost = 0;
  w.sheet.fail = (path, run) => { if (path !== "values_batch_update" || lost++) return null; run(); return new Response(JSON.stringify({ code: 1, msg: "timeout" })); };
  await w.claim(18); await w.claim(19); await w.pass(20_000);
  assert.deepEqual([w.sheet.rows().length, w.lines().filter((line) => line.sheet).length], [3, 2]);
  w.restart(); await w.pass(5 * MIN);
  assert.equal(w.sheet.rows().length, 3);
  assert.equal(w.lines().filter((line) => line.sheet).length, 0);
});

test("somebody typed in the sheet: nothing of theirs is written over, and a changed amount is shown by the check", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18); await w.pass(MIN);
  const tab = w.sheet.named("Claim Log 1");
  tab.lines[2] = ["my note"];
  await w.claim(19); await w.pass(MIN);
  assert.equal(tab.lines[2][0], "my note"); assert.equal(tab.lines[3][7], 19);
  tab.lines[2] = undefined; tab.lines[3][7] = 1900;
  assert.equal((await w.script()).matches, false);
  assert.match(w.log.join("\n"), /Claim Log 1, line 4: another value in Amount/);
  tab.lines[3][7] = 19; [tab.lines[1], tab.lines[3]] = [tab.lines[3], tab.lines[1]];
  assert.equal((await w.script()).matches, true, "sorting the sheet is allowed");
  tab.lines[4] = [...tab.lines[1]];
  assert.equal((await w.script()).matches, false);
  assert.match(w.log.join("\n"), /the same line a second time/);
});

test("one file with the tabs of both logs: the claim log uses its own empty tab and never touches Inquiry Log 1", async (t) => {
  const w = world(t, { tabRows: 41 }), inquiries = w.sheet.named("Inquiry Log 1"), before = JSON.stringify([inquiries.lines, inquiries.rows, inquiries.columns]);
  for (let i = 0; i < 38; i++) w.old();
  assert.equal(w.sheet.named("Claim Log 1").lines.length, 0);
  await w.script("start");
  assert.deepEqual(w.sheet.tabs.map((tab) => tab.title), ["Inquiry Log 1", "Claim Log 1"], "no other tab is made");
  assert.deepEqual(w.sheet.named("Claim Log 1").lines[0], COLUMNS);
  await w.claim(20); await w.undo(); await w.pass(MIN); await w.claim(21); await w.claim(22); await w.pass(25 * 60 * MIN); // into tab 2
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
  assert.equal(w.sheet.rows("Claim Log 2").length > 0, true);
  const used = w.sheet.calls.map((call) => decodeURIComponent(JSON.stringify(call)));
  assert.ok(used.length > 10 && used.some((call) => call.includes("claim1")));
  assert.deepEqual(used.filter((call) => call.includes("inq001")), [], "not read and not written");
  assert.equal(JSON.stringify([inquiries.lines, inquiries.rows, inquiries.columns]), before);
});

test("no tab Claim Log 1, or one with something else in it: said at the start, nothing is made, copied or written", async (t) => {
  const w = world(t), tab = w.sheet.named("Claim Log 1"), writes = () => w.sheet.calls.filter((call) => !/metainfo|values\//.test(JSON.stringify(call))).length;
  w.old();
  tab.title = "Claims";
  await assert.rejects(w.script("start"), /no tab with the name "Claim Log 1"/);
  tab.title = "Claim Log 1 "; tab.lines = [["Date", "Time"], ["x", "y"]];
  await assert.rejects(w.script("start"), /not the 11 headers/);
  tab.lines = [[], [], ["x"]];
  await assert.rejects(w.script("start"), /not the 11 headers/);
  assert.deepEqual([writes(), w.lines().length, w.sheet.tabs.length], [0, 0, 2]);
  tab.lines = [];
  assert.equal((await w.script("start")).matches, true, "a space behind the name does not matter");
});

test("--setup only looks: says what the Worker can read, and writes nothing", async (t) => {
  const w = world(t), said = () => w.log.join("\n"), writes = () => w.sheet.calls.filter(({ path }) => path !== "metainfo" && !path.startsWith("values/")).length + w.baseCalls.filter(({ kind }) => kind === "create").length;
  for (let i = 0; i < 120; i++) w.old();
  assert.equal((await w.script("setup")).matches, true);
  assert.match(said(), /Base table: +OK.* 120 rows, RM 2,160\.00\.\nLark Sheet: +OK.*Claim Log 1, empty.*\nNothing was written/);
  w.sheet.named("Claim Log 1").title = "Claims";
  assert.equal((await w.script("setup")).matches, false);
  assert.match(said(), /Base table: +OK[\s\S]*Lark Sheet: +NOT OK\. .*no tab/);
  w.sheet.named("Claims").title = "Claim Log 1"; w.down.base = true;
  assert.equal((await w.script("setup")).matches, false);
  assert.match(said(), /Base table: +NOT OK[\s\S]*Lark Sheet: +OK/);
  w.down.base = false; w.base.clear(); w.row({ Username: "x" });
  assert.equal((await w.script("setup")).matches, false);
  await w.pass(10 * MIN);
  assert.deepEqual([writes(), w.lines().length, w.asked, w.sheet.named("Claim Log 1").lines.length], [0, 0, 0, 0]);
  assert.doesNotMatch(said(), /player1|Amy|CHAT/);
});

test("a full tab: the next one is made by itself, once, and the check reads both", async (t) => {
  const w = world(t, { tabRows: 41 });
  for (let i = 0; i < 40; i++) w.old();
  await w.script("start");
  for (let i = 0; i < 3; i++) { await w.claim(18 + i); await w.pass(MIN); }
  assert.equal(w.sheet.rows("Claim Log 1").length, 40);
  assert.equal(w.sheet.rows("Claim Log 2").length, 3);
  assert.deepEqual(w.sheet.tabs.map((tab) => tab.title), ["Inquiry Log 1", "Claim Log 1", "Claim Log 2"]);
  assert.deepEqual([w.sheet.named("Claim Log 2").lines[0], w.sheet.named("Claim Log 2").columns], [COLUMNS, 11]);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
});

test("the Base table is down or full: claims are saved, sent later, and an undo waits for it instead of guessing", async (t) => {
  const w = world(t);
  await w.script("start");
  w.down.base = true;
  assert.deepEqual((await w.claim(18)).warnings, []); await w.undo(); await w.pass(5 * MIN);
  assert.deepEqual([w.lines().length, w.sheet.rows().length, w.base.size], [1, 1, 0]);
  await w.claim(20); w.down.base = false; await w.pass(5 * MIN);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:18", "undo:ltvTest:-18", "ltvTest:20"]);
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
  // For good: after half an hour the undo goes by the database alone.
  w.down.base = true; await w.undo(); await w.pass(45 * MIN);
  assert.equal(w.lines().at(-1).program, "undo:ltvTest");
});

test("the Base table took the line but its answer was lost: one row", async (t) => {
  const w = world(t);
  await w.script("start");
  let lost = 0;
  w.onBase = (kind, run) => { if (kind !== "create" || lost++) return null; run(); return new Response(JSON.stringify({ code: 1, msg: "timeout" }), { status: 500 }); };
  await w.claim(18, { threadId: "" }); await w.pass(5 * MIN);
  assert.equal(w.base.size, 1);
  assert.equal(w.lines()[0].base_id, [...w.base.keys()][0]);
});

test("only with the secret; a wrong request is refused; training is never stored; the files are not public", async (t) => {
  const w = world(t);
  assert.equal((await ask("status", {}, "wrong")).status, 401);
  assert.equal((await ask("nothing")).status, 404);
  assert.equal((await ask("save", { claim: { program: "x", amount: 1 } })).status, 400);
  assert.equal((await ask("readers", { on: true })).status, 400, "not before the first copy");
  await ask("save", { caRecordId: "rectrainingcase1", accountKey: "lc1", chatId: "C", eventTime: w.now, claim: { program: "x", amount: 1 } });
  assert.equal(w.lines().length, 0);
  w.workerEnv.CLAIM_LOG_SECRET = "short";
  assert.equal((await ask("status")).status, 503);
  assert.ok(isHiddenPath("/claim-server/src/book.js"));
  assert.equal(sheetToken("shtABC"), "shtABC"); assert.throws(() => sheetToken("https://x.larksuite.com/wiki/abc"), /sheets/);
});

test("no search reads the whole table: the free plan has 5 million reads a day, and the Base table is read every 5 minutes", async (t) => {
  const w = world(t, { tabRows: 41 });
  for (let i = 0; i < 40; i++) w.old();
  await w.script("start"); await w.claim(18); await w.undo(); await w.claim(5, { env: w.secondSite }); await w.pass(25 * 60 * MIN);
  w.case(); await w.export(); await w.script("stop-base"); await w.book.claimdates({}); await w.book.olddates({});
  const scans = [...w.storage.plans].filter(([, plan]) => /SCAN (lines|undos)(?! USING (COVERING )?INDEX (lines_to|undos_todo))/.test(plan)).map(([query, plan]) => `${query} -> ${plan}`).filter((text) => !text.startsWith("UPDATE lines SET origin")); // once, at the switch
  assert.deepEqual(scans, []);
  assert.ok(w.storage.plans.size > 20);
});

test("the first copy stays far under the 100,000 database writes a day of the free plan", async (t) => {
  const w = world(t);
  for (let i = 0; i < 2_160; i++) w.old();
  await w.script("start");
  assert.ok(w.storage.writes <= 2_160 * 3 + 100, `${w.storage.writes} rows written`);
  const before = w.storage.writes;
  await w.pass(60 * MIN);
  assert.equal(w.storage.writes, before, "a quiet hour writes nothing");
});
