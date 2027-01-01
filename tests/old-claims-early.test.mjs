// The old claims of April, May and June 2026: import, check and way back, and what the app makes of them. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { SECRET, URL_, world as claimWorld } from "./claim-world.mjs";
import { T, world as profileWorld } from "./profile-world.mjs";
import { MONTHS, oldClaims } from "../scripts/old-claims.mjs";
import { EARLY, PROFILE_TABLES, twins, whatIf } from "../scripts/old-claims-early.mjs";
import { EARLY as KNOWN } from "../claim-server/src/old-claims.js";
import { OLD_COLUMNS } from "../claim-server/src/lark-claims.js";
import { playerOf } from "../functions/_lib/player-profile.js";
import { malaysiaMidnight } from "../functions/_lib/lark.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, TITLE = "Old Claims 1";
const ms = (text) => Date.parse(`${text}+08:00`);
const MONTH = ["Username", "Brand", "Total Claim"], CASES = ["Claim Secret", "Released amount", "Date Claim", "Created Date", "Username", "Brand", "Agent Name", "Inquiry", "Chat ID", "Thread ID", "LiveChat Account", "link"];

function start(t, { columns = {} } = {}) {
  const w = claimWorld(t), kept = {};
  let n = 0;
  w.sheet.tabs.push(w.sheet.tab("old001", TITLE, 2, 200, 20));
  for (const { name, table, total, made } of [...MONTHS, ...EARLY]) w.monthly.set(table, { rows: new Map(), columns: columns[name] || (total ? MONTH : [...CASES, ...(made ? [made] : [])]) });
  for (const { table } of PROFILE_TABLES) w.monthly.set(table, { rows: new Map(), columns: MONTH });
  const tableOf = (name) => w.monthly.get([...MONTHS, ...EARLY, ...PROFILE_TABLES].find((one) => one.name === name).table), add = (name, fields, id, made = 1) => { tableOf(name).rows.set(id, { record_id: id, created_time: made, fields }); return id; };
  const next = (word) => `rec${word}${String(++n).padStart(5, "0")}`;
  w.monthOf = tableOf;
  w.total = (name, amount, over = {}, id = next("Pnl")) => add(name, { Username: "player9", Brand: "RM", "Total Claim": { type: 2, value: [amount] }, ...over }, id);
  w.put = (name, fields = {}, id = next("Old")) => add(name, { "Claim Secret": true, "Released amount": 10, "Date Claim": null, "Created Date": ms("2026-06-05T00:00:00"), "Created on": "2026/06/05 09:30", Username: "player9", Brand: "RM", "Agent Name": "Amy", Inquiry: ["TOP P&L"], "Chat ID": "CH", "Thread ID": `TH-${n}`, ...fields }, id);
  w.profile = (total, over = {}, made = ms("2026-12-20T10:00:00")) => add(PROFILE_TABLES[0].name, { Username: "player9", Brand: "RM", "Total Claim": total, ...over }, next("Pro"), made);
  // What is true by now: the old claims since July are in the database, and then their tables are deleted. December stays.
  w.later = MONTHS.map((month) => ({ ...month, rows: 0, amounts: 0, cents: 0 }));
  const full = new Map(w.monthly); w.back = () => { for (const [table, month] of full) w.monthly.set(table, month); };
  w.gone = () => { for (const { table } of MONTHS.slice(0, -1)) w.monthly.set(table, { rows: new Map(), columns: [], code: 1254041 }); }; // Lark: no such table
  w.history = async () => { await w.run("dry-run", { early: false }); await w.run("import", { early: false }); w.gone(); };
  w.dryRuns = { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = JSON.parse(JSON.stringify(value)); } };
  w.run = async (mode, over = {}) => { w.log = []; w.asked = 0; return oldClaims({ env: { ...w.workerEnv, CLAIM_LOG_URL: URL_, CLAIM_LOG_SECRET: SECRET }, mode, early: true, later: w.later, pause: async (time) => { w.now += time; }, log: (text) => w.log.push(text), dryRuns: w.dryRuns, question: async () => { w.asked += 1; return "YES"; }, now: () => w.now, ...over }); };
  w.saved = () => w.book.all("SELECT * FROM old_claims ORDER BY case_id");
  w.old1 = () => w.sheet.rows(TITLE);
  w.said = () => w.log.join("\n");
  return w;
}
const writes = (w) => w.sheet.calls.filter(({ path }) => path !== "metainfo" && !path.startsWith("values/")).length + w.baseCalls.filter(({ kind }) => !["search", "fields"].includes(kind)).length;

test("the expected numbers, and the Worker knows the same three months", () => {
  const sum = (name) => EARLY.reduce((all, month) => all + month[name], 0);
  assert.deepEqual([sum("rows"), sum("amounts"), sum("cents")], [5_370, 1_802, 10_326_629]); assert.deepEqual(EARLY.map(({ name }) => name), KNOWN);
  assert.equal(MONTHS.some(({ table }) => EARLY.some((month) => month.table === table)), false);
});

test("the rows: a month total for each player, June like the other months; the dry run writes nothing and names nobody", async (t) => {
  const w = start(t); await w.script("start");
  const april = w.total("April", 12.300000000000001, { Username: "0123" }), may = w.total("May", 50, { Brand: [{ text: "VS" }] }); w.total("April", 0); w.total("April", null); w.total("May", 7.1e-15);
  const copied = w.total("April", 20); w.total("May", 30, {}, copied); // May is a copy of April: the same record ID, two totals
  const plain = w.put("June"), claimed = w.put("June", { "Date Claim": ms("2026-06-06T11:00:00") }), tick = w.put("June", { "Released amount": null, "Created on": "" }), amount = w.put("June", { "Claim Secret": false }); w.put("June", { "Claim Secret": false, "Released amount": null });
  const before = writes(w), { rows, matches } = await w.run("dry-run"), of = (id) => { const row = rows.find((one) => one.case_id === id); return [row.source, row.amount, row.at, row.inquiry, row.note]; };
  assert.equal(matches, false); assert.equal(rows.length, 8);
  assert.deepEqual(of(`${april}April`), ["April", 12.3, 0, "", "month total, no bonus name"]); assert.deepEqual(of(`${may}May`), ["May", 50, 0, "", "month total, no bonus name"]);
  assert.deepEqual([of(`${copied}April`)[1], of(`${copied}May`)[1]], [20, 30]);
  assert.deepEqual(of(plain), ["June", 10, ms("2026-06-05T09:30:00"), "TOP P&L", "case date used"]); assert.deepEqual(of(claimed), ["June", 10, ms("2026-06-06T11:00:00"), "TOP P&L", ""]);
  assert.deepEqual(of(tick), ["June", null, 0, "TOP P&L", "no date; no amount"]); assert.equal(of(amount)[1], 10);
  assert.match(w.said(), /April +2 \/ 2 \/ 32\.30 +295 \/ 295 \/ 21,439\.79 +DIFFERENT/); assert.match(w.said(), /expected 19,114, DIFFERENT/); assert.match(w.said(), /same day as "Created on" in 4 of 4 rows/); assert.match(w.said(), /would have 8 lines/);
  assert.doesNotMatch(w.said(), /player9|0123|Amy/); assert.deepEqual([writes(w), w.saved().length, w.old1().length], [before, 0, 0]);
});

test("a June row that is in a later month: the same record ID or the same thread is left out, the same day is shown", async (t) => {
  const w = start(t); await w.script("start");
  const id = w.put("July"); w.put("June", {}, id); const july = { "Created Date": ms("2026-07-01T00:00:00"), "Created on": "2026/07/01 08:00" };
  const later = w.put("July", { ...july, "Released amount": 88, "Thread ID": "TH-A" }), june = w.put("June", { ...july, "Released amount": 88, "Thread ID": "TH-A" });
  const other = w.put("July", { ...july, "Released amount": 58, "Thread ID": "TH-B" }), look = w.put("June", { ...july, "Released amount": 58, "Thread ID": "" }), fine = w.put("June", { "Released amount": 58 });
  // December has the claims of the Bonus Claim Log: they are not among the old claims, and count as well.
  const logged = w.put("December", { "Released amount": 33, "Thread ID": "TH-D" }), inLog = w.put("June", { "Released amount": 33, "Thread ID": "TH-D" }); await w.claim(33, { caRecordId: logged }); await w.pass(MIN);
  await w.history(); assert.deepEqual(w.saved().map((row) => row.case_id).sort(), [id, later, other].sort());
  const { rows } = await w.run("dry-run"); assert.deepEqual(rows.map((row) => row.case_id).sort(), [look, fine].sort());
  assert.match(w.said(), new RegExp(`same record ID is in a later month: 1 rows \\(RM10\\.00\\): ${id}`)); assert.match(w.said(), new RegExp(`\\(thread, amount, inquiry\\) is in a later month: 2 rows \\(RM121\\.00\\): ${inLog} = ${logged}, ${june} = ${later}`));
  assert.match(w.said(), new RegExp(`LOOK, not left out: .*: 1 rows \\(RM58\\.00\\): ${look} = ${other}`)); assert.match(w.said(), /June +5 \/ 5 \/ 247\.00/, "the table itself, to compare with the expected numbers");
  await w.run("import"); assert.deepEqual(w.saved().map((row) => row.case_id).sort(), [id, later, other, look, fine].sort()); assert.equal((await w.run("check")).matches, true, w.said());
});

test("import, a second import, the check of both groups, and the way back: the other months are never touched", async (t) => {
  const w = start(t); await w.script("start");
  for (let i = 0; i < 40; i++) w.put("July", { "Released amount": i + 1, "Created Date": ms("2026-07-05T00:00:00") });
  await w.history(); const july = JSON.stringify(w.saved()), sheet = JSON.stringify(w.sheet.named(TITLE).lines);
  for (let i = 0; i < 300; i++) w.total("April", i + 0.5, { Username: `0${i}` }); for (let i = 0; i < 280; i++) w.total("May", 5); for (let i = 0; i < 270; i++) w.put("June", { "Released amount": i % 4 ? i : null });
  await assert.rejects(w.run("import"), /no dry run in the last 60 minutes/); await w.run("dry-run"); await assert.rejects(w.run("import", { question: async () => "no" }), /Not confirmed/); assert.equal(w.saved().length, 40);
  const done = await w.run("import"); assert.deepEqual([done.matches, done.added, done.written, w.old1().length], [true, 850, 850, 890], w.said()); assert.match(w.said(), /ALL THREE MATCH/); assert.match(w.said(), /Daily check, all/);
  const { lines } = w.sheet.named(TITLE); assert.equal(JSON.stringify(lines.slice(0, 41)), sheet); assert.deepEqual(lines[0], OLD_COLUMNS);
  assert.deepEqual([lines[41][4], lines[41][6], lines[41][7], lines[41][11], lines[41][12], lines[41][13]], ["RM", "", 0.5, "00", "April", "month total, no bonus name"]);
  await w.run("dry-run"); const again = await w.run("import"); assert.deepEqual([again.matches, again.added, again.written, w.old1().length], [true, 0, 0, 890]);
  assert.equal((await w.run("check")).matches, true, w.said()); assert.doesNotMatch(w.said(), /history here|\n +July/);
  const others = async () => { w.back(); const { matches } = await w.run("check", { early: false }); w.gone(); return matches; }; // as long as the other tables are there
  assert.equal(await others(), true, w.said()); assert.doesNotMatch(w.said(), /history here|April/);
  lines[60][7] = 999; assert.equal((await w.run("check")).matches, false); assert.equal(await others(), true);
  await assert.rejects(w.run("remove", { question: async () => "no" }), /Nothing was removed/); assert.equal(w.saved().length, 890);
  const back = await w.run("remove"); assert.deepEqual([back.left, back.lines, JSON.stringify(w.saved())], [0, 850, july]); assert.match(w.said(), /still 850 lines/);
  w.sheet.named(TITLE).lines = lines.slice(0, 41); assert.equal((await w.run("remove")).matches, true); assert.equal(w.asked, 0); assert.equal(JSON.stringify(w.sheet.named(TITLE).lines), sheet); assert.equal(await others(), true);
  await assert.rejects(w.run("remove", { early: false }), /Unknown option/); assert.equal((await w.book.oldremove({ source: "July" }).catch((error) => error)).status, 400); assert.equal(w.saved().length, 40);
});

test("the claim Worker of before: no dry run without its old claims, and nothing is imported or removed", async (t) => {
  const w = start(t); await w.script("start"); w.total("April", 5); w.book.oldsetup = async () => ({ sheet: "ok" });
  await w.run("dry-run"); for (const mode of ["import", "remove"]) await assert.rejects(w.run(mode), /does not know April, May and June yet/);
  const real = globalThis.fetch; globalThis.fetch = (url, options) => (String(url).endsWith("/oldclaims") ? new Response('{"ok":false}', { status: 404 }) : real(url, options));
  await assert.rejects(w.run("dry-run"), /deploy it again first\. Nothing was written/); globalThis.fetch = real; assert.equal(w.saved().length, 0);
});
test("the database has less of July to December than the owner imported: the script stops, in every mode", async (t) => {
  const w = start(t); await w.script("start"); w.put("June"); w.put("July"); w.put("August", { "Released amount": null }); await w.history();
  await assert.rejects(w.run("dry-run", { later: undefined }), /less than expected of July, August, September, October, November, December/); // the real numbers
  const right = w.later.map((month) => ({ ...month, ...({ July: { rows: 1, amounts: 1, cents: 1_000 }, August: { rows: 1 } })[month.name] })); await w.run("dry-run", { later: right }); assert.match(w.said(), /from the claim database: 2 \/ 1 \/ 10\.00 \(expected 2 \/ 1 \/ 10\.00\)/);
  for (const less of [{ rows: 2 }, { amounts: 2 }, { cents: 1_001 }]) for (const mode of ["dry-run", "import", "check"]) await assert.rejects(w.run(mode, { later: right.map((month) => (month.name === "July" ? { ...month, ...less } : month)) }), /less than expected of July, so/);
  assert.equal(w.saved().length, 2);
});

test("18,763 lines are there, and 5,370 more fit: rows are added to the tab, nothing is written twice", async (t) => {
  const w = start(t); await w.script("start"); const tab = w.sheet.named(TITLE); tab.rows = 18_764;
  tab.lines = [OLD_COLUMNS, ...Array.from({ length: 18_763 }, (_, i) => { const row = { case_id: `recHere${String(i).padStart(6, "0")}`, source: "July" }; w.book.sql.exec("INSERT INTO old_claims VALUES (?, '', '', '', '', 'RM', '', 'TOP LTV', 5, 0, '', 'p1', 'July', '')", row.case_id); return ["", "", "", "", "RM", "", "TOP LTV", 5, null, row.case_id, "", "p1", "July", ""]; })];
  for (let i = 0; i < 295; i++) w.total("April", 1); for (let i = 0; i < 482; i++) w.total("May", 1); for (let i = 0; i < 4_593; i++) w.put("June", { "Released amount": i < 1_025 ? 1 : null });
  await w.run("dry-run"); assert.match(w.said(), /would have 24,133 lines\. With 20 columns it can have about 99,500/);
  const done = await w.run("import"); assert.deepEqual([done.matches, done.added, done.written, w.old1().length], [true, 5_370, 5_370, 24_133], w.said().slice(-900));
});

test("--test reads one row of every table that is used; a missing column stops the script", async (t) => {
  const w = start(t, { columns: { June: CASES } }); assert.equal((await w.run("test")).ok, true); assert.equal(w.log.length, 11 - 5); w.gone(); assert.equal((await w.run("test")).ok, true, "without the tables July to November");
  await w.script("start"); await assert.rejects(w.run("dry-run"), /June: the table has no column Created on/);
});

// ---- what the app makes of them ----
test("dry run: profile rows that would be too low only because of these months, and players without a row", async (t) => {
  const w = start(t); await w.script("start"); w.now = ms("2026-12-31T23:30:00");
  const right = w.profile(-60), low = w.profile(-10, { Username: "Lowplayer" }), fresh = w.profile(-5, { Username: "newplayer" }, ms("2026-12-31T10:00:00")), was = w.profile(0, { Username: "waslow" }); w.profile("abc", { Username: "x1" });
  w.total("April", 20); w.put("June", { "Released amount": 30 }); w.put("July", { "Released amount": 10 });
  w.total("May", 12, { Username: "lowplayer" }); w.total("April", 6, { Username: "newplayer" }); w.total("April", 3, { Username: "waslow" }); w.put("December", { Username: "waslow", "Released amount": 9 });
  w.total("April", 40, { Username: "gone1" }); w.total("May", 2, { Username: "gone2" }); w.put("August", { Username: "gone2" }); w.total("May", 8, { Brand: "AS" });
  await w.history(); const { wouldBe } = await w.run("dry-run"), list = (rows) => rows.map(({ recordId, gap, was: before }) => [recordId, gap, before]);
  assert.deepEqual([wouldBe.before, list(wouldBe.fresh).sort(), list(wouldBe.bigger), wouldBe.checked], [1, [[low, 200, 0], [fresh, 100, 0]].sort(), [[was, 1200, 900]], 1]); assert.ok(right);
  assert.deepEqual([wouldBe.noRow, wouldBe.only, wouldBe.noPlayer], [{ players: 2, cents: 4_200 }, { players: 1, cents: 4_000 }, { rows: 1, cents: 800 }]);
  assert.match(w.said(), /Only because of April to June: 2 \(RM3\.00\)\. Lower than before: 1 \(RM3\.00\)\. In the list of today's check: 1/); assert.match(w.said(), new RegExp(`${low} RM2\\.00`)); assert.match(w.said(), /cannot be read in 1 profile/); assert.doesNotMatch(w.said(), /lowplayer|gone1/i);
});
test("the comparison itself: spaces, capital letters, the 12hour Booster, a claim twice inside June", () => {
  const row = (over) => ({ case_id: "a", username: "p", brand: "RM", amount: 10, inquiry: "TOP LTV", thread: "T1", at: 1, ...over });
  const found = twins([row({ case_id: "b" }), row({ case_id: "c" }), row({ case_id: "d", thread: "T2", username: " P", at: 2 })], [row({ case_id: "z", thread: "T9" })]);
  assert.deepEqual([found.sure.length, found.own.map(({ row: one }) => one.case_id), found.maybe.map(({ row: one }) => one.case_id)], [0, ["c"], ["b", "c", "d"]]);
  const booster = whatIf({ profiles: [{ recordId: "r", createdAt: 0, username: "P", brand: "RM", cents: -1_000 }], early: [row(), row({ case_id: "b", inquiry: "12hour VIP Deposit Booster", thread: "T5" }), row({ case_id: "c" })], later: [], now: 1 });
  assert.deepEqual([booster.before, booster.fresh.length], [0, 0]);
});

test("the script only reads the profile tables: they are the same after the dry run, the import, a second import and the way back", async (t) => {
  const w = start(t); await w.script("start"); w.profile(-60); w.profile(-5, { Username: "low" }); w.total("April", 20); w.total("May", 30); w.put("June"); w.total("April", 9, { Username: "low" }); w.total("May", 7, { Username: "norow" });
  const tables = () => JSON.stringify(PROFILE_TABLES.map(({ table }) => [...w.monthly.get(table).rows])), before = tables(); w.baseCalls.length = 0;
  for (const mode of ["dry-run", "import", "dry-run", "import", "check", "remove"]) { await w.run(mode); assert.equal(tables(), before, mode); }
  const kinds = new Set(w.baseCalls.filter(({ table }) => [...EARLY, ...PROFILE_TABLES, ...MONTHS].some((one) => one.table === table)).map(({ kind }) => kind)); assert.deepEqual([...kinds].sort(), ["fields", "search"]);
});

const PLAYER = playerOf("player1", "RM");
// The rows go in like the script sends them.
const imported = async (w, rows) => w.claimBook.oldsave({ rows: rows.map((row, i) => ({ case_id: `recEarly${String(i).padStart(5, "0")}${row.source}`, chat: "", thread: "", account: "", agent: "", brand: "RM", program: "", inquiry: "", amount: 10, at: 0, atl: "", username: "player1", note: "month total, no bonus name", ...row })) });
test("the import changes no Total Claim and adds no claim a second time: not at once, not with the daily check, not with the next claim, edit or undo", async (t) => {
  const june = { source: "June", inquiry: "TOP LTV", thread: "TJ1", at: Date.parse("2026-06-05T09:30:00+08:00"), amount: 30 }, early = [{ source: "April", amount: 40 }, { source: "May", amount: 29.12 }, june];
  for (const dates of [false, true]) {
    const w = await app(t, { daily: true, read: true, inquiries: true, dates }); w.oldClaim(100); w.oldClaim(50, { username: "player2" });
    // player1: the claims of April to June are in Total Claim already. player2: they are not. player3: no row.
    const one = w.row(T.ZYRA, { Username: "player1", Brand: "RM", "Total Claim": -199.12, "Balance SW": 1800.88, "Total Bonuses Claimed": 9, "TOP LTV": 3 }), two = w.row(T.ZYRA, { Username: "player2", Brand: "RM", "Total Claim": -50 });
    w.offset += HOUR; const held = w.openCase(); await w.save(held, { inquiry: ["TOP LTV"], releasedAmount: "RM20" }); await w.pass(HOUR); assert.equal(w.profile(one)["Total Claim"], -219.12);
    const sums = () => w.profiles().map((f) => [f.Username, f["Total Claim"], f["Balance SW"], f["Total Bonuses Claimed"], f["TOP LTV"], f["Grace Period"]]), before = sums(), wrote = w.writes().length;
    const rows = [...early, { source: "April", amount: 40, username: "player2" }, { source: "May", amount: 8, username: "player3" }];
    assert.equal((await imported(w, rows)).added, 5); assert.equal((await imported(w, rows)).added, 0);
    await w.pass(3 * DAY); assert.deepEqual(sums(), before); assert.equal(w.writes().length, wrote, "nothing is written to a profile table");
    const { daily, problems } = await w.hub.overview(); assert.ok(daily.last && !daily.last.error); assert.deepEqual(problems.filter(({ code }) => code === "low").length, 1, "player2 is shown to the admin, player1 is not");
    const next = w.openCase(); await w.save(next); await w.settle(); assert.deepEqual([w.profile(one)["Total Claim"], w.profile(one)["Total Bonuses Claimed"]], [-237.12, before[0][3] + 1]);
    await w.save(held, { inquiry: ["TOP LTV"], releasedAmount: "RM25" }); await w.settle(); assert.equal(w.profile(one)["Total Claim"], -242.12);
    await w.undo(next); await w.settle(); await w.ledgerFor(PLAYER.key, { restart: true }).run(); await w.pass(2 * DAY); assert.equal(w.profile(one)["Total Claim"], -224.12); assert.equal(w.profile(two)["Total Claim"], -50); assert.equal(w.profiles().length, 2);
  }
});
const month = (w, amount, source = "April", over = {}) => w.oldClaim(amount, { source, inquiry: "", at: 0, thread: "", chat: "", agent: "", note: "month total, no bonus name", ...over });
const app = async (t, over = {}) => { const w = await profileWorld(t, over); w.newFormula = true; w.inPnl(); return w; };
test("a new profile row of a player with claims from April to June only: the right total; a month total moves no counter", async (t) => {
  const w = await app(t), at = Date.parse("2026-06-05T09:30:00+08:00"); month(w, 40); month(w, 29.12, "May"); w.oldClaim(30, { source: "June", inquiry: "TOP LTV", at });
  assert.equal((await w.save(w.openCase())).ok, true); await w.settle(); const [f, ...more] = w.profiles(); assert.equal(more.length, 0);
  assert.deepEqual([f["Total Claim"], f["Total Bonuses Claimed"], f["TOP LTV"], f["Grace Period"]], [-117.12, 2, 1, 1]); assert.deepEqual((await w.hub.overview()).problems, []);
  const named = await app(t); month(named, 40); await named.ledgerFor(PLAYER.key).name({ player: PLAYER, name: "Mr. New" }); assert.deepEqual([named.profiles()[0]["Total Claim"], named.profiles()[0]["Total Bonuses Claimed"], "Last Claim Date" in named.profiles()[0]], [-40, 0, false]);
  const june = await app(t); june.oldClaim(30, { source: "June", at }); await june.ledgerFor(PLAYER.key).name({ player: PLAYER, name: "Mr. New" }); assert.equal(june.profiles()[0]["Last Claim Date"], malaysiaMidnight(at));
});
test("P&L's old formula has April to June too: with them in the database there is no line on the problem list any more", async (t) => {
  for (const early of [false, true]) { const w = await app(t); w.oldClaim(100); if (early) month(w, 40); [...w.tables[T.pnl].values()][0].fields["Left SW (old monthly formula)"] = 2000 - 140; await w.save(w.openCase()); await w.settle(); assert.deepEqual((await w.hub.overview()).problems.map((item) => item.code), early ? [] : ["low"]); }
});
test("the dates of the last claims stay as they are: April to June are never in them", async (t) => {
  const w = await app(t, { dates: true, read: true }), july = w.oldClaim(10, { at: Date.now() - DAY }); w.oldClaim(20, { source: "June", inquiry: "TOP LTV", at: Date.now() - 2 * HOUR }); month(w, 5);
  assert.deepEqual((await w.claimBook.olddates({})).rows.map((row) => row.caseId), [july]);
});
test("the daily check: a total that has April to June is not listed, one without them is", async (t) => {
  for (const [total, listed] of [[-170, false], [-100, true]]) {
    const w = await app(t, { daily: true, read: true, inquiries: true }); w.oldClaim(100); month(w, 40); w.oldClaim(30, { source: "June" }); w.row(T.ZYRA, { Username: "player1", Brand: "RM", "Total Claim": total });
    await w.pass(DAY); const { daily, problems } = await w.hub.overview(); assert.ok(daily.last && !daily.last.error); assert.equal(problems.some((item) => item.code === "low"), listed);
  }
});
