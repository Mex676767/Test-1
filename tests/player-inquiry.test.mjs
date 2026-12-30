// Player Inquiry: counting, the Lark table, the Lark Sheet, the old rows and the script. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { AT, HEADER, SECRET, T, world } from "./profile-world.mjs";
import { inquiriesOf, inquiryOf, INQUIRY_COLUMNS } from "../functions/_lib/inquiry-groups.js";
import { FIRST_NEW, weekOf } from "../profile-server/src/inquiries.js";
import { DAY_WRITES, IMPORT_WRITES, LINES_A_STEP, STEP_EVERY_MS } from "../profile-server/src/old-inquiries.js";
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
// The script waits for real minutes; here the time just goes by.
const pause = (w) => async (time) => { if (time >= 30_000) await w.pass(time); };
// As in the guide: a dry run before --add.
const script = async (w, mode, over = {}) => { if (mode === "add") await only(w, "check", over); return only(w, mode, { pause: pause(w), ...over }); };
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
test("username 0123 stays text in the sheet", async (t) => {
  const w = await start(t); w.player({ fields: { Username: "0123" } });
  await say(w, w.openCase({ Username: "0123" }), "KYC"); await batch(w);
  assert.equal(w.sheet.rows()[0][3], "0123");
  assert.equal(w.sheet.tabs[0].formats.get("0:2"), "yyyy/MM/dd");
});
test("Last Inquiry only moves forward", async (t) => {
  const w = await start(t), late = w.openCase({}, { createdAt: AT }), early = w.openCase({}, { createdAt: AT - HOUR });
  await say(w, late, "KYC"); await batch(w); await say(w, early, "Feedback"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Last Inquiry"], w.inquiryRow()["Last Inquiry Time"], w.inquiryRow()["Total Inquiries"]], ["KYC", AT, 2]);
});
test("deleted cases change nothing", async (t) => {
  const w = await start(t), c = w.openCase(); await say(w, c, "KYC"); await batch(w);
  w.tables[T.ca].delete(c); await batch(w); await script(w, "add"); await w.pass(10 * 24 * HOUR);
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
test("switch OFF: nothing is written; it needs a look at the sheet first", async (t) => {
  const w = await world(t, { write: false }); w.player(); await say(w, w.openCase(), "KYC"); await w.pass(HOUR);
  assert.deepEqual([w.tables[T.inquiry]?.size || 0, w.sheet.calls.length, w.hub.all("SELECT COUNT(*) AS n FROM waiting")[0].n], [0, 0, 0]);
  await assert.rejects(w.hub.setSwitch({ name: "inquiries", on: true, by: "a" }), /--add/);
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
  tab.lines.splice(1, 1); await say(w, b, "Game Tips"); await batch(w); await batch(w); // the whole tab is searched in every second batch at most
  assert.deepEqual([lines(w), await problems(w), w.inquiryRow()["Game tips"]], [[["Game tips", 1, a]], ["inq:sheet:sheet"], 2]);
});

// ---- go-live: new inquiries first ----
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
const copyAgain = async (w) => { for (let done = (await w.hub.copyStep({ restart: true })).done; !done;) ({ done } = await w.hub.copyStep()); };
const expected = { rows: 5, count: 8 };
const FRESH = ms("2026-12-29T10:00:05");
const lark = (w) => JSON.stringify([w.sheet.tabs.map((tab) => tab.lines), [...(w.tables[T.inquiry]?.values() || [])].map((row) => row.fields)]);
const writes = (w) => w.sheet.calls.filter((call) => call.method !== "GET").length + w.calls.filter((call) => call.kind !== "search").length;
const text = () => { const said = []; const log = (line) => said.push(String(line)); return { log, all: () => said.join("\n") }; };

test("--setup only looks: the old lines, the tab, the table; a wrong tab or header is refused", async (t) => {
  const w = await old(t), before = lark(w), out = text(), got = await script(w, "setup", { expected, log: out.log });
  assert.deepEqual([got.ready, got.lines, got.count, writes(w), lark(w) === before, (await w.hub.switches()).inquiries], [true, 5, 8, 0, true, false]);
  assert.match(out.all(), /EVERYTHING IS READY/); assert.ok(!out.all().includes("player1")); assert.equal((await script(w, "setup")).ready, false);
  w.sheet.tabs[0].lines[0][3] = "Name"; await assert.rejects(script(w, "setup"), /first row of the tab/); w.sheet.tabs[0].lines[0][3] = "Username";
  w.sheet.tabs[0].title = "Claim Log 1"; await assert.rejects(script(w, "setup"), /not "Inquiry Log 1"/);
  await only(w, "check"); await assert.rejects(only(w, "add"), /not "Inquiry Log 1"/); assert.deepEqual([(await w.hub.switches()).inquiries, writes(w)], [false, 0]);
});
test("dry run: rows, inquiries, what is left out and why, and the owner's own count; nothing is written", async (t) => {
  const w = await old(t), before = lark(w), out = text(), open = (over, at = FRESH) => w.openCase(over, { createdAt: at });
  open({ Inquiry: ["KYC", "TOP P&L"] }); open({ Inquiry: ["Feedback"], Username: "0123", Brand: "VS" }, ms("2026-12-28T22:17:00")); open({}); open({ Inquiry: ["No Inquiry"] }); open({ Inquiry: ["KYC"], Username: "" });
  open({ Inquiry: ["KYC"], Brand: "AS" }); open({ Inquiry: ["KYC"], Username: "stranger" }); open({ Inquiry: ["KYC"] }, ms("2026-12-28T22:16:59")); open({ Inquiry: ["KYC"] }, ms("2026-12-30T09:00:00"));
  const got = await only(w, "check", { log: out.log, owner: { until: ms("2026-12-29T21:30:00"), rows: 7, filled: 6, empty: 1 } });
  assert.deepEqual([got.rows, got.filled, got.inquiries, got.toAdd, got.already], [8, 7, 7, 4, 0]);
  assert.deepEqual(Object.fromEntries(Object.entries(got.left).filter(([, one]) => one.rows).map(([why, one]) => [why, one.rows])), { none: 1, not: 1, noName: 1, noTable: 1, skip: 1 });
  assert.deepEqual(got.owner, { rows: 7, filled: 6 }); assert.match(out.all(), /now\s+7 \/ 6 \/ 1\s+OK/); assert.match(out.all(), /left out: 1 rows, 1 inquiries: the player has no Player Profile row/);
  assert.deepEqual([writes(w), lark(w) === before, w.hub.all("SELECT COUNT(*) AS n FROM cases")[0].n, (await w.hub.switches()).inquiries, out.all().includes("stranger")], [0, true, 0, false, false]);
});
test("--add: refuses without a dry run of the last 60 minutes, needs YES; then ON, added below the old lines, on top of the table's totals, and all match", async (t) => {
  const w = await old(t), out = text(), a = w.openCase({ Inquiry: ["KYC", "TOP P&L"] }, { createdAt: FRESH }), b = w.openCase({ Inquiry: ["Feedback"], Username: "0123", Brand: "VS" }, { createdAt: FRESH + MIN }), empty = w.openCase({}, { createdAt: FRESH + 2 * MIN });
  await assert.rejects(only(w, "add"), /no dry run in the last 60 minutes/); await only(w, "check"); w.offset += 61 * MIN; await assert.rejects(only(w, "add"), /no dry run in the last 60 minutes/);
  await only(w, "check"); await assert.rejects(only(w, "add", { tables: ["tblOther0001"] }), /other tables/);
  for (const answer of ["", "yes", "no"]) await assert.rejects(only(w, "add", { question: async () => answer }), /Not confirmed/);
  assert.deepEqual([(await w.hub.switches()).inquiries, writes(w)], [false, 0]);
  const got = await script(w, "add", { log: out.log }); assert.deepEqual([got.added, got.match, got.matched, got.total, got.table.players, (await w.hub.switches()).inquiries], [3, true, 3, 3, 2, true]); assert.match(out.all(), /THEY MATCH/); assert.ok(!/player1|0123/.test(out.all()));
  const row = w.inquiryRow(); assert.deepEqual([row["Total Inquiries"], row["Promotion question"], row["Internal bonus"], row.KYC, row["Last Inquiry"], row["Last Inquiry Time"]], [8, 4, 2, 2, "KYC", FRESH]);
  assert.deepEqual([w.inquiryRow("0123", "VS")["Total Inquiries"], w.inquiryRow("0123", "VS")["Game tips"]], [2, 1]);
  assert.deepEqual(lines(w).slice(5), [["KYC", 1, a], ["TOP P&L", 1, a], ["Feedback", 1, b]]); assert.equal(w.sheet.rows()[7][3], "0123");
  const again = await script(w, "add"); assert.deepEqual([again.added, again.match, w.inquiryRow()["Total Inquiries"], lines(w).length], [0, true, 8, 8]);
  // The row without an inquiry: counted when the agent fills it in, once.
  await say(w, empty, "Game Tips"); await say(w, empty, "Game Tips"); await batch(w); const last = await script(w, "compare"); assert.deepEqual([last.match, last.total, w.inquiryRow()["Total Inquiries"]], [true, 4, 9]);
});
test("saved by an agent before, during and after --add: every case counts once", async (t) => {
  const w = await old(t), ids = Array.from({ length: 4 }, (_, i) => w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH + i * MIN })); let n = 0;
  await say(w, ids[0], "KYC"); // merged, but the counting is not ON yet
  await only(w, "check");
  await only(w, "add", { pause: pause(w), fetcher: async (url, options) => { const answer = await fetch(url, options); if (/inquirycases$/.test(url) && (await w.hub.switches()).inquiries && !n++) await say(w, ids[1], "Feedback"); if (/inquirygolive$/.test(url)) await say(w, ids[2], "KYC"); return answer; } });
  await say(w, ids[3], "KYC"); await say(w, w.openCase({}, { createdAt: Date.now() }), "KYC"); await batch(w);
  const got = await script(w, "compare"); assert.deepEqual([got.match, got.total, w.inquiryRow()["Total Inquiries"], w.inquiryRow().Feedback, w.inquiryRow().KYC], [true, 5, 11, 1, 5]);
});
test("--add that stops at any request: run again, and the totals are the same", async (t) => {
  const day = async (stopAt) => {
    const w = await old(t); let n = 0, off = false;
    const c = w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH }); w.openCase({ Inquiry: ["Feedback", "TOP P&L"] }, { createdAt: FRESH + MIN }); w.openCase({ Inquiry: ["Game Tips"], Username: "0123", Brand: "VS" }, { createdAt: FRESH });
    w.openCase({ Inquiry: ["OTP Failure"] }, { createdAt: ms("2026-12-27T15:00:10"), modifiedAt: FRESH });
    await only(w, "check"); const fetcher = async (...args) => { if (++n === stopAt) off = true; if (off) throw new TypeError("cable out"); return fetch(...args); };
    if (stopAt < Infinity) await assert.rejects(only(w, "add", { fetcher, pause: pause(w) }), /no answer/); else await only(w, "add", { fetcher, pause: pause(w) });
    await batch(w); if (stopAt < Infinity) await script(w, "add");
    await say(w, c, "Feedback"); await batch(w); await w.oldIn(); await batch(w);
    return { requests: n, totals: [w.inquiryRow(), w.inquiryRow("0123", "VS"), w.sheet.rows().map((row) => row[4]).sort()] };
  };
  const whole = await day(Infinity); assert.ok(whole.requests > 10); assert.equal(whole.totals[0]["Total Inquiries"], 9);
  for (let stopAt = 1; stopAt <= whole.requests; stopAt++) assert.deepEqual((await day(stopAt)).totals, whole.totals, `request ${stopAt}`);
});
test("--compare finds what is not the same: a line that is gone, another inquiry, a wrong total; an undone or deleted case is not an error", async (t) => {
  const w = await old(t), ids = ["KYC", "Feedback", "Game Tips", "OTP Failure"].map((name, i) => w.openCase({ Inquiry: [name] }, { createdAt: FRESH + i * MIN })); await script(w, "add");
  w.tables[T.ca].delete(ids[3]); const fine = await script(w, "compare"); assert.deepEqual([fine.match, fine.matched, fine.more], [true, 3, 1]);
  w.sheet.tabs[0].lines[6] = []; w.sheet.tabs[0].lines[7][4] = "KYC"; [...w.tables[T.inquiry].values()][0].fields.KYC = 1;
  const got = await script(w, "compare"); assert.deepEqual([got.match, got.missing.map((one) => one.caseId), got.different.map((one) => one.caseId), got.table.differs.length], [false, [ids[0]], [ids[1]], 1]);
});
test("many new players at once: the table is read once, not once for each; new rows come in parts, and all match", async (t) => {
  const w = await old(t); for (let i = 0; i < 130; i++) { w.player({ fields: { Username: `many${i}` } }); w.openCase({ Inquiry: ["KYC"], Username: `many${i}` }, { createdAt: FRESH + i * 1_000 }); if (i < 5) w.row(T.inquiry, { Username: `many${i}`, Brand: "RM", KYC: 10, "Total Inquiries": 10 }); }
  await copyAgain(w); w.calls.length = 0; const got = await script(w, "add");
  assert.deepEqual([got.match, got.table.players, w.inquiryRow("many3").KYC, w.inquiryRow("many100").KYC], [true, 130, 11, 1]);
  assert.ok(w.calls.filter((call) => call.table === T.inquiry && call.kind === "search").length < 40); assert.equal(w.calls.filter((call) => call.table === T.inquiry && call.kind === "createMany").length, 2);
});

test("Lark refuses: at most 50 calls in one alarm, and the sheet still gets its lines; one bad row is found and the others go through", async (t) => {
  const w = await start(t); for (let i = 0; i < 300; i++) { w.player({ fields: { Username: `many${i}` } }); if (i < 290) w.row(T.inquiry, { Username: `many${i}`, Brand: "RM" }); } await copyAgain(w);
  const all = async (at, name) => { for (let i = 0; i < 300; i++) await say(w, w.openCase({ Username: `many${i}` }, { createdAt: at + i * 1_000 }), name); };
  await all(AT, "KYC"); await batch(w); await batch(w); assert.deepEqual([w.inquiryRow("many299").KYC, w.inquiryRow("many0").KYC, lines(w).length], [1, 1, 300]);
  // A column was renamed: every write is refused, for an hour.
  w.onLark = ({ table, kind }) => (table === T.inquiry && kind !== "search" ? new Response(JSON.stringify({ code: 1254045, msg: "FieldNameNotFound" })) : null);
  await all(AT + HOUR, "Feedback"); await w.pass(HOUR); assert.equal(lines(w).length, 600); assert.deepEqual(await problems(w), ["inq:table:failed"]); assert.ok(w.mostCalls <= 50);
  w.onLark = null; await batch(w); await batch(w); assert.deepEqual([w.inquiryRow("many299").Feedback, await problems(w)], [1, []]);
  // One row was removed by hand.
  const [gone] = [...w.tables[T.inquiry].values()].filter((row) => row.fields.Username === "many150"); w.tables[T.inquiry].delete(gone.record_id);
  await all(AT + 2 * HOUR, "KYC"); for (let i = 0; i < 4; i++) await batch(w); assert.deepEqual([w.inquiryRow("many299").KYC, w.inquiryRow("many150").KYC, await problems(w)], [2, 2, []]);
});
test("Lark refuses the new row of one player: the others get theirs, and that one stays on the admin's list", async (t) => {
  const w = await start(t); for (let i = 0; i < 60; i++) { w.player({ fields: { Username: `many${i}` } }); await say(w, w.openCase({ Username: `many${i}` }, { createdAt: AT + i * 1_000 }), "KYC"); }
  w.onLark = ({ table, kind, body }) => (table === T.inquiry && kind === "createMany" && body.records.some(({ fields }) => fields.Username === "many0") ? new Response(JSON.stringify({ code: 1254060, msg: "TextFieldConvFail" })) : null);
  for (let i = 0; i < 6; i++) await batch(w); assert.deepEqual([w.tables[T.inquiry].size, w.inquiryRow("many0"), await problems(w)], [59, null, ["inq:table:failed"]]);
  w.onLark = null; await batch(w); assert.deepEqual([w.tables[T.inquiry].size, w.inquiryRow("many0").KYC, await problems(w)], [60, 1, []]);
});
test("a case is changed while --compare is reading: it reads once more, and they match", async (t) => {
  const w = await old(t), c = w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH }); await script(w, "add"); await w.pass(HOUR); let n = 0;
  const got = await script(w, "compare", { fetcher: async (url, options) => { const answer = await fetch(url, options); if (/inquirycases$/.test(url) && !n++) { await say(w, c, "Feedback"); await batch(w); } return answer; } });
  assert.deepEqual([got.match, got.fresh.rows, n], [true, 0, 2]);
});
test("--compare while agents work: a case of the last minutes is not a mistake, and --add does not wait for the last of them", async (t) => {
  const w = await old(t); w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH }); let busy = true;
  const work = async (time) => { for (let left = time; left > 0; left -= 2 * MIN) { if (busy && time >= 30_000) { await say(w, w.openCase({}, { createdAt: Date.now() }), "Feedback"); } await w.pass(Math.min(left, 2 * MIN)); } };
  const got = await script(w, "add", { pause: work }); assert.equal(got.match, true);
  await say(w, w.openCase({}, { createdAt: Date.now() }), "KYC"); const now = await script(w, "compare"); assert.equal(now.match, true); assert.ok(now.fresh.rows > 0);
  busy = false; await w.pass(15 * MIN); const last = await script(w, "compare"); assert.deepEqual([last.match, last.fresh.rows, last.missing.length], [true, 0, 0]);
});
test("--compare never says MATCH when the table has no row, two rows or a refused row for a player", async (t) => {
  const refused = await old(t); refused.player({ fields: { Username: "newone" } }); await copyAgain(refused); refused.openCase({ Inquiry: ["KYC"], Username: "newone" }, { createdAt: FRESH });
  refused.onLark = ({ table, kind }) => (table === T.inquiry && kind === "createMany" ? new Response(JSON.stringify({ code: 1254045, msg: "FieldNameNotFound" })) : null);
  assert.equal((await script(refused, "add")).match, false); refused.onLark = null; await batch(refused); assert.equal((await script(refused, "compare")).match, true);
});
test("--compare: a row that was removed by hand, and two rows for one player", async (t) => {
  const w = await old(t); w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH }); await script(w, "add"); const [first] = [...w.tables[T.inquiry].values()]; w.tables[T.inquiry].delete(first.record_id);
  const gone = await script(w, "compare"); assert.deepEqual([gone.match, gone.table.gone.length], [false, 1]);
  await say(w, w.openCase({}, { createdAt: AT }), "KYC"); await batch(w); await batch(w); await w.pass(10 * MIN); assert.equal((await script(w, "compare")).match, true);
  w.player({ fields: { Username: "two" } }); await copyAgain(w); for (let i = 0; i < 2; i++) w.row(T.inquiry, { Username: "two", Brand: "RM" }); await say(w, w.openCase({ Username: "two" }, { createdAt: AT }), "KYC"); await batch(w); await w.pass(10 * MIN);
  const twice = await script(w, "compare"); assert.deepEqual([twice.match, twice.table.twice], [false, 1]);
});
test("the sheet's answer was lost and the case is changed before the next try: one line, with the new inquiry", async (t) => {
  const w = await start(t), c = w.openCase(); let lost = 0; await say(w, c, "KYC");
  const answer = w.sheet.answer; w.sheet.answer = function (path, method, body) { const out = answer.call(this, path, method, body); if (/^values_batch_update/.test(path) && lost) { lost -= 1; throw new Error("timed out"); } return out; };
  lost = 1; await batch(w); assert.equal(lost, 0); await say(w, c, "Feedback"); await batch(w); assert.deepEqual(lines(w), [["Feedback", 1, c]]);
  // The same with a correction.
  await say(w, c, "Game Tips"); lost = 1; await batch(w); assert.equal(lost, 0); await say(w, c, "OTP Failure"); await batch(w); assert.deepEqual([lines(w), await problems(w)], [[["OTP failure", 1, c]], []]);
  // Two inquiries on one case never take each other's line.
  const d = w.openCase({}, { createdAt: AT + MIN }); await say(w, d, ["KYC", "Feedback"]); lost = 1; await batch(w); await say(w, d, ["Feedback", "Game Tips"]); await batch(w); await batch(w);
  assert.deepEqual(lines(w).filter((line) => line[1]).map((line) => line[0]).sort(), ["Feedback", "Game tips", "OTP failure"]);
});
test("the first claim of a player: the inquiry waits until the claim has added the Player Profile row", async (t) => {
  const w = await world(t, { inquiries: true }); w.inPnl({ Username: "newone" }); const c = w.openCase({ Username: "newone" }, { createdAt: AT }); let fail = 30;
  w.onLark = ({ table, kind }) => { if (table === T.ZYRA && kind === "create" && fail-- > 0) return new Response(JSON.stringify({ code: 1255040, msg: "internal server error" }), { status: 500 }); return null; };
  await w.save(c); await w.settle(); await w.pass(20 * MIN); assert.deepEqual([w.counted("newone"), w.profiles().length], [[], 0]);
  fail = 0; await w.pass(3 * HOUR); assert.deepEqual([w.counted("newone"), w.profiles().length, w.inquiryRow("newone")["Internal bonus"]], [["Grace Period:1"], 1, 1]); assert.deepEqual(await problems(w), []);
  // No claim and no row: still nothing is stored, and nothing waits.
  await say(w, w.openCase({ Username: "nobody" }, { createdAt: AT }), "KYC"); await batch(w); assert.equal((await w.hub.book.status()).waiting, 0);
});
test("the tab was sorted by hand: a correction is searched for, but new lines are never held back for it", async (t) => {
  const w = await start(t), ids = []; for (let i = 0; i < 4; i++) { ids.push(w.openCase({}, { createdAt: AT + i * MIN })); await say(w, ids[i], "KYC"); } await batch(w);
  const tab = w.sheet.tabs[0]; tab.rows = 110_000; tab.lines = [tab.lines[0], ...tab.lines.slice(1).reverse()];
  await say(w, ids[0], "Feedback"); await batch(w); assert.deepEqual(lines(w).at(-1), ["Feedback", 1, ids[0]]);
  await say(w, ids[1], "Feedback"); await say(w, w.openCase({}, { createdAt: AT + 9 * MIN }), "Game Tips"); await batch(w); assert.equal(lines(w).at(-1)[0], "Game tips"); await batch(w); assert.equal(lines(w)[2][0], "Feedback");
  assert.ok(w.mostCalls <= 50); assert.deepEqual(await problems(w), []);
});

// ---- the old rows, one small step after the other ----
// `live`: the new cases are in, the old rows still wait (w.oldIn() or go() lets them in).
const live = async (t, options, before = () => {}) => { const w = await old(t, options); await before(w); w.oldHeld = true; await script(w, "add"); return w; };
const go = async (w) => { w.oldHeld = false; await w.hub.plan(); };
const saved = (w) => w.hub.all(`SELECT COUNT(*) AS n FROM inquiries WHERE id < ${FIRST_NEW}`)[0].n;
const to = (w, time) => w.pass((((time - Date.now()) % (24 * HOUR)) + 24 * HOUR) % (24 * HOUR));
const manyLines = (w) => { for (let i = 0; i < 6_000; i++) w.sheet.old("2026-11-02", "10:00", "RM", `many${i % 700}`, "KYC"); w.sheet.tabs[0].rows = 6_100; w.sheet.tabs[0].lines[3_000][5] = "x"; };
const manyIn = async (w) => { assert.deepEqual([saved(w), w.hub.all("SELECT SUM(count) AS n FROM inquiries WHERE id < ?", FIRST_NEW)[0].n, await problems(w)], [6_004, 8 + 5_999, ["inq:old:old"]]); assert.match((await w.hub.overview()).problems[0].reason, /line 3001/); };
test("the old rows come in by themselves right after --add, at any hour; Lark is only read, the totals stay, and nothing starts before --add", async (t) => {
  const w = await old(t); await w.hub.inquiriesGoLive({ by: "a" }); await w.pass(24 * HOUR); assert.equal(saved(w), 0);
  const before = lark(w); await to(w, 4 * HOUR); await script(w, "add"); // noon in Malaysia
  assert.ok((await w.oldIn()) < 10 * MIN); assert.deepEqual([saved(w), lark(w) === before], [5, true]);
  assert.deepEqual((await w.hub.book.status()).old.done, true); assert.deepEqual(await problems(w), []);
  await say(w, w.openCase(), "KYC"); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 7); assert.equal((await script(w, "compare")).match, true);
});
test("500 old lines a step with 20 seconds between; an agent's inquiry meanwhile is counted and written as always; a restart in the middle adds nothing twice", async (t) => {
  const w = await old(t); manyLines(w); w.oldHeld = true; await script(w, "add"); const steps = [];
  const watch = () => { const { book } = w.hub, step = book.oldStep; book.oldStep = async function () { const had = saved(w), at = Date.now(); await step.call(this); steps.push([at, saved(w) - had]); }; };
  watch(); await go(w); await w.pass(70_000); const had = saved(w); assert.ok(had >= 1_000 && had < 6_004, String(had));
  await say(w, w.openCase(), "KYC"); w.restart(); watch(); await w.settle(); await batch(w); assert.equal(w.inquiryRow().KYC, 2); assert.equal(lines(w).at(-1)[0], "KYC"); assert.equal(w.hub.book.done, false);
  const took = await w.oldIn(); assert.ok(took < 30 * MIN, String(took)); await batch(w); await manyIn(w);
  assert.ok(steps.every(([at, n], i) => n <= LINES_A_STEP && (!i || at - steps[i - 1][0] >= STEP_EVERY_MS - 1_000)), JSON.stringify(steps)); assert.equal((await script(w, "compare")).match, true);
});
test("the version before waited for 04:00: after the deploy the old rows begin at the first sign of life, whatever time or alarm was kept", async (t) => {
  for (const at of [undefined, 1]) {
    const w = await live(t); const four = Math.ceil(Date.now() / (24 * HOUR)) * 24 * HOUR + 20 * HOUR;
    if (at) await w.hub.book.keep({ at: four }); await w.hubStorage.setAlarm(four); w.oldHeld = false;
    w.restart(); await w.settle(); assert.ok(w.hubStorage.alarmAt <= Date.now() + 1_000); await w.pass(2_000); assert.equal(saved(w), 5); assert.ok((await w.oldIn()) < 10 * MIN); assert.equal((await script(w, "compare")).match, true);
  }
  // Not ON yet, or --add did not run to its end: a start changes nothing.
  const w = await old(t); await w.hubStorage.setAlarm(5e12); w.restart(); await w.settle(); assert.equal(w.hubStorage.alarmAt, 5e12);
  await w.hub.inquiriesGoLive({ by: "a" }); await w.hubStorage.setAlarm(5e12); w.restart(); await w.settle(); assert.equal(w.hubStorage.alarmAt, 5e12); assert.equal(saved(w), 0);
});
test("the safety limits of a day: the old rows stop, also over a restart, go on at 08:00, and nothing is there twice", async (t) => {
  const w = await old(t); manyLines(w); w.oldHeld = true; await script(w, "add"); await to(w, 4 * HOUR); await w.hub.book.load();
  const day = Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR; await w.hub.book.keep({ day, night: IMPORT_WRITES - 1_600 - 2.5 * LINES_A_STEP }); await go(w);
  await w.pass(3 * HOUR); const had = saved(w); assert.ok(had > 0 && had <= 3 * LINES_A_STEP, String(had)); w.restart(); await w.settle(); await w.pass(3 * HOUR); assert.equal(saved(w), had); assert.equal((await w.hub.book.load()).at, day + 24 * HOUR);
  await to(w, 0); await w.pass(HOUR); assert.equal(w.hub.book.done, true); await manyIn(w);
  const busy = await live(t); await to(busy, 4 * HOUR); await busy.hubStorage.put("used", { day: new Date(Date.now()).toISOString().slice(0, 10), read: 0, written: DAY_WRITES + 1 });
  await go(busy); await busy.pass(10 * HOUR); assert.equal(saved(busy), 0); await to(busy, 0); await busy.pass(HOUR); assert.equal(saved(busy), 5);
});
test("an old case that is saved again waits for the old rows, then: the same = nothing, changed = the old line is corrected, not there = added; never twice", async (t) => {
  let ids; const w = await live(t, {}, (one) => {
    ids = { found: one.openCase({ Inquiry: ["TOP P&L"] }, { createdAt: OLD }), changed: one.openCase({ Inquiry: ["KYC"] }, { createdAt: ms("2026-12-27T15:00:40") }), other: one.openCase({ Inquiry: ["Game Tips"], Username: "0123", Brand: "VS" }, { createdAt: ms("2026-12-27T14:05:10") }), late: one.openCase({ Inquiry: ["OTP Failure"] }, { createdAt: ms("2026-12-28T20:00:10"), modifiedAt: FRESH }) };
  });
  await say(w, ids.found, "TOP P&L"); await say(w, ids.changed, "Feedback"); await batch(w); await say(w, ids.changed, "Withdrawal limit"); await batch(w);
  assert.deepEqual([w.inquiryRow()["Total Inquiries"], lines(w).length, (await w.hub.book.status()).held], [6, 5, 3]);
  await w.oldIn(); await batch(w); await batch(w);
  const row = w.inquiryRow(); assert.deepEqual([row["Total Inquiries"], row["Withdrawal limit"], row.KYC, row["Internal bonus"], row["OTP failure"], (await w.hub.book.status()).held], [7, 1, undefined, 1, 1, 0]);
  assert.deepEqual(w.sheet.rows().map((line) => [line[1], line[4], line[6]]), [["month only", "Promotion question", null], ["14:05", "TOP P&L", null], ["14:05", "Game tips", null], ["15:00", "Withdrawal limit", null], ["16:00", "KYC", null], ["20:00", "OTP failure", ids.late]]);
  await say(w, ids.other, "KYC"); await say(w, ids.found, "KYC"); await batch(w); await script(w, "add"); assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow().KYC, w.inquiryRow("0123", "VS")["Total Inquiries"], lines(w).length], [7, 1, 1, 6]);
});
test("old cases where more than one old line fits go to the admin list; 'Fixed by hand' adds nothing", async (t) => {
  let c; const w = await live(t, {}, (one) => { for (let i = 0; i < 2; i++) one.sheet.old("2026-12-20", "10:00", "VS", "0123", "KYC"); [...one.tables[T.inquiry].values()][1].fields.KYC = 2; [...one.tables[T.inquiry].values()][1].fields["Total Inquiries"] = 3; c = one.openCase({ Inquiry: ["KYC"], Username: "0123", Brand: "VS" }, { createdAt: ms("2026-12-20T10:00:10"), modifiedAt: FRESH }); });
  await w.oldIn(); await batch(w); assert.deepEqual(await problems(w), ["inq:case:several"]);
  await w.hub.book.resolve(`inq:case:${c}`, "accept"); await batch(w); assert.deepEqual([await problems(w), w.counted("0123").length, w.inquiryRow("0123", "VS")["Total Inquiries"]], [[], 3, 3]);
});
test("the sheet is changed while the old rows come in: a corrected line is taken over; a sorted sheet stops it until it is in order again", async (t) => {
  const w = await live(t, {}, (one) => { one.openCase({ Inquiry: ["Feedback"] }, { createdAt: FRESH }); }); const tab = w.sheet.tabs[0];
  await go(w); await w.pass(2_000); assert.equal(saved(w), 5); tab.lines[4][4] = "OTP failure";
  const [first] = tab.lines.splice(6, 1); tab.lines.splice(3, 0, first); await w.pass(2 * HOUR); assert.equal(w.hub.book.done, false); assert.deepEqual(await problems(w), ["inq:old:old"]); assert.match((await w.hub.book.status()).old.stopped, /Case ID/);
  tab.lines.splice(3, 1); tab.lines.push(first); await w.oldIn(); assert.deepEqual([saved(w), w.hub.all("SELECT inquiry FROM inquiries WHERE id = 5")[0].inquiry], [5, "OTP failure"]);
  // The table says KYC for it, the sheet OTP failure: the table keeps its number until the admin decides.
  assert.deepEqual([await problems(w), w.inquiryRow().KYC, w.inquiryRow()["Total Inquiries"]], [["inq:old:old"], 1, 7]);
  await say(w, w.openCase(), "Feedback"); await batch(w); assert.deepEqual([w.inquiryRow().KYC, w.inquiryRow().Feedback, w.inquiryRow()["OTP failure"], w.inquiryRow()["Total Inquiries"]], [1, 2, undefined, 8]);
  await w.hub.book.resolve("inq:old:differs", "accept"); await batch(w); assert.deepEqual([w.inquiryRow().KYC, w.inquiryRow()["OTP failure"], w.inquiryRow()["Total Inquiries"], await problems(w)], [undefined, 1, 8, []]);
});
test("the table and the old lines differ for a player without a new inquiry: the table keeps its number, also at the next inquiry", async (t) => {
  const w = await live(t, {}, (one) => { const { fields } = [...one.tables[T.inquiry].values()][1]; fields["Game tips"] = 4; fields["Total Inquiries"] = 4; });
  await w.oldIn(); assert.match((await w.hub.overview()).problems[0].reason, /^For 1 players/); await say(w, w.openCase({ Username: "0123", Brand: "VS" }), "KYC"); await batch(w);
  assert.deepEqual([w.inquiryRow("0123", "VS")["Game tips"], w.inquiryRow("0123", "VS")["Total Inquiries"]], [4, 5]); assert.equal((await script(w, "compare")).match, true);
});
test("a player with old lines but no row in the table: the row begins with the new one, and has all when the old ones are in", async (t) => {
  let lost = 0; const w = await live(t, {}, (one) => { one.player({ fields: { Username: "gone1" } }); one.openCase({ Inquiry: ["Feedback"], Username: "gone1" }, { createdAt: FRESH });
    one.onLark = ({ table, kind }, run) => { if (table === T.inquiry && kind === "createMany" && !lost++) { run(); throw new Error("timed out"); } }; return copyAgain(one); });
  assert.equal(lost, 1); assert.deepEqual([w.inquiryRow("gone1")["Total Inquiries"], w.inquiryRow("gone1").Feedback], [1, 1]);
  await w.oldIn(); await batch(w); assert.deepEqual([w.inquiryRow("gone1")["Total Inquiries"], w.inquiryRow("gone1").KYC, await problems(w)], [2, 1, []]); assert.equal((await script(w, "compare")).match, true);
});
test("the last steps of the old rows: an old page mark, a sheet that changed four times, and a restart just before the end do not stop them for good", async (t) => {
  const w = await live(t, {}, (one) => { one.openCase({ Inquiry: ["Feedback"] }, { createdAt: FRESH }); one.player({ fields: { Username: "gone1" } }); one.openCase({ Inquiry: ["Feedback"], Username: "gone1" }, { createdAt: FRESH }); return copyAgain(one); });
  await go(w); await w.hub.book.load(); const { book } = w.hub, real = book.old_check; let changes = 5;
  book.old_check = function () { if (this.kept.next > this.kept.end && changes-- > 0) this.kept.changed = 1; return real.call(this); };
  const page = book.table.page; let refuse = true, asked = 0; book.table.page = async (token) => { asked += 1; if (token === "old") throw new Error("InvalidPageToken"); const got = await page.call(book.table, token); return refuse && !token ? { ...got, next: "old" } : got; };
  await w.pass(3.5 * HOUR); assert.deepEqual([book.done, book.kept.phase], [false, "table"]); assert.ok(asked > 1); refuse = false;
  const after = book.afterOld; book.afterOld = async () => { throw new Error("restart"); }; await w.pass(24 * HOUR); assert.equal(book.done, true); assert.equal(w.inquiryRow("gone1")["Total Inquiries"], 1);
  book.afterOld = after; w.restart(); await w.hub.plan(); await w.pass(25 * HOUR); assert.equal(w.inquiryRow("gone1")["Total Inquiries"], 2); assert.equal((await w.hub.book.load()).after, false); assert.equal((await script(w, "compare")).match, true);
});
test("an old case saved just before --add and again after it: the last inquiry counts", async (t) => {
  let c; const w = await old(t); c = w.openCase({}, { createdAt: ms("2026-12-28T20:00:10") }); await w.hub.inquiriesGoLive({ by: "a" });
  await say(w, c, "Feedback"); await script(w, "add", { pause: async () => {} }).catch(() => {}); await say(w, c, "OTP Failure"); await batch(w); await w.oldIn(); await batch(w); await batch(w);
  assert.deepEqual([w.inquiryRow()["OTP failure"], w.inquiryRow().Feedback], [1, undefined]);
});
test("a row removed by hand while the old rows come in: made again with everything it had", async (t) => {
  const w = await live(t, {}, (one) => { one.openCase({ Inquiry: ["Feedback"] }, { createdAt: FRESH }); }); const [id] = [...w.tables[T.inquiry].keys()]; w.tables[T.inquiry].delete(id);
  await say(w, w.openCase(), "KYC"); await w.pass(20 * MIN); assert.deepEqual([w.inquiryRow()["Total Inquiries"], w.inquiryRow().KYC], [8, 2]); await w.oldIn(); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 8);
});
test("a backup copy with other record IDs, or the new month's table with the same cases, never counts twice", async (t) => {
  const w = await old(t); w.openCase({ Inquiry: ["KYC"] }, { createdAt: FRESH }); w.openCase({ Inquiry: ["Feedback"] }, { createdAt: ms("2026-12-20T10:00:05"), modifiedAt: FRESH });
  for (const row of [...w.tables[T.ca].values()]) w.row("tblBackup001", row.fields, { createdAt: row.created_time, modifiedAt: row.last_modified_time });
  const tables = [T.ca, "tblBackup001"], first = await script(w, "add", { tables }); assert.deepEqual([first.added, first.match], [1, true]); await w.oldIn(); await batch(w);
  const alone = await script(w, "add", { tables: ["tblBackup001"] }); assert.deepEqual([alone.added, alone.result.left.copy.rows], [0, 1]); await batch(w); assert.equal(w.inquiryRow()["Total Inquiries"], 8);
});
test("an inquiry changed while the switch was OFF is caught up by --add", async (t) => {
  const w = await start(t), c = w.openCase(); await w.hub.inquiriesGoLive({ by: "a" }); await say(w, c, "KYC"); await batch(w);
  await w.hub.setSwitch({ name: "inquiries", on: false, by: "a" }); await w.pass(MIN); w.offset += MIN; await say(w, c, "Feedback"); await w.pass(MIN);
  const got = await script(w, "add"); assert.deepEqual([got.changed, got.match, w.inquiryRow().KYC, w.inquiryRow().Feedback, lines(w).at(-1)], [1, true, undefined, 1, ["Feedback", 1, c]]);
});
test("the alarm was lost (the free daily limit was used up): the next save starts everything again", async (t) => {
  const w = await start(t); await say(w, w.openCase(), "KYC"); w.hubStorage.alarmAt = null; await w.pass(HOUR); assert.equal(w.inquiryRow(), null);
  await say(w, w.openCase({}, { createdAt: AT + MIN }), "KYC"); await batch(w); assert.equal(w.inquiryRow().KYC, 2);
});
test("the setting may be the whole link of the sheet", async () => {
  const { inquirySheet } = await import("../profile-server/src/lark-inquiry.js"), asked = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response(JSON.stringify(String(url).includes("tenant") ? { code: 0, tenant_access_token: "t", expire: 7200 } : { code: 0, data: { sheets: [] } })); };
  try { for (const LARK_SHEET_INQUIRY_TOKEN of ["https://x.sg.larksuite.com/sheets/shtAbc123?sheet=q", " shtAbc123 "]) await inquirySheet({ LARK_APP_ID: "a", LARK_APP_SECRET: "b", LARK_BASE_APP_TOKEN: "c", LARK_SHEET_INQUIRY_TOKEN }).tabs(); } finally { globalThis.fetch = real; }
  assert.deepEqual(asked.filter((url) => url.includes("/sheets/")).map((url) => url.split("/spreadsheets/")[1]), ["shtAbc123/metainfo", "shtAbc123/metainfo"]);
});
