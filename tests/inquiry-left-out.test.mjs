// scripts/inquiry-left-out.mjs: players who got a Player Profile row after the old inquiry history was copied. The real Worker's
// code on a fake Lark; made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SECRET, T, world } from "./profile-world.mjs";
import { createdOn, FROM, INQUIRY_TABLE, inquiryLeftOut, LEFT_OUT_MONTHS, sum, TIMES } from "../scripts/inquiry-left-out.mjs";
import { initEnv } from "../functions/_lib/lark.js";

const ms = (text) => Date.parse(`${text}+08:00`), LATE = ms("2026-12-29T15:00:00");
const JUNE = "tblJune00001", OCT = "tblOctober01", NOV = "tblNovember1";
const ON = "Created on", COPIED = ms("2026-12-02T09:00:00"); // the minute the closed tables were copied, in Lark's own created time
const MONTHS = [{ name: "October", table: OCT, time: "" }, { name: "November", table: NOV, time: ON }, { name: "December", table: T.ca, time: "lark" }];
const total = (list) => { const { players, cases, inquiries } = sum(list); return [players, cases, inquiries]; };
const row = (w, table, at, over = {}) => w.row(table, { Username: "late1", Brand: "SK", Inquiry: ["KYC"], ...([JUNE, NOV].includes(table) ? { [ON]: ms(at) } : {}), ...over }, { createdAt: [JUNE, NOV].includes(table) ? COPIED : ms(at) });

const memory = () => { const kept = {}; return { kept, read: (part) => kept[part] || null, write: (part, value) => { kept[part] = structuredClone(value); } }; };
// player1 (RM) has an old line; late1 (SK) has a profile row since 29/12 and none.
async function start(t, before = () => {}) {
  const w = await world(t, { write: false, inquiries: true });
  w.player(); w.player({ createdAt: LATE, fields: { Username: "late1", Brand: "SK" } });
  w.sheet.old("2026-12-20", "10:00", "RM", "player1", "KYC"); await before(w);
  await w.oldIn(); await w.pass(2 * 3_600_000);
  w.columns = {}; w.names = [{ table_id: JUNE, name: "June - Customer approaching" }, { table_id: T.ca, name: "December - Customer approaching" }];
  w.tables[JUNE] = new Map(); w.tables[T.ca] ||= new Map(); w.tables[OCT] = new Map(); w.tables[NOV] = new Map();
  const lark = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => (/\/apps\/base\/tables\?/.test(String(url)) ? new Response(JSON.stringify({ code: 0, data: { items: w.names, has_more: false } })) : lark(url, options));
  w.onLark = (call, run) => (call.kind === "fields" ? new Response(JSON.stringify({ code: 0, data: { items: (w.columns[call.table] || ["Username", "Brand", "Inquiry", "Thread ID", "link", ON]).map((field_name) => ({ field_name })) } })) : run());
  w.run = async (over = {}) => {
    w.said = []; w.asked = []; const { env, ...rest } = over;
    try {
      return await inquiryLeftOut({ env: { PROFILE_SERVER_URL: "https://profile.test", PROFILE_SECRET: SECRET, LARK_APP_ID: "app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base", ...env }, months: MONTHS, oldLines: w.sheet.rows().filter((line) => line.length && !line[6]).length, inquiryTable: T.inquiry, pause: async () => {}, log: (line) => w.said.push(String(line)), dryRuns: w.dryRuns ||= memory(), question: async (text) => { w.asked.push(text); return "YES"; }, ...rest });
    } finally { initEnv(w.env); }
  };
  return w;
}

test("a player without old lines: every case since June, by brand and month; a player with old lines is not touched", async (t) => {
  const w = await start(t);
  row(w, JUNE, "2026-05-31T23:59:59"); row(w, JUNE, "2026-06-01T00:00:00"); row(w, NOV, "2026-11-05T10:00:00", { Inquiry: ["KYC", "TOP P&L"], Username: "LATE1" });
  row(w, T.ca, "2026-12-28T22:16:59"); row(w, T.ca, "2026-12-28T22:17:00"); row(w, T.ca, "2026-12-03T10:00:00", { Inquiry: ["No Inquiry"] }); row(w, T.ca, "2026-12-03T10:01:00", { Inquiry: [] });
  row(w, T.ca, "2026-12-04T10:00:00", { Username: "player1", Brand: "RM", Inquiry: ["Feedback"] }); row(w, T.ca, "2026-12-04T10:00:00", { Username: "noprofile" }); row(w, T.ca, "2026-12-04T10:00:00", { Brand: "AS" });
  const got = await w.run(), text = w.said.join("\n");
  assert.deepEqual([total(got.missing), got.missing.map((one) => one.month), total(got.later), Object.values(got.unsure).flat().length, got.complete], [[1, 3, 4], ["June", "November", "December"], [1, 1, 1], 0, true]);
  assert.match(text, /\n {2}SK +1 +3 +4\n {2}Total +1 +3 +4/); assert.match(text, /Profile row made after the first copy: 1 of the 1/);
  assert.equal(FROM, ms("2026-06-01T00:00:00"));
});
test("it only reads, a second run says the same, and no player name or record ID is printed", async (t) => {
  const w = await start(t); row(w, T.ca, "2026-12-04T10:00:00"); row(w, NOV, "2026-11-04T10:00:00", { Inquiry: ["Feedback"] });
  const state = () => JSON.stringify([w.hub.all("SELECT * FROM inquiries"), w.hub.all("SELECT * FROM cases"), w.hub.all("SELECT * FROM people"), w.hub.all("SELECT * FROM waiting"), w.hub.all("SELECT * FROM held"), w.sheet.rows(), Object.entries(w.tables).map(([name, rows]) => [name, [...rows.values()]])]);
  const before = state(), from = w.calls.length, sheetFrom = w.sheet.calls.length, sent = w.sent.length; await w.run(); const first = [...w.said]; await w.run();
  assert.equal(state(), before); assert.deepEqual(w.said, first);
  assert.ok(w.calls.slice(from).every(({ kind }) => ["search", "fields"].includes(kind))); assert.ok(w.sheet.calls.slice(sheetFrom).every(({ method }) => method === "GET"));
  assert.deepEqual([...new Set(w.sent.slice(sent).map(({ what }) => what))].sort(), ["casescleaned", "inquirycompare", "inquiryleftout", "inquirylines", "inquirystatus", "inquirytabs", "scan"]);
  assert.ok(w.sent.slice(sent).every(({ body }) => !body.mode || body.mode === "check"));
  assert.doesNotMatch(first.join("\n"), /late1|player1|rec\d/i);
});
test("a case the app has already is not missing, also when its inquiry was changed later", async (t) => {
  const w = await start(t), id = row(w, T.ca, "2026-12-04T10:00:00"); row(w, T.ca, "2026-12-05T10:00:00");
  assert.equal((await w.save(id, { inquiry: ["KYC"], status: "Done", releasedAmount: "", claimSecret: false })).ok, true); await w.settle(); await w.pass(6 * 60_000);
  assert.deepEqual(w.counted("late1"), ["KYC:1"]);
  let got = await w.run(); assert.deepEqual([total(got.missing), total(got.known)], [[1, 1, 1], [1, 1, 1]]);
  w.tables[T.ca].get(id).fields.Inquiry = ["Feedback"]; got = await w.run(); assert.deepEqual([total(got.missing), total(got.known)], [[1, 1, 1], [1, 1, 1]]);
});
test("the same case in two tables counts once: same record ID, same second, or same thread and inquiry", async (t) => {
  const w = await start(t), id = row(w, NOV, "2026-11-30T23:00:00"); w.tables[T.ca].set(id, structuredClone(w.tables[NOV].get(id)));
  row(w, NOV, "2026-11-29T10:00:00"); row(w, T.ca, "2026-11-29T10:00:00");
  row(w, NOV, "2026-11-28T10:00:00", { "Thread ID": "TH1" }); row(w, T.ca, "2026-12-01T00:00:10", { link: { link: "https://my.livechatinc.com/archives/TH1" }, Inquiry: ["KYC", "Feedback"] });
  row(w, T.ca, "2026-12-02T10:00:00", { "Thread ID": "TH2" }); row(w, T.ca, "2026-12-02T11:00:00", { "Thread ID": "TH2" }); // two cases of one table are two
  const got = await w.run(); assert.deepEqual([total(got.missing), got.twice], [[1, 6, 6], 2]);
});
test("a month only table: only the month is known, also when it has \"Created on\", and a case that is also in another table counts once", async (t) => {
  const w = await start(t);
  row(w, OCT, "2026-11-01T09:00:00", { "Thread ID": "TH1", [ON]: ms("2026-11-01T09:00:00") }); row(w, OCT, "2026-11-01T09:00:00", { "Thread ID": "TH9", [ON]: ms("2026-11-01T09:00:00") }); row(w, NOV, "2026-11-01T08:00:00", { "Thread ID": "TH1" });
  const both = row(w, NOV, "2026-11-02T08:00:00", { "Thread ID": "TH2" }); w.tables[OCT].set(both, { ...structuredClone(w.tables[NOV].get(both)), created_time: ms("2026-11-01T09:00:00") }); w.tables[OCT].get(both).fields["Thread ID"] = "";
  const got = await w.run(); assert.deepEqual([total(got.missing), got.missing.map((one) => [one.month, one.monthOnly]), got.twice], [[1, 3, 3], [["November", false], ["November", false], ["October", true]], 2]);
});
test("June and November: the time is \"Created on\", also with 146 cases in one minute; empty or not usable = month only, and it says how many", async (t) => {
  const w = await start(t); for (let i = 0; i < 146; i++) row(w, JUNE, `2026-06-10T10:00:${String(i % 60).padStart(2, "0")}`, { Username: `x${i}`, Brand: "RM" });
  row(w, JUNE, "2026-06-10T10:00:30"); row(w, JUNE, "2026-06-11T10:00:00", { [ON]: "", "Thread ID": "TH1" }); row(w, NOV, "2026-11-11T10:00:00", { [ON]: "2026/11/11 10:20", "Thread ID": "TH2" }); row(w, NOV, "2026-11-12T10:00:00", { [ON]: ms("2025-11-12T10:00:00"), "Thread ID": "TH3" });
  const got = await adding(w), text = w.said.join("\n"); assert.equal(got.match, true);
  assert.deepEqual(lines(w).slice(1).map((line) => line.slice(0, 2)).sort(), [["2026-06-01", "month only"], ["2026-06-10", "10:00"], ["2026-11-01", "month only"], ["2026-11-11", "10:20"]]);
  assert.match(text, /By month +players +cases +inquiries +real time +month only\n {2}June +1 +2 +2 +1 +1\n {2}November +1 +2 +2 +1 +1\n {2}Total +1 +4 +4 +2 +2\n/);
  assert.match(text, /"Created on" is empty, so month only: June 1 cases, 1 inquiries\nLOOK: 1 cases have a "Created on" that cannot be read/); assert.match(text, /June\. Time from "Created on", empty on 1\n/);
});
test("where each month's time comes from, and how \"Created on\" is read", () => {
  assert.deepEqual(TIMES, { June: ON, July: ON, August: ON, September: "", October: "", November: ON, December: "lark" });
  assert.deepEqual(LEFT_OUT_MONTHS.map(({ name, time }) => [name, time]), Object.entries(TIMES).slice(1));
  assert.deepEqual([createdOn(ms("2026-06-05T10:20:00")), createdOn({ type: 1001, value: [ms("2026-06-05T10:20:00")] }), createdOn("2026-06-05 10:20:30"), createdOn("2026/6/5 9:05"), createdOn(""), createdOn(null), createdOn("yesterday")], [ms("2026-06-05T10:20:00"), ms("2026-06-05T10:20:00"), ms("2026-06-05T10:20:30"), ms("2026-06-05T09:05:00"), 0, 0, NaN]);
});
test("no column \"Created on\", or December is a copy: not read, so nothing can be added", async (t) => {
  const w = await start(t); row(w, NOV, "2026-11-05T10:00:00"); w.columns[NOV] = ["Username", "Brand", "Inquiry"];
  let got = await w.run(); assert.deepEqual([got.notRead, got.complete], [["November: the table has no column Created on"], false]); await assert.rejects(w.run({ mode: "add" }), /no dry run/);
  w.columns = {}; for (let i = 0; i < 120; i++) row(w, T.ca, "2026-12-05T10:00:00", { Username: `x${i}` }); got = await w.run(); assert.match(got.notRead.join(), /^December: this is a copy of the table/);
});
test("a real time decides whether a case is in two tables: the same minute is one case, another time or another chat is two", async (t) => {
  const w = await start(t); row(w, NOV, "2026-11-30T23:50:10"); row(w, T.ca, "2026-11-30T23:50:40"); // no thread ID, the same minute
  row(w, NOV, "2026-11-30T22:00:00"); row(w, T.ca, "2026-12-01T09:00:00"); row(w, NOV, "2026-11-30T21:00:10", { "Thread ID": "TH1" }); row(w, T.ca, "2026-11-30T21:00:40", { "Thread ID": "TH2" });
  row(w, NOV, "2026-11-20T10:00:10"); row(w, NOV, "2026-11-20T10:00:40"); // two cases of one table are two, also in the same minute
  const got = await w.run(); assert.deepEqual([total(got.missing), got.twice, got.unsure.thread.length], [[1, 7, 7], 1, 0]);
});
test("players without the same total in sheet and table: it reads again after the next batch and says what it is, without a name", async (t) => {
  const w = await start(t, (one) => one.player({ createdAt: LATE, fields: { Username: "later1", Brand: "EZ" } })); await w.pass(3 * 86_400_000);
  const base = (await w.run()).explained.length;
  const id = w.openCase({ Username: "later1", Brand: "EZ" }); await w.save(id, { inquiry: ["KYC"], status: "Done", releasedAmount: "", claimSecret: false }); await w.settle(); await w.pass(6 * 60_000);
  assert.equal((await w.run()).explained.length, base); const line = [...w.tables[T.inquiry].values()].find(({ fields }) => JSON.stringify(fields).includes("later1")), right = line.fields["Total Inquiries"];
  line.fields["Total Inquiries"] = 7; let got = await w.run({ pause: async (time) => { if (time === 360_000) line.fields["Total Inquiries"] = right; } });
  assert.deepEqual([got.unequal.length, got.explained.length], [base + 1, base]); assert.match(w.said.join("\n"), /\n {2}1 were only the normal delay/);
  line.fields["Total Inquiries"] = 7; got = await w.run(); assert.deepEqual(got.explained.find(({ brand }) => brand === "EZ"), { brand: "EZ", sheet: 1, table: 7, why: "app", adds: false });
  assert.match(w.said.join("\n"), /EZ +sheet 1, table 7: NOT a delay/); assert.doesNotMatch(w.said.join("\n"), /late1|later1|player1|rec\d/i);
});
test("not certain, so not in the numbers: zeros lost in the sheet, or a higher total in the table Player Inquiry", async (t) => {
  const w = await start(t, (world_) => { for (const Username of ["0123", "tabled"]) world_.player({ createdAt: LATE, fields: { Username, Brand: "VS" } }); world_.sheet.old("2026-12-21", "10:00", "VS", 123, "KYC"); });
  w.row(T.inquiry, { Username: "tabled", Brand: "VS", KYC: 4, "Total Inquiries": 4 });
  row(w, T.ca, "2026-12-04T10:00:00", { Username: "0123", Brand: "VS" }); row(w, T.ca, "2026-12-04T10:00:00", { Username: "tabled", Brand: "VS" });
  const got = await w.run(); assert.deepEqual([total(got.missing), total(got.unsure.name), total(got.unsure.table)], [[0, 0, 0], [1, 1, 1], [1, 1, 1]]);
});
test("June: found by its name or set by hand; not found, or a table without a column, is said and the numbers are not complete", async (t) => {
  const w = await start(t); row(w, JUNE, "2026-06-10T10:00:00");
  w.names = []; let got = await w.run(); assert.deepEqual([total(got.missing), got.complete], [[0, 0, 0], false]); assert.match(w.said.join("\n"), /NOT READ, June: no table[\s\S]*NOT COMPLETE/);
  got = await w.run({ env: { JUNE_TABLE: JUNE } }); assert.deepEqual([total(got.missing), got.complete], [[1, 1, 1], true]);
  await assert.rejects(w.run({ env: { JUNE_TABLE: NOV } }), /another month/); await assert.rejects(w.run({ env: { JUNE_TABLE: "june" } }), /not a table ID/);
  w.columns[NOV] = ["Username", "Inquiry", ON]; got = await w.run({ env: { JUNE_TABLE: JUNE } }); assert.deepEqual(got.notRead, ["November: the table has no column Brand"]);
});
test("it stops when an old line of the sheet is not read, when Lark is down, and with a wrong secret", async (t) => {
  const w = await start(t); row(w, T.ca, "2026-12-04T10:00:00");
  const routes = globalThis.fetch; globalThis.fetch = async (url, options) => (String(url).endsWith("/inquiryleftout") ? new Response("{}", { status: 404 }) : routes(url, options)); await assert.rejects(w.run(), /still the old version. Deploy it first/); globalThis.fetch = routes;
  await assert.rejects(w.run({ oldLines: 91_846 }), /must be 91,846 old lines/); await assert.rejects(w.run({ env: { PROFILE_SECRET: "x".repeat(40) } }), /does not know this PROFILE_SECRET/);
  await assert.rejects(w.run({ env: { LARK_APP_ID: "" } }), /LARK_APP_ID is empty/);
  const { onLark } = w; w.onLark = (call, run) => (call.table === NOV ? new Response(JSON.stringify({ code: 1254002, msg: "late1" }), { status: 400 }) : onLark(call, run));
  await assert.rejects(w.run(), { message: "November: Lark error 1254002. Run it again." });
});
test("the table Player Inquiry is the one of the Worker, and the daily check stays on", () => {
  assert.ok(readFileSync("profile-server/wrangler.jsonc", "utf8").includes(`"LARK_TABLE_PLAYER_INQUIRY": "${INQUIRY_TABLE}"`));
  assert.match(readFileSync("profile-server/wrangler.jsonc", "utf8"), /"DAILY_CHECK": "on"[\s\S]*"DAILY_CHECK_REPLACED": "rec\w+=rec\w+"/);
  assert.doesNotMatch(readFileSync("scripts/inquiry-left-out.mjs", "utf8"), /batchCreate|batchUpdate|updateRecord|createRecord|deleteRecord/);
});

// ---- --add ----
const lines = (w) => w.sheet.rows().filter((line) => line.length).map(([date, time, brand, username, inquiry, count, id]) => [new Date((date - 25_569) * 86_400_000).toISOString().slice(0, 10), time, brand, username, inquiry, count, id]);
const adding = async (w, over = {}) => { await w.run(over.dry); return w.run({ mode: "add", pause: (time) => w.pass(time), ...over }); };
const state = (w) => JSON.stringify([w.hub.all("SELECT * FROM inquiries"), w.hub.all("SELECT * FROM cases"), w.hub.all("SELECT * FROM people"), w.sheet.rows(), [...(w.tables[T.inquiry]?.values() || [])]]);

test("--add: each case once, at the bottom of the sheet, the real time or \"month only\", and a second run adds nothing", async (t) => {
  const w = await start(t), old = lines(w), dated = row(w, NOV, "2026-11-05T10:20:30", { Inquiry: ["KYC", "TOP P&L"] }), monthly = row(w, OCT, "2026-11-01T09:00:00", { "Thread ID": "TH1", Inquiry: ["Feedback"] });
  const got = await adding(w); assert.deepEqual([got.added, got.match, w.asked], [2, true, ["Type YES to go on: "]]);
  assert.deepEqual(lines(w).slice(0, old.length), old);
  assert.deepEqual(lines(w).slice(old.length), [["2026-11-05", "10:20", "SK", "late1", "KYC", 1, dated], ["2026-11-05", "10:20", "SK", "late1", "TOP P&L", 1, dated], ["2026-10-01", "month only", "SK", "late1", "Feedback", 1, monthly]]);
  const table = w.inquiryRow("late1", "SK"); assert.deepEqual([table["Total Inquiries"], table.KYC, table["Internal bonus"], table.Feedback, table["Last Inquiry Time"]], [3, 1, 1, 1, ms("2026-11-05T10:20:30")]);
  assert.equal(w.inquiryRow("player1", "RM"), null); assert.doesNotMatch(w.said.join("\n"), /late1|player1|rec\d/i);
  const after = state(w); await assert.rejects(w.run({ mode: "add" }), /NOT THE SAME as the dry run/); const again = await adding(w); assert.deepEqual([again.added, w.asked, state(w)], [0, [], after]);
  await w.pass(3 * 86_400_000); assert.equal(state(w), after);
});
test("--add twice at the same moment, and an answer that got lost: nothing counts twice", async (t) => {
  const w = await start(t); row(w, NOV, "2026-11-05T10:00:00", { "Thread ID": "TH2" }); row(w, OCT, "2026-11-01T09:00:00", { "Thread ID": "TH1" });
  let lost = true; const fetcher = async (url, options) => { const answer = await fetch(url, options); if (lost && String(url).endsWith("/inquiryleftout") && JSON.parse(options.body).mode === "add") { lost = false; await fetch(url, options); throw new TypeError("lost"); } return answer; };
  const got = await adding(w, { fetcher }); assert.deepEqual([lost, got.match, w.counted("late1"), w.inquiryRow("late1", "SK")["Total Inquiries"]], [false, true, ["KYC:1", "KYC:1"], 2]);
});
test("--add stopped half-way: a new dry run shows the rest, and only the rest is added", async (t) => {
  const w = await start(t, (one) => { for (let i = 0; i < 7; i++) one.player({ createdAt: LATE, fields: { Username: `more${i}`, Brand: "EZ" } }); });
  for (let i = 0; i < 7; i++) row(w, NOV, "2026-11-05T10:00:00", { Username: `more${i}`, Brand: "EZ" });
  let n = 0; const fetcher = async (url, options) => (String(url).endsWith("/inquiryleftout") && JSON.parse(options.body).mode === "add" && ++n > 1 ? new Response(JSON.stringify({ ok: false }), { status: 400 }) : fetch(url, options));
  await assert.rejects(adding(w, { fetcher })); await w.pass(6 * 60_000); const got = await adding(w); assert.deepEqual([got.added, got.match, lines(w).filter((line) => line[2] === "EZ").length], [2, true, 7]);
});
test("--add writes nothing without a dry run, when anything is not the same, without YES, or when a table was not read", async (t) => {
  const w = await start(t), id = row(w, NOV, "2026-11-05T10:00:00"), before = state(w);
  await assert.rejects(w.run({ mode: "add" }), /no dry run/); await w.run();
  await assert.rejects(w.run({ mode: "add", question: async () => "yes" }), /Not confirmed/); await assert.rejects(w.run({ mode: "add", now: () => Date.now() + 61 * 60_000 }), /no dry run/);
  w.tables[NOV].get(id).fields.Inquiry = ["Feedback"]; await assert.rejects(w.run({ mode: "add" }), /NOT THE SAME[\s\S]*Nothing was written/); assert.deepEqual(w.asked, []); // the same totals, another inquiry
  w.tables[NOV].get(id).fields.Inquiry = ["KYC"]; w.tables[NOV].get(id).fields[ON] += 60_000; await assert.rejects(w.run({ mode: "add" }), /NOT THE SAME/); w.tables[NOV].get(id).fields[ON] -= 60_000; // another time
  w.columns[NOV] = ["Username"]; await assert.rejects(w.run({ mode: "add" }), /Not every table could be read/); w.columns = {};
  assert.equal(state(w), before); assert.equal((await w.run({ mode: "add", pause: (time) => w.pass(time) })).match, true);
});
test("Last Inquiry: a newer one stays, an older one is replaced, and \"month only\" never sets it", async (t) => {
  const w = await start(t, (one) => { for (const Username of ["newer", "monthly"]) one.player({ createdAt: LATE, fields: { Username, Brand: "SK" } }); });
  const id = w.openCase({ Username: "newer", Brand: "SK" }, { createdAt: ms("2026-12-30T09:00:00") }); await w.save(id, { inquiry: ["Feedback"], status: "Done", releasedAmount: "", claimSecret: false }); await w.settle(); await w.pass(6 * 60_000);
  row(w, NOV, "2026-11-05T10:00:00", { Username: "newer" }); row(w, NOV, "2026-11-06T10:00:00"); row(w, JUNE, "2026-06-06T10:00:00", { Inquiry: ["Feedback"] }); row(w, OCT, "2026-11-01T09:00:00", { Username: "monthly", "Thread ID": "TH1" });
  const got = await adding(w), last = (name) => { const one = w.inquiryRow(name, "SK"); return [one["Total Inquiries"], one["Last Inquiry"], one["Last Inquiry Time"]]; };
  assert.deepEqual([got.match, last("newer"), last("late1"), last("monthly")], [true, [2, "Feedback", ms("2026-12-30T09:00:00")], [2, "KYC", ms("2026-11-06T10:00:00")], [1, undefined, undefined]]);
  assert.match(w.said.join("\n"), /1 players get the newest[^\n]*1 keep what they have\. 1 stay empty/);
});
test("a \"month only\" case that an agent changes later keeps its month, also for a second inquiry", async (t) => {
  const w = await start(t), id = row(w, OCT, "2026-11-01T09:00:00", { "Thread ID": "TH1" }); w.tables[T.ca].set(id, w.tables[OCT].get(id)); w.tables[T.ca] = new Map(); await adding(w); w.tables[T.ca].set(id, w.tables[OCT].get(id));
  await w.save(id, { inquiry: ["KYC", "Feedback"], status: "Done", releasedAmount: "", claimSecret: false }); await w.settle(); await w.pass(6 * 60_000);
  assert.deepEqual(lines(w).slice(1).map((line) => [line[0], line[1], line[4], line[5]]), [["2026-10-01", "month only", "KYC", 1], ["2026-10-01", "month only", "Feedback", 1]]);
});
test("a copied case without a thread ID: added only when no other table can have it", async (t) => {
  const names = ["alone", "near", "far", "other", "mixed"], w = await start(t, (one) => { for (const Username of names) one.player({ createdAt: LATE, fields: { Username, Brand: "SK" } }); }), SEP = "tblSeptember"; w.tables[SEP] = new Map();
  for (const Username of ["alone", "near", "far", "other"]) row(w, OCT, "2026-11-01T09:00:00", { Username });
  row(w, NOV, "2026-11-05T10:00:00", { Username: "near", Inquiry: ["Feedback"], "Thread ID": "T1" }); row(w, T.ca, "2026-12-20T10:00:00", { Username: "far", "Thread ID": "T2" }); row(w, SEP, "2026-11-01T09:00:00", { Username: "other", "Thread ID": "T3" });
  row(w, OCT, "2026-11-01T09:00:00", { Username: "mixed", "Thread ID": "T4" }); row(w, NOV, "2026-11-05T10:00:00", { Username: "mixed" });
  const months = [{ name: "September", table: SEP, time: "" }, ...MONTHS], got = await adding(w, { months, dry: { months } });
  assert.deepEqual(got.unsure.thread.map((one) => one.player.username).sort(), ["mixed", "near", "other", "other"]);
  assert.deepEqual([got.match, names.map((name) => w.counted(name).length)], [true, [1, 1, 2, 0, 1]]);
});
test("one of the two inquiries of a case is in another table already: only the other one is added", async (t) => {
  const w = await start(t); row(w, NOV, "2026-11-28T10:00:00", { "Thread ID": "TH1" }); row(w, T.ca, "2026-12-01T00:00:10", { "Thread ID": "TH1", Inquiry: ["KYC", "Feedback"] });
  assert.equal((await adding(w)).match, true); assert.deepEqual(w.counted("late1"), ["KYC:1", "Feedback:1"]);
});
test("the Worker itself refuses: a player with old lines, no profile row, a case that waits, a case from after the first copy", async (t) => {
  const w = await start(t), ask = async (player, item, mode = "add") => { const response = await fetch("https://profile.test/inquiryleftout", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ mode, players: [{ player, cases: [{ caseId: "recManual1", inquiry: ["KYC"], table: NOV, createdAt: ms("2026-11-05T10:00:00"), ...item }] }] }) }); const data = await response.json(); return data.ok ? data.answers[0][0] : response.status; };
  const late = { username: "late1", brand: "SK" }, before = state(w);
  assert.deepEqual([await ask({ username: "player1", brand: "RM" }), await ask({ username: "nobody", brand: "SK" }), await ask(late, { createdAt: ms("2026-12-28T22:17:00") }), await ask(late, { inquiry: ["No Inquiry"] }), await ask(late, { month: "2026-13" }), await ask(late, {}, "remove")], ["old", "skip", "late", "none", 400, 400]);
  const id = w.openCase({ Username: "late1", Brand: "SK" }); await w.save(id, { inquiry: ["KYC"], status: "Done", releasedAmount: "", claimSecret: false }); await w.settle(); assert.equal(await ask(late, { caseId: id }), "waits");
  w.hub.book.kept.done = false; assert.equal(await ask(late), 400); w.hub.book.kept.done = true;
  assert.equal(state(w), before);
});
