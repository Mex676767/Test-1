// Player Inquiry: counting, the Lark table, the Lark Sheet, the old rows and the script. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { AT, HEADER, SECRET, T, world } from "./profile-world.mjs";
import { inquiriesOf, inquiryOf, INQUIRY_COLUMNS } from "../functions/_lib/inquiry-groups.js";
import { weekOf } from "../profile-server/src/inquiries.js";
import { inquiryImport } from "../scripts/inquiry-import.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const ms = (text) => Date.parse(`${text}+08:00`);
const OLD = ms("2026-12-27T14:05:33");
const start = async (t, options) => { const w = await world(t, { write: false, inquiries: true, ...options }); w.player(); return w; };
const say = async (w, id, inquiry, over = {}) => { const answer = await w.save(id, { inquiry: [].concat(inquiry), status: "Done", releasedAmount: "", claimSecret: false, ...over }); assert.equal(answer.ok, true); await w.settle(); };
const batch = (w) => w.pass(6 * MIN);
const lines = (w, title) => w.sheet.rows(title).map(([, , , , inquiry, count, id]) => [inquiry, count, id]);
const memory = () => { const kept = {}; return { kept, read: (part) => kept[part] || null, write: (part, value) => { kept[part] = JSON.parse(JSON.stringify(value)); } }; };
const only = (w, mode, over = {}) => inquiryImport({ url: "https://profile.test", secret: SECRET, tables: [T.ca], mode, pause: async () => {}, log: () => {}, dryRuns: w.dryRuns ||= memory(), question: async () => "YES", ...over });
// As in the guide: a dry run before the old cases are marked.
const script = async (w, mode, over = {}) => { if (mode === "mark") await only(w, "check", over); return only(w, mode, over); };
const problems = async (w) => (await w.hub.overview()).problems.map((item) => `${item.id.split(":").slice(0, 2).join(":")}:${item.code}`);

test("the 30 columns: every option of the owner's list, capital letters ignored, internal bonuses keep their name", () => {
  assert.equal(INQUIRY_COLUMNS.length, 30);
  const list = { "Deposit issue": "Deposit not credited", "WD/DP problem": "WD/DP problem", "withdrawal LIMIT": "Withdrawal limit", "Bank problem": "Bank or payment method", "TO NOT UPDATED": "Turnover not updated", "Angpao request": "Bonus check", "Promotion": "Promotion question", "LuckyDraw": "Website bonus", "Goal321": "Website bonus", "Game Tips": "Game tips", "Sportsbook": "Betting or sportsbook", "Unable Log In": "Unable to log in", "Forgot Username": "Account inquiries", "Apps Download": "Website or app question", "System Problem": "Technical issue", "VVIP COMPLAINT": "Complaint", "Unknown": "Others", "Unrelated": "Others", "Maintenance": "Others", "Unclear Inquiries": "Unclear inquiry", "follow-up on open case": "Follow-up on open case", "KYC": "KYC" };
  for (const [option, column] of Object.entries(list)) assert.deepEqual(inquiryOf(option), { name: column, column, known: true }, option);
  for (const bonus of ["TOP P&L", "TOP LTV", "Grace Period", "1D", "30D", "Birthday", "Redeem Code", "Reload - Ang Pao", "Free Spin", "Telegram RM28", "Deposit Challenge", "Halloween Day 2"]) assert.deepEqual(inquiryOf(bonus), { name: bonus, column: "Internal bonus", known: true }, bonus);
  assert.equal(inquiryOf("Deposit Challange").name, "Deposit Challenge");
  assert.deepEqual(inquiryOf("Brand new option"), { name: "Brand new option", column: "Internal bonus", known: false });
  assert.deepEqual([inquiryOf("No Inquiry"), inquiryOf(""), inquiryOf(null)], [null, null, null]);
  assert.deepEqual(inquiriesOf(["Promotion", "Promotion question", "Game Tips"]).map((item) => item.name), ["Promotion question", "Game tips"]);
  assert.deepEqual([weekOf("2026-12-28"), weekOf("2027-01-03"), weekOf("2027-01-04")], ["2026-12-28", "2026-12-28", "2027-01-04"]);
});

test("a new inquiry: a table row with all columns, one sheet row, and the same case saved twice counts once", async (t) => {
  const w = await start(t), c = w.openCase({}, { createdAt: ms("2026-12-30T09:58:20") });
  await say(w, c, "Game Tips"); await say(w, c, "Game Tips"); await batch(w); await say(w, c, "Game Tips"); await batch(w);
  assert.deepEqual(w.inquiryRow(), { Username: "player1", Brand: "RM", "Total Inquiries": 1, "Last Inquiry": "Game tips", "Last Inquiry Time": ms("2026-12-30T09:58:20"), "Game tips": 1 });
  assert.equal(INQUIRY_COLUMNS.every((name) => name in [...w.tables[T.inquiry].values()][0].fields), true);
  assert.deepEqual(w.sheet.rows(), [[46386, "09:58", "RM", "player1", "Game tips", 1, c]]);
  assert.deepEqual(w.counted(), ["Game tips:1"]);
  assert.equal(w.sheet.overlap, 0, "the sheet is asked one call at a time");
});
test("two inquiries on one case count 1 each; two that become the same name count once", async (t) => {
  const w = await start(t), a = w.openCase(), b = w.openCase({}, { createdAt: AT + 5 * MIN });
  await say(w, a, ["KYC", "TOP P&L"]); await say(w, b, ["Promotion", "Promotion question"]); await batch(w);
  const row = w.inquiryRow();
  assert.deepEqual([row["Total Inquiries"], row.KYC, row["Internal bonus"], row["Promotion question"], row["Last Inquiry"]], [3, 1, 1, 1, "Promotion question"]);
  assert.deepEqual(lines(w), [["KYC", 1, a], ["TOP P&L", 1, a], ["Promotion question", 1, b]]);
});
test("inquiry changed: the table, the sheet and the database are corrected, the time stays; fewer inquiries: Count 0", async (t) => {
  const w = await start(t), c = w.openCase({}, { createdAt: ms("2026-12-30T08:00:00") });
  await say(w, c, ["KYC", "Game Tips"]); await batch(w); await say(w, c, ["Feedback", "Game Tips"]); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow().Feedback, w.inquiryRow().KYC], [2, 1, undefined]);
  assert.deepEqual(w.sheet.rows().map((r) => [r[1], r[4], r[5]]), [["08:00", "Feedback", 1], ["08:00", "Game tips", 1]]);
  await say(w, c, "Game Tips"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], lines(w)], [1, [["Feedback", 0, c], ["Game tips", 1, c]]]);
  await say(w, c, ["OTP Failure", "Game Tips"]); await batch(w); // the free row is used again
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], lines(w)], [2, [["OTP failure", 1, c], ["Game tips", 1, c]]]);
  await say(w, c, "No Inquiry"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], lines(w).map((l) => l[1])], [undefined, [0, 0]]);
});
test("a claim undone: the count stays; undone and another inquiry chosen: old -1, new +1, the same time", async (t) => {
  const w = await start(t), c = w.openCase({}, { createdAt: ms("2026-12-30T08:00:00") });
  await say(w, c, "Grace Period"); await batch(w); await w.undo(c); await w.settle(); await batch(w);
  assert.deepEqual([w.inquiryRow()["Internal bonus"], lines(w)], [1, [["Grace Period", 1, c]]]);
  await say(w, c, "KYC"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow()["Internal bonus"], w.inquiryRow().KYC, w.inquiryRow()["Last Inquiry Time"]], [1, undefined, 1, ms("2026-12-30T08:00:00")]);
  assert.deepEqual(w.sheet.rows(), [[46386, "08:00", "RM", "player1", "KYC", 1, c]]);
});
test("two cases of one player at the same time: both are counted, one table row", async (t) => {
  const w = await start(t), a = w.openCase(), b = w.openCase();
  await Promise.all([w.save(a, { inquiry: ["KYC"] }), w.save(b, { inquiry: ["KYC"] })]); await w.settle(); await batch(w);
  assert.equal(w.inquiryRow().KYC, 2); assert.equal(lines(w).length, 2);
});
test("no profile row, no username and brand AS: nothing is saved", async (t) => {
  const w = await start(t); const said = []; const log = console.log; console.log = (...args) => said.push(args.join(" ")); t.after(() => { console.log = log; });
  await say(w, w.openCase({ Username: "stranger" }), "KYC"); await say(w, w.openCase({ Brand: "AS" }), "KYC"); await say(w, w.openCase({ Username: "" }), "KYC"); await batch(w);
  console.log = log;
  assert.deepEqual([w.tables[T.inquiry]?.size || 0, w.sheet.rows().length, w.hub.all("SELECT COUNT(*) AS n FROM inquiries")[0].n, await problems(w)], [0, 0, 0, []]);
  assert.equal(said.filter((line) => /Inquiry skipped/.test(line)).length, 1);
});
test("username 0123 stays text in the sheet, and in the test row", async (t) => {
  const w = await start(t); w.player({ fields: { Username: "0123" } });
  await say(w, w.openCase({ Username: "0123" }), "KYC"); await batch(w);
  assert.equal(w.sheet.rows()[0][3], "0123");
  assert.equal(w.sheet.tabs[0].formats.get("0:2"), "yyyy/MM/dd");
  const row = await script(w, "test-row"); assert.deepEqual([row.kept, row.line], [true, 3]);
  await say(w, w.openCase({}, { createdAt: AT + HOUR }), "KYC"); await batch(w); // the test row is not written over
  assert.deepEqual(lines(w).map((l) => l[2] === "TEST ROW" ? "test" : l[0]), ["KYC", "test", "KYC"]);
});
test("Last Inquiry only moves forward", async (t) => {
  const w = await start(t), late = w.openCase({}, { createdAt: AT }), early = w.openCase({}, { createdAt: AT - HOUR });
  await say(w, late, "KYC"); await batch(w); await say(w, early, "Feedback"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Last Inquiry"], w.inquiryRow()["Last Inquiry Time"], w.inquiryRow()["Total Inquiries"]], ["KYC", AT, 2]);
});
test("deleted cases change nothing", async (t) => {
  const w = await start(t), c = w.openCase(); await say(w, c, "KYC"); await batch(w);
  w.tables[T.ca].delete(c); await batch(w); await script(w, "add"); await w.pass(100 * 24 * HOUR);
  assert.deepEqual([w.inquiryRow().KYC, w.counted(), lines(w)], [1, ["KYC:1"], [["KYC", 1, c]]]);
});
test("another option than the list: counted as Internal bonus, shown to the admin once, and gone after 'Fixed by hand'", async (t) => {
  const w = await start(t); await say(w, w.openCase(), "Lunar Bonus"); await say(w, w.openCase({}, { createdAt: AT + MIN }), "Lunar Bonus"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Internal bonus"], w.inquiryRow()["Last Inquiry"], await problems(w)], [2, "Lunar Bonus", ["inq:name:name"]]);
  await w.hub.book.resolve("inq:name:lunar bonus", "accept"); await say(w, w.openCase({}, { createdAt: AT + 2 * MIN }), "Lunar Bonus");
  assert.deepEqual(await problems(w), []);
});
test("another brand on the case: the inquiry moves to the other player", async (t) => {
  const w = await start(t); w.player({ fields: { Username: "player1", Brand: "VS" } }); const c = w.openCase();
  await say(w, c, "KYC"); await batch(w); w.tables[T.ca].get(c).fields.Brand = "VS"; await say(w, c, "KYC"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow("player1", "VS").KYC], [undefined, 1]);
  assert.deepEqual(w.sheet.rows().map((r) => [r[2], r[4], r[5]]), [["VS", "KYC", 1]]);
});

// ---- when something does not work ----
test("Lark is down: the agent can save, everything is written later, nothing twice", async (t) => {
  const w = await start(t), c = w.openCase(); await say(w, c, "KYC");
  w.onLark = ({ table }) => { if (table === T.inquiry) return new Response(JSON.stringify({ code: 1255040, msg: "internal server error" }), { status: 500 }); };
  w.sheet.fail = () => new Response(JSON.stringify({ code: 90235, msg: "busy" }));
  await w.pass(20 * MIN); await say(w, w.openCase({}, { createdAt: AT + MIN }), "KYC");
  assert.deepEqual([w.inquiryRow(), w.sheet.rows()], [null, []]);
  assert.deepEqual((await problems(w)).sort(), ["inq:sheetdown:failed", "inq:table:failed"]);
  w.onLark = null; w.sheet.fail = null; w.restart(); await batch(w); await batch(w);
  assert.deepEqual([w.inquiryRow().KYC, lines(w).length, await problems(w)], [2, 2, []]);
});
test("written, but the answer was lost: nothing is doubled in the table or the sheet", async (t) => {
  const w = await start(t); let lost = 0;
  w.onLark = ({ table, kind }, run) => { if (table === T.inquiry && kind !== "search" && lost++ < 4) { run(); throw new Error("timed out"); } };
  w.sheet.fail = ({ path, method }, run) => { if (method === "POST" && path === "values_batch_update" && lost++ < 6) { run(); throw new Error("timed out"); } };
  const c = w.openCase(); await say(w, c, "KYC"); await w.pass(30 * MIN);
  await say(w, w.openCase({}, { createdAt: AT + MIN }), "KYC"); await w.pass(30 * MIN);
  assert.ok(lost > 2); assert.deepEqual([w.inquiryRow().KYC, lines(w).length], [2, 2]);
  lost = 0; await say(w, c, "Feedback"); await w.pass(30 * MIN);
  assert.deepEqual([w.inquiryRow().Feedback, w.inquiryRow().KYC, lines(w).map((l) => l[0])], [1, 1, ["Feedback", "KYC"]]); assert.deepEqual(await problems(w), []);
});
test("the profile server is down: the case is saved, the inquiry is counted later, once", async (t) => {
  const w = await start(t); w.serverDown = true; await say(w, w.openCase(), "KYC"); w.serverDown = false;
  const { sendOutbox } = await import("../functions/_lib/profile-server.js");
  await sendOutbox(w.env, { force: true }); await sendOutbox(w.env, { force: true }); await w.settle(); await batch(w);
  assert.equal(w.inquiryRow().KYC, 1); assert.equal([...w.kv.map.keys()].filter((key) => key.startsWith("profile-out:")).length, 0);
});
test("switch OFF: nothing is written; it needs the marked old cases first", async (t) => {
  const w = await world(t, { write: false }); w.player(); await say(w, w.openCase(), "KYC"); await w.pass(HOUR);
  assert.deepEqual([w.tables[T.inquiry]?.size || 0, w.sheet.calls.length, w.hub.all("SELECT COUNT(*) AS n FROM waiting")[0].n], [0, 0, 0]);
  await assert.rejects(w.hub.setSwitch({ name: "inquiries", on: true, by: "a" }), /--mark-old/);
});
test("turned OFF with work waiting: nothing is written until it is ON again; the claims switches do not matter", async (t) => {
  const w = await start(t); await say(w, w.openCase(), "KYC"); await w.hub.setSwitch({ name: "inquiries", on: false, by: "a" }); await w.pass(HOUR);
  assert.deepEqual([w.inquiryRow(), w.sheet.rows()], [null, []]);
  await w.hub.setSwitch({ name: "inquiries", on: true, by: "a" }); await batch(w);
  assert.equal(w.inquiryRow().KYC, 1); assert.ok((await w.hub.overview()).inquiries.catchUp); assert.equal(w.writes().length, 0);
});
test("two rows of a player in the table: listed, not written; after one is removed, 'Try again' writes it", async (t) => {
  const w = await start(t); const row = { Username: "player1", Brand: "RM", "Total Inquiries": 3 }; w.row(T.inquiry, row); const extra = w.row(T.inquiry, row);
  await say(w, w.openCase(), "KYC"); await batch(w);
  assert.deepEqual([await problems(w), w.tables[T.inquiry].get(extra).fields.KYC], [["inq:row:duplicate"], undefined]);
  w.tables[T.inquiry].delete(extra); await w.hub.book.resolve("inq:row:RM|player1", "retry");
  assert.deepEqual([await problems(w), w.inquiryRow().KYC], [[], 1]);
});
test("a row of the table that was removed by hand is made again, once", async (t) => {
  const w = await start(t); await say(w, w.openCase(), "KYC"); await batch(w); w.tables[T.inquiry].clear();
  await say(w, w.openCase({}, { createdAt: AT + MIN }), "Feedback"); await w.pass(20 * MIN);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.tables[T.inquiry].size], [2, 1]);
});

// ---- the sheet ----
test("row limit reached: the next tab is made once, with the header, without extra columns, and the admin is told", async (t) => {
  const w = await start(t, { tabRows: 3 }); let lost = false;
  for (let i = 0; i < 2; i++) await say(w, w.openCase({}, { createdAt: AT + i * MIN }), "KYC"); await batch(w);
  w.sheet.fail = ({ path }, run) => { if (path === "sheets_batch_update" && !lost) { lost = true; run(); throw new Error("timed out"); } };
  for (let i = 0; i < 2; i++) await say(w, w.openCase({}, { createdAt: AT + (9 + i) * MIN }), "Feedback"); await w.pass(20 * MIN);
  assert.equal(lost, true); assert.deepEqual(w.sheet.tabs.map((tab) => [tab.title, tab.columns]), [["Inquiry Log 1", 7], ["Inquiry Log 2", 7]]);
  assert.deepEqual([w.sheet.tabs[1].lines[0], lines(w).length, lines(w, "Inquiry Log 2").length], [HEADER, 2, 2]);
  assert.deepEqual(await problems(w), ["inq:tab:tab"]);
  const first = w.hub.all("SELECT case_id FROM inquiries ORDER BY id LIMIT 1")[0].case_id; await say(w, first, "OTP Failure"); await batch(w);
  assert.deepEqual([lines(w)[0][0], w.sheet.tabs.length], ["OTP failure", 2]);
});
test("the sheet grows when it is full, and rows somebody typed at the end are kept", async (t) => {
  const w = await start(t); w.sheet.tabs[0].rows = 3; w.sheet.tabs[0].lines[1] = ["", "", "", "my note"];
  for (let i = 0; i < 3; i++) await say(w, w.openCase({}, { createdAt: AT + i * MIN }), "KYC"); await batch(w);
  assert.deepEqual([w.sheet.rows()[0][3], w.sheet.tabs[0].rows, lines(w).length], ["my note", 5, 4]);
});
test("a sheet that was sorted by hand: the row is found by its Case ID; a row that is gone goes to the admin list", async (t) => {
  const w = await start(t), a = w.openCase({}, { createdAt: AT }), b = w.openCase({}, { createdAt: AT + MIN }); await say(w, a, "KYC"); await say(w, b, "Feedback"); await batch(w);
  const tab = w.sheet.tabs[0]; [tab.lines[1], tab.lines[2]] = [tab.lines[2], tab.lines[1]];
  await say(w, a, "Game Tips"); await batch(w); assert.deepEqual(lines(w), [["Feedback", 1, b], ["Game tips", 1, a]]);
  tab.lines.splice(1, 1); await say(w, b, "Game Tips"); await batch(w);
  assert.deepEqual([lines(w), await problems(w), w.inquiryRow()["Game tips"]], [[["Game tips", 1, a]], ["inq:sheet:sheet"], 2]);
});

// ---- the old rows and the old cases ----
const old = async (t, options) => {
  const w = await world(t, { write: false, ...options }); w.player(); w.player({ fields: { Username: "0123", Brand: "VS" } });
  w.sheet.old("2026-09-01", "month only", "RM", "player1", "Promotion question", 4);
  w.sheet.old("2026-12-27", "14:05", "RM", "player1", "TOP P&L"); w.sheet.old("2026-12-27", "14:05", "VS", "0123", "Game tips"); w.sheet.old("2026-12-27", "15:00", "RM", "player1", "KYC");
  w.sheet.old("2026-12-27", "16:00", "RM", "gone1", "KYC"); // no Player Profile row
  const zero = Object.fromEntries(INQUIRY_COLUMNS.map((name) => [name, 0]));
  w.row(T.inquiry, { Username: "player1", Brand: "RM", ...zero, "Promotion question": 4, "Internal bonus": 1, KYC: 1, "Total Inquiries": 6, "Last Inquiry": "KYC", "Last Inquiry Time": ms("2026-12-27T15:00:00") });
  w.row(T.inquiry, { Username: "0123", Brand: "VS", ...zero, "Game tips": 1, "Total Inquiries": 1, "Last Inquiry": "Game tips", "Last Inquiry Time": ms("2026-12-27T14:05:00") });
  while (!(await w.hub.copyStep()).done); // the copy of the two Player Profile tables
  return w;
};
const expected = { rows: 5, count: 8 };
test("import: the numbers are checked, a second run adds nothing, Lark is not changed", async (t) => {
  const w = await old(t), before = JSON.stringify(w.sheet.tabs[0].lines);
  const first = await script(w, "import", { expected });
  assert.deepEqual([first.rows, first.count, first.added, first.kept.rows, first.kept.count, first.same, first.asExpected, first.table.differs, first.table.missing], [5, 8, 5, 5, 8, true, true, 0, 0]);
  const second = await script(w, "import", { expected }); assert.deepEqual([second.added, second.kept.rows, second.kept.count], [0, 5, 8]);
  assert.equal(JSON.stringify(w.sheet.tabs[0].lines), before); assert.ok(w.sheet.calls.every((call) => call.method === "GET")); assert.ok(w.calls.every((call) => call.kind === "search"));
  assert.equal((await script(w, "import")).asExpected, false);
});
test("import: many parts, bad lines are named, and a line that changed since adds nothing", async (t) => {
  const w = await old(t); for (let i = 0; i < 6_000; i++) w.sheet.old("2026-11-02", "10:00", "RM", `many${i}`, "KYC"); w.sheet.tabs[0].rows = 6_100;
  w.sheet.tabs[0].lines[3_000][5] = "x"; const said = [];
  const first = await script(w, "import", { log: (line) => said.push(line) }); assert.deepEqual([first.kept.rows, first.bad], [6_004, ['"Inquiry Log 1" line 3001']]); assert.ok(said.some((line) => /line 3001/.test(line)));
  w.sheet.tabs[0].lines[2][4] = "Feedback"; const again = await script(w, "import"); assert.deepEqual([again.differs, again.kept.rows], [1, 6_004]);
});
test("old cases: found, missing, changed, several and without a username; the dry run writes nothing; --add counts all in one go", async (t) => {
  const w = await old(t); await script(w, "import");
  const found = w.openCase({ Inquiry: ["TOP P&L"] }, { createdAt: OLD }), missing = w.openCase({ Inquiry: ["Feedback"] }, { createdAt: ms("2026-12-26T11:00:00") });
  const changed = w.openCase({ Inquiry: ["OTP Failure"] }, { createdAt: ms("2026-12-27T15:00:40") }), fresh = w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-28T22:17:00") });
  w.openCase({ Inquiry: ["KYC"], Username: "stranger" }, { createdAt: OLD }); w.openCase({ Inquiry: ["KYC"], Username: "" }, { createdAt: OLD }); w.openCase({}, { createdAt: OLD }); w.openCase({ Inquiry: ["KYC"], Brand: "AS" }, { createdAt: OLD });
  for (let i = 0; i < 2; i++) w.sheet.old("2026-12-20", "10:00", "VS", "0123", "KYC"); const several = w.openCase({ Inquiry: ["KYC"], Username: "0123", Brand: "VS" }, { createdAt: ms("2026-12-20T10:00:10") });
  w.sheet.tabs[0].rows = 210; await script(w, "import");
  const dry = await script(w, "check"); assert.deepEqual(dry.totals, { found: 1, known: 0, new: 1, missing: 1, changed: 1, edited: 0, several: 1, copy: 0, none: 1, skip: 2 }); assert.deepEqual([dry.added, dry.nameless], [2, 1]);
  assert.deepEqual(dry.listed.map((item) => [item.verdict, item.caseId]).sort(), [["changed", changed], ["missing", missing], ["several", several]].sort());
  assert.deepEqual([w.hub.all("SELECT COUNT(*) AS n FROM cases")[0].n, await problems(w)], [0, []]);
  await assert.rejects(script(w, "add"), /--mark-old/); await assert.rejects(script(w, "mark"), /not the same/);
  await script(w, "mark", { sheetIsRight: true }); assert.deepEqual((await problems(w)).sort(), ["inq:case:several", "inq:nameless:player"]);
  const writes = () => w.sheet.calls.filter((call) => call.method !== "GET").length + w.calls.filter((call) => call.kind !== "search").length; assert.equal(writes(), 0);
  assert.equal((await w.hub.switches()).inquiries, true, "marking turns the counting ON"); await batch(w); assert.equal(writes(), 0);
  await script(w, "add"); await batch(w);
  const row = w.inquiryRow(); assert.deepEqual([row["Total Inquiries"], row["Promotion question"], row["Internal bonus"], row.KYC, row.Feedback, row["OTP failure"], row["Last Inquiry"]], [8, 4, 1, 1, 1, 1, "KYC"]);
  assert.deepEqual(w.sheet.rows().slice(3).map((r) => [r[1], r[4], r[6]]).filter((r) => r[0] !== "10:00"), [["15:00", "OTP failure", null], ["16:00", "KYC", null], ["11:00", "Feedback", missing], ["22:17", "KYC", fresh]]);
  assert.equal((await w.hub.overview()).inquiries.catchUp, null); assert.equal((await script(w, "add")).added, 0); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 8);
  // "Fixed by hand" takes the case as counted; nothing is added.
  await w.hub.book.resolve(`inq:case:${several}`, "accept"); assert.equal((await script(w, "check")).totals.several, 0); await batch(w); assert.equal(w.counted("0123").length, 3);
  // An old case saved again without a change: nothing changes. With a change: the old row is corrected.
  const lineCount = w.sheet.rows().length; await say(w, found, "TOP P&L"); await batch(w); assert.deepEqual([w.sheet.rows()[1][4], w.inquiryRow()["Total Inquiries"]], ["TOP P&L", 8]);
  await say(w, found, "KYC"); await batch(w); assert.deepEqual([w.sheet.rows()[1], w.sheet.rows().length, w.inquiryRow().KYC, w.inquiryRow()["Internal bonus"]], [[46383, "14:05", "RM", "player1", "KYC", 1, null], lineCount, 2, undefined]);
});
test("a deleted old case lowers nothing, and an old case that nobody marked is compared when it is saved again", async (t) => {
  const w = await old(t); await script(w, "import"); await script(w, "mark"); await w.hub.setSwitch({ name: "inquiries", on: true, by: "a" });
  const c = w.openCase({ Inquiry: ["TOP P&L"] }, { createdAt: OLD }); await say(w, c, "TOP P&L"); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 6);
  await say(w, c, "Feedback"); await batch(w); assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow().Feedback], [6, 1]);
  w.tables[T.ca].clear(); await script(w, "add"); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 6);
});
test("a backup copy with other record IDs, or the new month's table with the same cases, never counts twice", async (t) => {
  const w = await old(t); await script(w, "import"); w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-29T10:00:05") }); w.openCase({ Inquiry: ["Feedback"] }, { createdAt: ms("2026-12-20T10:00:05") });
  for (const row of [...w.tables[T.ca].values()]) w.row("tblBackup001", row.fields, { createdAt: row.created_time });
  const tables = [T.ca, "tblBackup001"]; await script(w, "mark", { tables }); await w.hub.setSwitch({ name: "inquiries", on: true, by: "a" });
  assert.equal((await script(w, "add", { tables })).added, 2); const alone = await script(w, "add", { tables: ["tblBackup001"] }); assert.deepEqual([alone.added, alone.totals.copy], [0, 2]);
  await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 8);
});
test("--mark-old refuses without a dry run of the last 60 minutes, shows its numbers and needs YES", async (t) => {
  const w = await old(t); await only(w, "import"); w.openCase({ Inquiry: ["TOP P&L"] }, { createdAt: OLD }); const shown = [], log = (text) => shown.push(text);
  const nothing = async () => assert.deepEqual([(await w.hub.switches()).inquiries, await w.hubStorage.get("inquiriesReady"), w.hub.all("SELECT COUNT(*) AS n FROM cases")[0].n], [false, undefined, 0]);
  await assert.rejects(only(w, "mark"), /no dry run in the last 60 minutes/);
  await only(w, "check"); w.offset += 61 * MIN; await assert.rejects(only(w, "mark"), /no dry run in the last 60 minutes/);
  await only(w, "check"); await assert.rejects(only(w, "mark", { tables: ["tblOther0001"] }), /other tables/);
  for (const answer of ["", "yes", "no"]) await assert.rejects(only(w, "mark", { log, question: async () => answer }), /Not confirmed/);
  await nothing(); assert.match(shown.join("\n"), /1  already in the old data/); assert.match(shown.join("\n"), /the same numbers/); assert.ok(!shown.join("\n").includes("player1"));
  w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-29T10:00:05") }); shown.length = 0;
  await only(w, "mark", { log, question: async () => { await nothing(); return "YES"; } }); assert.match(shown.join("\n"), /CHANGED since the dry run/);
  assert.equal((await w.hub.switches()).inquiries, true);
});
test("--mark-old that stops at any request turns nothing ON; run again and --add gives the same totals, also when a case changed in between", async (t) => {
  const day = async (stopAt) => {
    const w = await old(t); await only(w, "import"); let n = 0;
    const found = w.openCase({ Inquiry: ["TOP P&L"] }, { createdAt: OLD }); w.openCase({ Inquiry: ["Feedback"] }, { createdAt: ms("2026-12-26T11:00:00") }); w.openCase({ Inquiry: ["KYC"], Username: "" }, { createdAt: OLD });
    w.openCase({ Inquiry: ["Game Tips"], Username: "0123", Brand: "VS" }, { createdAt: ms("2026-12-27T14:05:10") }); w.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-29T10:00:05") });
    await only(w, "check");
    const counting = { fetcher: async (...args) => { if (++n >= stopAt) throw new TypeError("cable out"); return fetch(...args); } };
    if (stopAt < Infinity) {
      await assert.rejects(only(w, "mark", counting), /no answer/); assert.deepEqual([(await w.hub.switches()).inquiries, await w.hubStorage.get("inquiriesReady")], [false, undefined], `request ${stopAt}`);
    }
    await say(w, found, "KYC"); // changed before the counting is ON
    if (stopAt < Infinity) await only(w, "mark"); else await only(w, "mark", counting);
    await only(w, "add"); await batch(w); await only(w, "add"); await batch(w);
    return { requests: n, totals: [w.inquiryRow(), w.inquiryRow("0123"), w.sheet.rows().map((row) => row[4]).sort()] };
  };
  const whole = await day(Infinity); assert.ok(whole.requests > 7); assert.equal(whole.totals[0]["Total Inquiries"], 8);
  for (let stopAt = 1; stopAt <= whole.requests; stopAt++) assert.deepEqual((await day(stopAt)).totals, whole.totals, `request ${stopAt}`);
});
test("the table and the sheet differ: marking stops, unless the sheet is said to be right", async (t) => {
  const w = await old(t); [...w.tables[T.inquiry].values()][0].fields.KYC = 5; await script(w, "import");
  await assert.rejects(script(w, "mark"), /not the same/); await script(w, "mark", { sheetIsRight: true }); assert.equal(await w.hubStorage.get("inquiriesReady") !== undefined, true);
});
test("an inquiry changed while the switch was OFF is caught up by --add", async (t) => {
  const w = await start(t), c = w.openCase(); w.sheet.old("2026-09-01", "month only", "RM", "other", "KYC"); await script(w, "import");
  await say(w, c, "KYC"); await batch(w); await w.hub.setSwitch({ name: "inquiries", on: false, by: "a" }); await w.pass(MIN); await say(w, c, "Feedback"); await w.pass(MIN);
  await w.hub.setSwitch({ name: "inquiries", on: true, by: "a" }); assert.equal((await script(w, "add")).totals.edited, 1); await batch(w);
  assert.deepEqual([w.inquiryRow().KYC, w.inquiryRow().Feedback, lines(w).at(-1)], [undefined, 1, ["Feedback", 1, c]]);
});
