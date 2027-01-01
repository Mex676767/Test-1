// The date and time of the last claim of each bonus in the Player Profile (PROFILE_BONUS_DATES): the real site and the real
// Workers' code on a fake Lark; made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { AT, SECRET, T, world } from "./profile-world.mjs";
import { handler as claimLog } from "../functions/claim-log.js";
import { sendOutbox } from "../functions/_lib/profile-server.js";
import { checkWritable, DATE_COLUMNS, DATED } from "../functions/_lib/player-profile.js";
import { bonusDates } from "../scripts/bonus-dates.mjs";
import { nextCheck } from "../profile-server/src/daily-check.js";

const SEC = 1_000, MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ms = (text) => Date.parse(`${text}+08:00`);
const start = (t, over = {}) => world(t, { dates: true, read: true, ...over });
// What the widget sends at a click: a claim, an undo, or Grace Period activated.
const send = async (w, caseId, body, at = Date.now(), who = {}) => {
  const answer = await claimLog(w.event({ agentName: "Amy", username: "player1", brand: "RM", caRecordId: caseId, accountKey: "lc1", chatId: "CHAT1", threadId: "TH1", eventTime: at, ...who, ...body }));
  assert.equal(answer.statusCode, 200, answer.body); await w.settle(); return at;
};
const NAMES = { "TOP LTV": "ltvTest", "Grace Period": "gracePeriod", "12hour VIP Deposit Booster": "vipBooster", "VS96 Feedback bonus": "vs96Feedback" };
const click = (w, caseId, inquiry, at, who) => send(w, caseId, { claim: { program: NAMES[inquiry] || "riskPlayer", inquiry, amount: "18" } }, at, who);
const undo = (w, caseId, more = {}, at) => send(w, caseId, { remove: true, ...more }, at);
const activate = (w, caseId, at) => send(w, caseId, { activated: true }, at);
// Click and save, like the widget does.
const claim = async (w, caseId, inquiry, at) => { const time = await click(w, caseId, inquiry, at); assert.equal((await w.save(caseId, { inquiry: [inquiry] })).ok, true); await w.settle(); return time; };
const dates = (w, id, table) => Object.fromEntries(Object.entries(w.profile(id, table)).filter(([name]) => DATE_COLUMNS.includes(name)));
const dateWrites = (w) => w.writes().filter((call) => JSON.stringify(call.body).match(/"(Last (?!Claim Date)|Grace Activated)/));
const problems = async (w) => (await w.hub.overview()).problems;
const ledger = (w, key = "RM|player1") => w.ledgerFor(key);

test("the 18 columns, exactly as they are named in Lark, and P&L columns stay closed", () => {
  assert.deepEqual(DATE_COLUMNS, ["Last TOP P&L", "Last TOP LTV", "Last Grace Period", "Last 7D", "Last 14D", "Last 19D", "Last 24D", "Last 30D", "Last Birthday", "Last Telegram RM28", "Last Reload - Ang Pao", "Last Redeem Code",
    "Last Christmas Promotion", "Last 1D", "Last 3D", "Last 12hour VIP Deposit Booster", "Last VS96 Feedback bonus", "Grace Activated"]);
  for (const name of ["Tier", "Current SW", "VIP Status", "Former VVIP"]) assert.throws(() => checkWritable({ [name]: 1 }));
});

test("a claim: the exact time in its column, in a write of its own, one call to Lark", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase();
  const at = await claim(w, c, "Grace Period", Date.now() - 1_234); await w.pass(MIN);
  assert.deepEqual(dates(w, id), { "Last Grace Period": at });
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Grace Period"], w.profile(id)["Total Bonuses Claimed"], w.profile(id)["Last Claim Date"]], [-518, 5, 11, ms("2026-12-30T00:00:00")]);
  assert.deepEqual([w.writes().length, dateWrites(w).length, Object.keys(dateWrites(w)[0].body.fields)], [2, 1, ["Last Grace Period"]]);
  await w.pass(3 * HOUR); assert.equal(dateWrites(w).length, 1);
});
test("undo with an earlier claim goes back to it, also when its row in Customer Approaching is deleted; without one the cell is empty", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase();
  const first = await claim(w, a, "TOP LTV"); await w.pass(2 * HOUR); const second = await claim(w, b, "TOP LTV"); await w.pass(MIN);
  assert.equal(dates(w, id)["Last TOP LTV"], second);
  w.tables[T.ca].delete(a);
  await w.undo(b); await undo(w, b); await w.pass(MIN); assert.equal(dates(w, id)["Last TOP LTV"], first);
  // Undone twice, and an old report again: nothing changes.
  await undo(w, b, {}, second + 1); await click(w, b, "TOP LTV", second); await w.pass(MIN); assert.equal(dates(w, id)["Last TOP LTV"], first);
  await undo(w, a); await w.pass(MIN); assert.deepEqual(dates(w, id), {});
});
test("undo 200 days later still finds the claim before it", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase();
  const first = await claim(w, a, "TOP LTV"); await w.pass(200 * DAY); await claim(w, b, "TOP LTV"); await w.pass(MIN); await undo(w, b); await w.pass(MIN);
  assert.equal(dates(w, id)["Last TOP LTV"], first);
});
test("undo on a row that was deleted: the claim is taken back in the profile, money and date", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); await claim(w, c, "TOP LTV"); await w.pass(MIN);
  w.tables[T.ca].delete(c); const answer = await w.save(c, { unclaim: true, username: "player1", brand: "RM" }); assert.deepEqual([answer.ok, answer.gone], [true, true]);
  await undo(w, c); await w.pass(MIN);
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["TOP LTV"], dates(w, id)], [-500, 1, {}]);
});
test("two bonuses on one case: both columns; an undo takes both back", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase();
  const one = await claim(w, c, "TOP LTV"); await w.pass(MIN); const two = await claim(w, c, "7D"); await w.pass(2 * MIN);
  assert.deepEqual(dates(w, id), { "Last TOP LTV": one, "Last 7D": two });
  await w.undo(c); await undo(w, c); await w.pass(2 * MIN); assert.deepEqual(dates(w, id), {});
});
test("an older claim that arrives late never replaces a newer date", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase();
  const newer = await click(w, a, "7D"); await w.pass(MIN); await click(w, b, "7D", newer - 5 * HOUR); await w.pass(MIN);
  assert.deepEqual([dates(w, id)["Last 7D"], dateWrites(w).length], [newer, 1]);
  await undo(w, a); await w.pass(MIN); assert.equal(dates(w, id)["Last 7D"], newer - 5 * HOUR);
});
test("a newer date somebody typed in stays; an undo does not empty it either", async (t) => {
  const w = await start(t); w.inPnl(); const typed = Date.now() + 2 * DAY, id = w.player({ fields: { "Last 7D": typed } }), c = w.openCase();
  await w.hub.keepRow({ key: "RM|player1", brand: "RM", group: "ZYRA", username: "player1" }, { recordId: id, fields: w.profile(id) });
  await claim(w, c, "7D"); await w.pass(MIN); assert.equal(dates(w, id)["Last 7D"], typed);
  await undo(w, c); await w.pass(MIN); assert.equal(dates(w, id)["Last 7D"], typed);
});
test("Booster and VS96: only the date is new, what they count stays as it is", async (t) => {
  const run = async (on) => { const w = await start(t, { dates: on }); w.inPnl(); const id = w.player(), b = w.openCase(), v = w.openCase(), at = await claim(w, b, "12hour VIP Deposit Booster"); await click(w, v, "VS96 Feedback bonus"); await w.save(v, { inquiry: ["VS96 Feedback bonus"], releasedAmount: "RM10", vs96FeedbackQuery1: "a", vs96FeedbackQuery2: "b" }); await w.settle(); await w.pass(2 * MIN); const { "Last 12hour VIP Deposit Booster": booster, "Last VS96 Feedback bonus": vs, ...rest } = w.profile(id); return { rest, booster, vs, at }; };
  const off = await run(false), on = await run(true);
  assert.deepEqual(on.rest, off.rest); assert.deepEqual([on.booster, on.vs > 0, off.booster, off.vs], [on.at, true, undefined, undefined]);
});
test("1D and 3D have a date and still no counter", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(), at = await claim(w, c, "3D"); await w.pass(MIN);
  assert.deepEqual([dates(w, id), w.profile(id)["Total Bonuses Claimed"], w.profile(id)["Total Claim"], "3D" in w.profile(id)], [{ "Last 3D": at }, 10, -518, false]);
});

test("Grace Period: activated, claimed, the claim undone (the activation stays), then the activation undone", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase();
  const old = await activate(w, a); await w.pass(5 * HOUR);
  const act = await activate(w, b); await w.pass(HOUR); assert.deepEqual(dates(w, id), { "Grace Activated": act });
  const at = await claim(w, b, "Grace Period"); await w.pass(MIN); assert.deepEqual(dates(w, id), { "Grace Activated": act, "Last Grace Period": at });
  await w.undo(b); await undo(w, b); await w.pass(MIN); assert.deepEqual(dates(w, id), { "Grace Activated": act });
  await undo(w, b, { activation: true }); await w.pass(MIN); assert.deepEqual(dates(w, id), { "Grace Activated": old });
  await undo(w, a, { activation: true }); await w.pass(MIN); assert.deepEqual(dates(w, id), {});
  const again = await activate(w, a); await w.pass(MIN); assert.deepEqual(dates(w, id), { "Grace Activated": again });
});
test("an activation writes no line in the claim log and no bonus", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); await activate(w, c); await w.pass(MIN);
  assert.equal(w.calls.filter((call) => call.table === T.log).length, 0); assert.equal([...w.kv.map.keys()].filter((key) => key.startsWith("claim:")).length, 0);
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["Grace Period"]], [-500, 4]);
});

// ---- ticked by hand ----
test("ticked by hand: the time of the save; a later change keeps it; the log line that comes later is the same claim", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase({}, { createdAt: AT - 5 * HOUR });
  await w.save(c, { inquiry: ["14D"] }); await w.settle(); const saved = Date.now(); await w.pass(2 * MIN);
  const first = dates(w, id)["Last 14D"]; assert.ok(Math.abs(first - saved) < 5 * SEC);
  await w.pass(3 * HOUR); await w.save(c, { inquiry: ["14D"], releasedAmount: "RM28" }); await w.settle(); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last 14D"], first);
  const line = first - 10 * MIN; await click(w, c, "14D", line); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last 14D"], line, "one claim, with the exact time");
  await w.undo(c); await undo(w, c); await w.pass(2 * MIN); assert.deepEqual(dates(w, id), {});
});
test("ticked by hand: the tick, or the inquiry, is removed: back to the claim before it", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase(), before = await claim(w, a, "14D"); await w.pass(HOUR);
  await w.save(b, { inquiry: ["14D"] }); await w.settle(); await w.pass(2 * MIN); assert.ok(dates(w, id)["Last 14D"] > before);
  await w.save(b, { inquiry: ["14D"], claimSecret: false }); await w.settle(); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last 14D"], before);
  await w.save(b, { inquiry: ["14D"] }); await w.settle(); await w.pass(2 * MIN); assert.ok(dates(w, id)["Last 14D"] > before);
  await w.save(b, { inquiry: ["KYC"] }); await w.settle(); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last 14D"], before);
});
test("a claim with the button is not taken back by a change to the case", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(), at = await claim(w, c, "TOP LTV"); await w.pass(2 * MIN);
  await w.save(c, { inquiry: ["TOP LTV"], claimSecret: false }); await w.settle(); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last TOP LTV"], at);
});
test("a case that was ticked before this was ON and is changed now gets the time of the case, not of the change", async (t) => {
  const made = ms("2026-12-20T15:00:00"), w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase({ Inquiry: ["14D"], "Claim Secret": true, "Released amount": 18 }, { createdAt: made });
  await w.save(c, { inquiry: ["14D"], releasedAmount: "RM28" }); await w.settle(); await w.pass(2 * MIN); assert.equal(dates(w, id)["Last 14D"], made);
});
test("the site's store sends an older save again after the undo: nothing comes back", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); await w.save(c, { inquiry: ["14D"] }); await w.settle();
  const report = w.sent.find((one) => one.what === "casedate").body, player = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" };
  await undo(w, c); await ledger(w).date({ player, what: "saved", caseId: c, now: report.now, was: report.before, at: report.at }); await w.settle(); await w.pass(2 * MIN); assert.deepEqual(dates(w, id), {});
});
test("another brand is chosen on the case: the date goes along with it", async (t) => {
  const w = await start(t); w.inPnl(); w.inPnl({ Brand: "VS" }); const id = w.player(), other = w.player({ fields: { Brand: "VS" } }), c = w.openCase({}, { createdAt: AT - 5 * HOUR }), at = await claim(w, c, "7D"); await w.pass(2 * MIN);
  await w.save(c, { inquiry: ["7D"], brand: "VS" }); await w.settle(); await w.pass(3 * MIN);
  assert.deepEqual([dates(w, id), dates(w, other)], [{}, { "Last 7D": at }]);
  await undo(w, c, {}, undefined); await send(w, c, { remove: true }, Date.now() + 1, { brand: "VS" }); await w.pass(3 * MIN); assert.deepEqual(dates(w, other), {});
});

// ---- Lark says no ----
const missing = (w, column) => { w.onLark = (call) => (call.kind === "update" && column in call.body.fields ? new Response(JSON.stringify({ code: 1254045, msg: "FieldNameNotFound" }), { headers: { "content-type": "application/json" } }) : null); };
test("a column is missing: the claim is saved, the other dates too; it is listed with its name and written when the column is there", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); missing(w, "Last 7D");
  const a = await activate(w, c), at = await claim(w, c, "7D"); await w.pass(MIN);
  assert.deepEqual([w.profile(id)["Total Claim"], w.profile(id)["7D"], dates(w, id)], [-518, 1, { "Grace Activated": a }]);
  const [item, ...more] = await problems(w); assert.equal(more.length, 0); assert.match(item.reason, /^Not written: Last 7D\. .*"Player Profile - ZYRA"/); assert.ok(!item.reason.includes("player1"));
  assert.equal((await w.hub.overview()).unwritten, 0, "not a claim that is missing in the profile");
  const now = await w.api("resolve", { id: item.id, how: "retry" }); assert.match(now.message, /could not be written/);
  w.onLark = null; await w.api("resolve", { id: item.id, how: "retry" }); assert.deepEqual([dates(w, id)["Last 7D"], await problems(w)], [at, []]);
});
test("Lark does not answer: tried again, listed after 5 tries, and off the list when it is written", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); let down = true;
  w.onLark = (call) => { if (down && call.kind === "update" && "Last 7D" in call.body.fields) throw new Error("timed out"); };
  const at = await claim(w, c, "7D"); await w.pass(5 * MIN); assert.deepEqual([w.profile(id)["Total Claim"], dates(w, id), await problems(w)], [-518, {}, []]);
  await w.pass(HOUR); assert.equal((await problems(w))[0].code, "dates"); down = false; await w.pass(2 * HOUR); assert.deepEqual([dates(w, id)["Last 7D"], await problems(w)], [at, []]);
});
test("Lark took the date but its answer was lost, then an undo: the cell is emptied", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); let lost = 0;
  w.onLark = (call, run) => { if (call.kind === "update" && "Last 7D" in call.body.fields && !lost++) { run(); throw new Error("timed out"); } };
  await claim(w, c, "7D"); await w.pass(6 * SEC); assert.equal(lost, 1); await w.hub.keepRow({ key: "RM|player1", brand: "RM", group: "ZYRA", username: "player1" }, { recordId: id, fields: w.profile(id) });
  await undo(w, c); await w.pass(5 * MIN); assert.deepEqual(dates(w, id), {});
});
test("a claim during the write of an earlier one is written next", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), a = w.openCase(), b = w.openCase(); let next = 0;
  await click(w, a, "7D"); const player = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" };
  w.onLark = async (call) => { if (call.kind === "update" && !next) { next = Date.now() + 2 * MIN; await ledger(w).date({ player, what: "event", caseId: b, kind: "claim", inquiry: ["7D"], at: next }); } };
  await w.pass(MIN); assert.equal(dates(w, id)["Last 7D"], next);
});

test("a new player without a profile row: the claim adds the row, then the date is written", async (t) => {
  const w = await start(t); w.inPnl(); const c = w.openCase(), at = await claim(w, c, "7D"); await w.pass(MIN);
  const [row, ...more] = w.profiles(); assert.equal(more.length, 0); assert.deepEqual([row["Last 7D"], row["Total Claim"], row["7D"]], [at, -18, 1]);
});
test("a Booster of a player without a profile row adds no row; its date is written when the row comes", async (t) => {
  const w = await start(t); w.inPnl(); const c = w.openCase(), at = await claim(w, c, "12hour VIP Deposit Booster"); await w.pass(2 * HOUR); assert.equal(w.profiles().length, 0);
  const searches = w.calls.filter((call) => call.table === T.ZYRA && call.kind === "search" && call.body.filter?.conditions?.length).length; assert.ok(searches <= 2, `${searches} searches`);
  const count = () => w.calls.filter((call) => call.table === T.ZYRA && call.kind === "search" && JSON.stringify(call.body.filter || "").includes("player1")).length, before = count(); await w.pass(4 * DAY); assert.equal(count(), before, "Lark is not asked again every day");
  assert.deepEqual(await problems(w), []); const id = w.player(); await w.pass(26 * HOUR); assert.deepEqual(dates(w, id), { "Last 12hour VIP Deposit Booster": at });
});

test("setting off: not one more call, column, stored value or request than before", async (t) => {
  const w = await start(t, { dates: false }); w.inPnl(); const id = w.player(), c = w.openCase();
  await activate(w, c); await claim(w, c, "7D"); await w.undo(c); await undo(w, c); await w.pass(HOUR);
  assert.deepEqual([dates(w, id), dateWrites(w).length, w.hub.all("SELECT * FROM case_players").length], [{}, 0, 0]);
  assert.deepEqual([...w.objects.get("RM|player1").storage.map.keys()].filter((key) => /^(bd:|dates)/.test(key)), []);
  assert.deepEqual(w.sent.filter(({ what }) => /date/.test(what)), []); assert.ok(!("dates" in await w.api("switches")));
});
test("setting off and the profile server away: nothing is kept for the dates once the Worker has said it is off", async (t) => {
  const w = await start(t, { dates: false }); w.inPnl(); w.player(); const a = w.openCase(), b = w.openCase(); await claim(w, a, "7D"); await w.pass(MIN);
  w.serverDown = true; await claim(w, b, "7D"); assert.deepEqual([...w.kv.map.keys()].filter((key) => /profile-out:.*date$/.test(key)), []);
});
test("the profile server is away: the claim is saved, the dates wait on the site and never hold up what is behind them", async (t) => {
  const w = await start(t); w.inPnl(); const id = w.player(), c = w.openCase(); w.serverDown = true; const at = await claim(w, c, "7D");
  const waiting = () => [...w.kv.map.keys()].filter((key) => key.startsWith("profile-out:")).length; assert.equal(waiting(), 4); // claim, inquiry and two dates
  w.serverDown = false; const { fetch } = globalThis; globalThis.fetch = async (url, options) => (/\/(claimdate|casedate)$/.test(String(url)) ? new Response("{}", { status: 502 }) : fetch(url, options));
  await sendOutbox(w.env, { force: true }); await w.settle(); assert.deepEqual([w.profile(id)["Total Claim"], waiting()], [-518, 2]);
  globalThis.fetch = fetch; await sendOutbox(w.env, { force: true }); await w.settle(); await w.pass(2 * MIN); assert.deepEqual([dates(w, id), waiting()], [{ "Last 7D": at }, 0]);
});

// ---- the script ----
const memory = () => { const kept = {}; return { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = structuredClone(value); } }; };
const JULY = "tblJuly00001";
const BACKUP = "tblBackup0001", COPY = "tblBackup0002", NEWEST = "tblGrace00001", OLDER = "tblGrace00002";
const script = async (w, mode, over = {}) => { w.said = []; w.dryRuns ||= memory(); return bonusDates({ url: "https://profile.test", secret: SECRET, mode, months: [{ name: "July", table: JULY, column: "Created on" }, { name: "December", table: T.ca, column: "" }], backups: [{ name: "The backup", table: BACKUP }, { name: "The copy", table: COPY }], graceBackups: [{ name: "Newest", table: NEWEST }, { name: "Older", table: OLDER }], pause: (time) => w.pass(time), log: (line) => w.said.push(String(line)), dryRuns: w.dryRuns, question: async () => "YES", ...over }); };
const filledWorld = async (t) => {
  const w = await start(t, { inquiries: true }); w.tables[JULY] = new Map();
  for (const table of [BACKUP, COPY]) w.row(table, { Username: "player1", Brand: "RM", Inquiry: ["24D"], "Claim Secret": true, "Released amount": 99, Status: "Activated" }); // a row nobody asks for
  for (const table of [NEWEST, OLDER]) w.row(table, { Username: "player1", Brand: "RM", Inquiry: ["KYC"], Status: "Solved", "Created on": ms("2026-12-20T10:00:00") });
  for (const table of [T.TC, T.ZYRA]) w.columns[table] = [{ field_name: "Username", type: 1 }, ...DATE_COLUMNS.map((name) => ({ field_name: name, type: 5 }))];
  const id = w.player(), two = w.player({ fields: { Username: "player2", Brand: "JOM" }, table: T.TC });
  w.logged = w.openCase({ Inquiry: ["7D"], "Claim Secret": true, "Released amount": 18 }); w.claimLine(w.logged, 18, { program: "riskPlayer", inquiry: "7D", at: AT - 3 * HOUR });
  w.undone = w.openCase({}); w.claimLine(w.undone, 18, { at: AT - 2 * HOUR }); w.claimLine(w.undone, -18, { program: "undo:ltvTest", at: AT - HOUR });
  w.booster = w.openCase({ Inquiry: ["12hour VIP Deposit Booster"], "Claim Secret": true }); w.claimLine(w.booster, 0, { program: "vipBooster", inquiry: "12hour VIP Deposit Booster", at: AT - 4 * HOUR });
  w.hand = w.openCase({ Username: "player2", Brand: "JOM", Inquiry: ["14D"], "Claim Secret": true }, { createdAt: ms("2026-12-10T11:22:00") });
  w.oldClaim(50, { inquiry: "TOP LTV", at: ms("2026-08-05T00:00:00") }); w.oldClaim(50, { inquiry: "TOP LTV", at: ms("2026-07-05T10:00:00") }); w.oldClaim(50, { inquiry: "7D", at: ms("2026-07-05T10:00:00") }); w.oldClaim(20, { inquiry: "30D", at: 0 }); w.oldClaim(20, { inquiry: "Moon Bonus" });
  w.row(JULY, { Username: "player1", Brand: "RM", Inquiry: ["Grace Period"], Status: "Activated", "Created on": "2026/07/09 14:05" }); w.openCase({ Username: "player2", Brand: "JOM", Inquiry: ["Grace Period"], Status: "Activated" }, { createdAt: ms("2026-12-11T09:00:00") });
  await w.pass(HOUR); // the copy of the tables
  return { w, id, two };
};
const RIGHT = { "Last 7D": AT - 3 * HOUR, "Last TOP LTV": ms("2026-08-05T00:00:00"), "Last 12hour VIP Deposit Booster": AT - 4 * HOUR, "Grace Activated": ms("2026-07-09T14:05:00") };
test("the script: the dry run counts and writes nothing; --save writes both tables together; a second run finds nothing", async (t) => {
  const { w, id, two } = await filledWorld(t), dry = await script(w, "dry");
  const of = (key) => dry.counts.get(key);
  assert.deepEqual([of("ZYRA|7D"), of("ZYRA|TOP LTV"), of("ZYRA|30D"), of("TC|14D"), of("ZYRA|Grace Activated"), of("TC|Grace Activated")], [{ exact: 2, day: 0, none: 0, hand: 0 }, { exact: 1, day: 1, none: 0, hand: 0 }, { exact: 0, day: 0, none: 1, hand: 0 }, { exact: 0, day: 0, none: 0, hand: 1 }, { exact: 1, day: 0, none: 0, hand: 0 }, { exact: 1, day: 0, none: 0, hand: 0 }]);
  assert.deepEqual([dry.would.all, dry.only.all, dry.only.december, dry.stop, dateWrites(w).length, [...dry.noColumn]], [6, 1, 0, false, 0, [["Moon Bonus", 1]]]);
  assert.ok(!/player1|player2|rec0/.test(w.said.join("\n")), "no player and no record ID");
  const got = await script(w, "save"); await w.pass(5 * MIN);
  assert.deepEqual([dates(w, id), dates(w, two, T.TC)], [RIGHT, { "Last 14D": ms("2026-12-10T11:22:00"), "Grace Activated": ms("2026-12-11T09:00:00") }]);
  assert.deepEqual([got.saved.all, got.after.all, w.writes().filter((call) => call.kind === "batch").length, w.writes().filter((call) => call.kind === "update").length], [6, 0, 2, 0]);
  assert.equal(w.profile(id)["Total Claim"], -500);
  const again = await script(w, "dry"); assert.equal(again.would.all, 0);
});
test("the script: the 18 columns are looked at in both tables first, also with the setting off; one that is missing or wrong stops --save", async (t) => {
  const { w } = await filledWorld(t), said = () => w.said.join("\n"); w.datesOn(false);
  assert.deepEqual((await script(w, "dry")).wrong, []); assert.match(said(), /Player Profile - TC: 18 of 18 are right[\s\S]*Player Profile - ZYRA: 18 of 18 are right/);
  const all = w.columns[T.ZYRA], has = (change) => { w.columns[T.ZYRA] = all.map((field) => ({ ...field, ...change[field.field_name] })); };
  has({ "Last 7D": { type: 1 }, "Last 1D": { type: 1001 }, "Last 3D": { field_name: "Last 3d" }, "Grace Activated": { field_name: "Something" } });
  const dry = await script(w, "dry"); assert.deepEqual(dry.wrong, [{ group: "ZYRA", column: "Last 7D", problem: "type" }, { group: "ZYRA", column: "Last 1D", problem: "type" }, { group: "ZYRA", column: "Last 3D", problem: "missing", like: "Last 3d" }, { group: "ZYRA", column: "Grace Activated", problem: "missing", like: "" }]);
  assert.match(said(), /TC: 18 of 18[\s\S]*ZYRA: 14 of 18[\s\S]*"Last 7D" is not of the type Date[\s\S]*"Last 3D" is missing\. There is a column "Last 3d"[\s\S]*"Grace Activated" is missing\n[\s\S]*STOP: 4 date columns missing or wrong/); assert.ok(dry.counts.size > 0, "the numbers are still shown");
  w.datesOn(true); await script(w, "dry"); let asked = 0; await assert.rejects(script(w, "save", { question: async () => { asked += 1; return "YES"; } }), /Not all date columns are right\. Nothing was written/); assert.deepEqual([asked, dateWrites(w).length], [0, 0]);
  w.columns[T.ZYRA] = all; const tc = w.columns[T.TC]; w.columns[T.TC] = tc.slice(0, -1); await assert.rejects(script(w, "save"), /Not all date columns/);
  w.columns[T.TC] = tc; await script(w, "save"); assert.ok(dateWrites(w).length > 0);
});
test("the script: a claim whose case is gone from the December table gets its player from the two backups, and no claim of its own", async (t) => {
  const { w, id, two } = await filledWorld(t), before = (await script(w, "dry")).counts, other = { Username: "player2", Brand: "JOM", Inquiry: ["Birthday", "19D", "30D"], "Claim Secret": true, "Released amount": 500, Status: "Activated" };
  const gone = (caseId, at, inquiry = "19D") => { w.claimLine(caseId, 18, { program: "riskPlayer", inquiry, at }); return caseId; };
  // In both backups with another player: the first one counts. Only in the second one. Without a username in the first. In none.
  w.row(BACKUP, { ...other, Username: "player1", Brand: "RM" }, { id: gone("recGone00001", AT - 9 * DAY), createdAt: AT - 20 * DAY }); w.row(COPY, other, { id: "recGone00001" });
  w.row(COPY, other, { id: gone("recGone00002", AT - 8 * DAY) });
  w.row(BACKUP, { ...other, Username: "" }, { id: gone("recGone00003", AT - 7 * DAY, "30D") }); w.row(COPY, other, { id: "recGone00003" });
  gone("recGone00004", AT - 6 * DAY);
  // Still in the December table: the backup is not asked, also when it says another player.
  const here = w.openCase({ Inquiry: ["24D"], "Claim Secret": true }); gone(here, AT - 5 * DAY, "24D"); w.row(BACKUP, other, { id: here });
  // Undone: nobody has to be found.
  gone("recGone00005", AT - 5 * DAY); w.claimLine("recGone00005", -18, { program: "undo:riskPlayer", inquiry: "19D", at: AT - 4 * DAY });
  const dry = await script(w, "dry"), said = w.said.join("\n");
  assert.deepEqual([dry.backups, dry.left], [[1, 2], { noPlayer: 1, noRow: 4, brand: 0 }]);
  assert.match(said, /not in the December table any more: 4\. .*\n  "The backup": 1\n  "The copy": 2\nLOOK: claims still without a player, left out: 1/); assert.ok(!/player1|player2|recGone/.test(said));
  const got = (key) => dry.counts.get(key)?.exact;
  assert.deepEqual([got("ZYRA|19D"), got("TC|19D"), got("TC|30D"), got("ZYRA|24D")], [1, 1, 1, 1]);
  for (const key of ["TC|Birthday", "ZYRA|Birthday", "TC|24D"]) assert.equal(dry.counts.get(key), undefined, "no tick, amount or status of a backup row");
  assert.deepEqual([dry.counts.get("TC|Grace Activated"), dry.counts.get("ZYRA|Grace Activated"), dry.hand], [before.get("TC|Grace Activated"), before.get("ZYRA|Grace Activated"), 1]);
  await script(w, "save"); await w.pass(5 * MIN);
  assert.deepEqual([dates(w, id)["Last 19D"], dates(w, id)["Last 24D"], dates(w, two, T.TC)["Last 19D"], dates(w, two, T.TC)["Last 30D"]], [AT - 9 * DAY, AT - 5 * DAY, AT - 8 * DAY, AT - 7 * DAY], "the time of the claim log");
  assert.deepEqual([(await day(w)).differ, (await listed(w)).length], [0, 0], "the daily check knows whose they are");
  assert.ok(!w.writes().some((call) => [BACKUP, COPY].includes(call.table)));
});
test("the script: Grace Period activations of removed December rows come from the backups, each record ID once, with the time in Created on", async (t) => {
  const { w, id, two } = await filledWorld(t), copied = ms("2026-12-28T23:00:00"), before = (await script(w, "dry")).counts, exact = (counts, key) => counts.get(key).exact;
  const put = (table, id, time, over = {}) => w.row(table, { Username: "player1", Brand: "RM", Inquiry: ["Grace Period"], Status: "Activated", "Created on": ms(time), ...over }, { id, createdAt: copied });
  put(NEWEST, "recGrace0001", "2026-12-18T14:05:00"); put(OLDER, "recGrace0001", "2026-12-19T09:00:00"); // in both: once, the newest backup
  put(OLDER, "recGrace0002", "2026-12-17T08:30:00", { Username: "player2", Brand: "JOM" }); // only in the older one
  put(NEWEST, "recGrace0002", "2026-12-17T08:30:00", { Username: "player2", Brand: "JOM", Status: "Not given" }); // and something else in the newer one: counted, and shown
  put(NEWEST, "recGrace0005", "2026-12-16T08:00:00", { Status: "Given", "Claim Secret": true }); put(OLDER, "recGrace0005", "2026-12-16T08:00:00"); // claimed since then
  put(OLDER, "recGrace0006", "2026-12-15T08:00:00"); put(OLDER, "recGrace0007", "2026-12-15T09:00:00", { Username: "" }); // only in the older one; and without a player
  put(NEWEST, "recGrace0003", "2026-12-19T10:00:00", { Status: "Given" }); put(NEWEST, "recGrace0004", "2026-12-19T11:00:00", { Inquiry: ["TOP LTV"] });
  // Still in the December table, whatever its status is there: the backups are not asked.
  for (const status of ["Not given", "Activated"]) { const c = w.openCase({ Username: "player2", Brand: "JOM", Inquiry: ["Grace Period"], Status: status }, { createdAt: ms("2026-12-12T09:00:00") }); put(NEWEST, c, "2026-12-22T09:00:00", { Username: "player2", Brand: "JOM" }); put(OLDER, c, "2026-12-23T09:00:00", { Username: "player2", Brand: "JOM" }); }
  const dry = await script(w, "dry"), said = w.said.join("\n");
  assert.deepEqual([dry.graceBackups, exact(dry.counts, "ZYRA|Grace Activated") - exact(before, "ZYRA|Grace Activated"), exact(dry.counts, "TC|Grace Activated") - exact(before, "TC|Grace Activated")], [[1, 4], 3, 2]);
  assert.deepEqual([dry.changed, dry.grace], [{ all: 2, claimed: 1 }, { tables: 3, backups: 4, noPlayer: 0, noPlayerBackups: 1 }]);
  assert.match(said, /not in the December table any more: 5\. Found in\n  "Newest": 1\n  "Older": 4\n.*: 2 \(claimed: 1, not claimed: 1\)\. They are counted\n.*: 3 from the tables \+ 4 from the backups = 7\. .*left out: 0 \+ 1\n/); assert.ok(!/player1|player2|recGrace/.test(said));
  await script(w, "save"); await w.pass(5 * MIN);
  assert.deepEqual([dates(w, id)["Grace Activated"], dates(w, two, T.TC)["Grace Activated"]], [ms("2026-12-18T14:05:00"), ms("2026-12-17T08:30:00")]);
  assert.equal((await script(w, "dry")).would.all, 0); assert.ok(!w.writes().some((call) => [NEWEST, OLDER].includes(call.table)));
});
test("the script: of an activation that changed in newer backups, the newest one says if it was claimed", async (t) => {
  const { w } = await filledWorld(t), put = (table, over) => w.row(table, { Username: "player1", Brand: "RM", Inquiry: ["Grace Period"], "Created on": ms("2026-12-16T08:00:00"), ...over }, { id: "recGrace0009" });
  put(NEWEST, { Status: "Given", "Claim Secret": true }); put(COPY, { Status: "Not given" }); put(OLDER, { Status: "Activated" });
  const dry = await script(w, "dry", { graceBackups: [{ name: "Newest", table: NEWEST }, { name: "The copy", table: COPY }, { name: "Older", table: OLDER }] });
  assert.deepEqual([dry.graceBackups, dry.changed], [[0, 0, 1], { all: 1, claimed: 1 }]);
});
test("the script: a backup table that cannot be read, or is empty, stops it", async (t) => {
  const { w } = await filledWorld(t); await script(w, "dry");
  for (const [table, name] of [[BACKUP, "The backup"], [COPY, "The copy"], [NEWEST, "Newest"], [OLDER, "Older"]]) {
    w.onLark = (call) => (call.table === table ? new Response(JSON.stringify({ code: 1254041, msg: "TableIdNotFound" }), { headers: { "content-type": "application/json" } }) : null);
    for (const mode of ["dry", "save"]) await assert.rejects(script(w, mode), new RegExp(`The backup table "${name}" .* could not be read: .*Nothing was written`));
  }
  w.onLark = null; const rows = w.tables[COPY]; w.tables[COPY] = new Map(); await assert.rejects(script(w, "dry"), /"The copy" .* is empty/); w.tables[COPY] = rows; w.tables[OLDER].clear(); await assert.rejects(script(w, "dry"), /"Older" .* is empty/); assert.equal(dateWrites(w).length, 0);
});
test("the script: a day-only claim of December gets the time of its case, only when that is in the same shift", async (t) => {
  const { w, id } = await filledWorld(t), old = (at, made, inquiry) => { const c = w.openCase({ Inquiry: [inquiry], "Claim Secret": true, "Released amount": 40 }, { createdAt: ms(made) }); w.oldClaim(40, { case_id: c, inquiry, at: ms(at), source: "December" }); return c; };
  old("2026-12-02T00:00:00", "2026-12-02T00:05:00", "19D"); old("2026-12-03T00:00:00", "2026-12-03T23:59:00", "Birthday");
  const dry = await script(w, "dry"); assert.deepEqual([dry.only, dry.stop, dry.hand], [{ all: 3, december: 2, cased: 2 }, false, 1]); assert.match(w.said.join("\n"), /from 01\/12\/2026 or later: 2\. With the time of their case, in the same shift: 2\. Not known: 0/);
  await script(w, "save"); await w.pass(5 * MIN); const right = { ...RIGHT, "Last 19D": ms("2026-12-02T00:05:00"), "Last Birthday": ms("2026-12-03T23:59:00") }; assert.deepEqual(dates(w, id), right);
  assert.equal((await script(w, "dry")).would.all, 0); const last = await day(w); assert.deepEqual([last.differ, last.hand, (await listed(w)).length], [0, 3, 0], "not listed every day because the claim database has 00:00");
  // The case of a moment before the day, or of the next day at 08:00, when the next shift starts: not guessed.
  old("2026-12-05T00:00:00", "2026-12-04T23:59:00", "24D"); old("2026-12-05T00:00:00", "2026-12-06T08:00:00", "30D");
  const again = await script(w, "dry"); assert.deepEqual([again.only, again.stop], [{ all: 5, december: 4, cased: 2 }, true]); assert.match(w.said.join("\n"), /Not known: 2\n    24D: the case is 1 day before the claim, no claim of the same bonus on a later day\n    30D: the case is 1 day after the claim, no claim [\s\S]*STOP: 2 old claims from 01\/12\/2026/);
  // The case is gone, and there is a claim of the same bonus: on the same day it can still be the last one, on a later day it cannot.
  w.oldClaim(40, { case_id: "recGone00031", username: "player1", brand: "RM", inquiry: "24D", at: ms("2026-12-04T00:00:00"), source: "December" }); w.claimLine(w.openCase({ Inquiry: ["30D"], "Claim Secret": true }), 18, { program: "riskPlayer", inquiry: "30D", at: ms("2026-12-05T18:00:00") });
  assert.deepEqual((await script(w, "dry")).unknownDays.map(({ bonus, days, later }) => [bonus, days, later]).sort(), [["24D", null, true], ["24D", -1, false], ["30D", 1, false]]); assert.match(w.said.join("\n"), /24D: the case is not in the December table, the player has a claim of the same bonus on a later day/);
  const writes = dateWrites(w).length; await assert.rejects(script(w, "save"), /only a day/); assert.equal(dateWrites(w).length, writes);
});
test("the script: a claim in the night has the day of the shift: it gets the time of its case, up to 07:59 of the next day", async (t) => {
  const { w, id } = await filledWorld(t), old = (at, made, inquiry) => w.oldClaim(40, { case_id: w.openCase({ Inquiry: [inquiry], "Claim Secret": true, "Released amount": 40 }, { createdAt: ms(made) }), inquiry, at: ms(at), source: "December" });
  old("2026-12-02T00:00:00", "2026-12-03T07:59:59", "19D"); old("2026-12-03T00:00:00", "2026-12-03T00:00:00", "Birthday"); old("2026-11-30T00:00:00", "2026-12-01T03:00:00", "24D"); // the last shift of November too
  const dry = await script(w, "dry"); assert.deepEqual([dry.only, dry.stop, dry.unknownDays], [{ all: 4, december: 3, cased: 3 }, false, []]);
  await script(w, "save"); await w.pass(5 * MIN); assert.deepEqual(dates(w, id), { ...RIGHT, "Last 19D": ms("2026-12-03T07:59:59"), "Last Birthday": ms("2026-12-03T00:00:00"), "Last 24D": ms("2026-12-01T03:00:00") });
  assert.deepEqual([(await day(w)).differ, (await listed(w)).length], [0, 0]);
});
test("the script: a claim that was left out because of a backup is listed by the daily check only when the script says so", async (t) => {
  for (const newer of [false, true]) {
    const { w, id } = await filledWorld(t), line = (caseId, inquiry, at, program) => w.claimLine(caseId, 18, { program, inquiry, at });
    // Two bonuses open on one case, and the row has one. And a case where the row has nothing: the app never hears of that one.
    w.row(COPY, { Username: "player1", Brand: "RM", Inquiry: ["24D"], "Claim Secret": true }, { id: "recGone00021" }); line("recGone00021", "24D", AT - 9 * HOUR, "riskPlayer"); line("recGone00021", "30D", AT - 9 * HOUR, "other");
    w.row(COPY, { Username: "player1", Brand: "RM", Inquiry: [], "Claim Secret": false }, { id: "recGone00022" }); line("recGone00022", "19D", AT - 9 * HOUR, "riskPlayer");
    if (newer) line(w.openCase({ Inquiry: ["30D"], "Claim Secret": true }), "30D", AT - 8 * HOUR, "riskPlayer");
    const { newest } = await script(w, "dry"); assert.deepEqual(newest, { ticked: 0, later: 0, not: 2, listed: newer ? 0 : 1 }); assert.match(w.said.join("\n"), newer ? /would list: 0\n/ : /would list: 1\n/);
    await script(w, "save"); await w.pass(5 * MIN); assert.deepEqual([dates(w, id)["Last 24D"], dates(w, id)["Last 30D"], dates(w, id)["Last 19D"]], [AT - 9 * HOUR, newer ? AT - 8 * HOUR : undefined, undefined]);
    assert.equal((await day(w)).differ, newer ? 0 : 1);
  }
});
test("the script: a claim that another agent undid stays open in the claim log: shown when the row is not ticked", async (t) => {
  const { w, id } = await filledWorld(t), line = (caseId, at, over = {}) => { w.claimLine(caseId, 18, { program: "riskPlayer", inquiry: "19D", at, ...over }); return caseId; };
  // Amy claims, Bob undoes it as the widget does: the row is empty again, Amy's line stays open.
  const back = (caseId, agentName) => w.claimBook.saveUndo({ agentName, accountKey: "lc1", brand: "RM", caRecordId: caseId, chatId: "CHAT1", threadId: `TH-${caseId}`, eventTime: AT - HOUR, remove: true });
  await back(line(w.openCase(), AT - 5 * HOUR), "Bob"); await back(line(w.openCase(), AT - 5 * HOUR), "Amy"); // her own undo closes it
  // The same, and then Bob claims another bonus on the case: the row is ticked, but for that one. Both bonuses in the row: right.
  const next = line(w.openCase({ Inquiry: ["24D"], "Claim Secret": true }), AT - 5 * HOUR); await back(next, "Bob"); line(next, AT - MIN, { agent: "Bob", inquiry: "24D" });
  const both = line(w.openCase({ Inquiry: ["19D", "24D"], "Claim Secret": true }), AT - 10 * HOUR); line(both, AT - 10 * HOUR, { program: "other", inquiry: "24D" });
  w.row(COPY, { Username: "player1", Brand: "RM", Inquiry: ["24D"], "Claim Secret": true }, { id: line("recGone00014", AT - 11 * HOUR) });
  line(w.openCase({ Inquiry: ["19D"], "Claim Secret": true }), AT - 9 * HOUR); // ticked: nothing to show
  line(w.openCase({ Inquiry: ["Moon Bonus"] }), AT - 6 * HOUR, { inquiry: "Moon Bonus" }); // gets no date
  w.row(COPY, { Username: "player1", Brand: "RM", "Claim Secret": false }, { id: line("recGone00011", AT - 7 * HOUR) }); w.row(COPY, { Username: "player1", Brand: "RM", Inquiry: ["19D"], "Claim Secret": true }, { id: line("recGone00012", AT - 8 * HOUR) });
  line("recGone00013", AT - 9 * HOUR); w.claimLine("recGone00013", -18, { program: "undo:riskPlayer", inquiry: "19D", at: AT - 8 * HOUR }); // undone, and without a row
  // What the newest backup says about the two that are only in a backup: one is ticked there, the other claim is as new as the newest row of that copy.
  w.row(NEWEST, { Username: "player1", Brand: "RM", Inquiry: ["19D"], "Claim Secret": true }, { id: "recGone00014" }); w.row(OLDER, { Username: "player1", Brand: "RM", Inquiry: ["19D"] }, { id: "recGone00014" });
  w.row(OLDER, { Username: "player1", Brand: "RM", Inquiry: ["19D"] }, { id: "recGone00011", createdAt: AT - 9 * HOUR });
  const olderIs = (at) => { for (const row of w.tables[OLDER].values()) if (row.record_id !== "recGone00011") row.created_time = at; }; olderIs(AT - 7 * HOUR);
  const dry = await script(w, "dry"), said = w.said.join("\n"); assert.deepEqual(dry.newest, { ticked: 1, later: 1, not: 0, listed: 0 }); assert.match(said, /: 0 without the claim, left out; 1 with the claim, counted; 1 claimed after that copy was made, counted\n  of those left out, the daily check would list: 0\n/);
  assert.deepEqual([dry.unticked, dry.otherBonus, dry.undoneGone, dry.left.noRow], [{ december: 1, backup: 1 }, { december: 1, backup: 1 }, 1, 3]);
  assert.match(said, /LOOK: claims that are open in the claim log, but the row has no tick at Claim Secret: 1 in the December table, 1 in a backup\nLOOK: claims that are open in the claim log, but the row is ticked for another bonus: 1 in the December table, 1 in a backup\n[\s\S]*every claim undone that are not in the December table any more: 1\n/);
  await script(w, "save", { question: async () => "no" }).catch(() => {}); assert.match(w.said.join("\n"), /not ticked in the row: 2, ticked for another bonus: 2, of these left out: 2\n.*not claimed: 0\n/, "shown again before YES");
  assert.equal(dry.counts.get("ZYRA|19D").exact, 5, "left out when the December row does not have it");
  // --save writes no date for them, and one that is saved in its row later comes in with the next --save.
  await script(w, "save"); await w.pass(5 * MIN); assert.equal(dates(w, id)["Last 19D"], AT - 7 * HOUR);
  // That copy has a row that is newer than the claim, and the other backup is not ticked for this bonus either: both left out. Not in the older one: the next backup says.
  olderIs(AT - 7 * HOUR + 1); w.tables[NEWEST].get("recGone00014").fields.Inquiry = ["24D"]; const without = await script(w, "dry"); assert.deepEqual([without.newest, without.counts.get("ZYRA|19D").exact], [{ ticked: 0, later: 0, not: 2, listed: 0 }, 3]);
  olderIs(AT - 7 * HOUR); w.tables[OLDER].delete("recGone00011"); assert.deepEqual((await script(w, "dry")).newest, { ticked: 0, later: 0, not: 2, listed: 0 });
  Object.assign(w.tables[T.ca].get(next).fields, { Inquiry: ["19D", "24D"] }); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN); assert.equal(dates(w, id)["Last 19D"], AT - 5 * HOUR);
});
test("the script: says why a ticked case without a line in the claim log is or is not ticked by hand", async (t) => {
  const { w } = await filledWorld(t), tick = (inquiry, day, over = {}) => w.openCase({ Inquiry: [inquiry], "Claim Secret": true, ...over }, { createdAt: ms(`2026-12-${day}T10:00:00`) });
  w.oldClaim(40, { case_id: tick("19D", "03"), inquiry: "19D", at: ms("2026-12-03T10:00:00"), source: "December" }); w.oldClaim(40, { case_id: tick("19D", "06"), inquiry: "19D", at: ms("2026-12-06T10:00:00"), source: "December" });
  tick("21D", "07"); tick("24D", "08", { Username: "" }); tick("24D", "02");
  const dry = await script(w, "dry"); assert.deepEqual([dry.ticked, dry.hand], [{ old: [2, 1], hand: [2, 1], none: [1, 1], unknown: [1, 1] }, 2]);
  assert.match(w.said.join("\n"), /without an open claim in the claim log: 6 \(4\)[\s\S]*in the old claims: 2 \(1\), ticked by hand: 2 \(1\), no bonus with a date column: 1 \(1\), no player or time: 1 \(1\)/);
});
test("the script: undo afterwards goes back to an old claim; an old claim never replaces a newer date", async (t) => {
  const { w, id } = await filledWorld(t), c = w.openCase(), at = await claim(w, c, "TOP LTV"); await w.pass(MIN);
  await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN); assert.equal(dates(w, id)["Last TOP LTV"], at);
  await undo(w, c); await w.pass(MIN); assert.equal(dates(w, id)["Last TOP LTV"], RIGHT["Last TOP LTV"]);
  await undo(w, w.logged); await w.pass(MIN); assert.equal(dates(w, id)["Last 7D"], ms("2026-07-05T10:00:00"));
});
test("the script: a claim and an undo made while it writes stay right", async (t) => {
  const { w, id } = await filledWorld(t), c = w.openCase(), player = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" }; let at = 0;
  await script(w, "dry");
  w.onLark = async (call) => { if (call.kind === "batch" && call.table === T.ZYRA && !at) { at = Date.now(); await ledger(w).date({ player, what: "event", caseId: c, kind: "claim", inquiry: ["TOP LTV"], at }); await ledger(w).date({ player, what: "event", caseId: w.logged, kind: "undo", at }); } };
  await script(w, "save"); await w.pass(5 * MIN); assert.deepEqual(dates(w, id), { ...RIGHT, "Last TOP LTV": at, "Last 7D": ms("2026-07-05T10:00:00") });
});
test("the script: a case that was unticked, or an activation that was undone, after it read the tables, does not come back", async (t) => {
  const { w, two } = await filledWorld(t), player = { username: "player2", brand: "JOM" }, c = w.openCase({ Username: "player2", Brand: "JOM" });
  await w.save(w.hand, { username: "player2", brand: "JOM", inquiry: ["14D"], claimSecret: false }); await w.settle();
  await send(w, c, { activated: true }, Date.now(), player); await send(w, c, { remove: true, activation: true }, Date.now() + 1, player); await w.pass(2 * MIN);
  const cases = [{ caseId: w.hand, log: {}, hand: { "14D": AT - DAY } }, { caseId: c, log: {}, act: AT - DAY }];
  const { answers } = await w.api("datefill", { mode: "save", players: [{ player, cases }] }); await w.pass(5 * MIN); assert.deepEqual([answers[0].columns, dates(w, two, T.TC)], [[], {}]);
});
test("the script: an activation the app saw itself keeps its exact time", async (t) => {
  const { w, id } = await filledWorld(t), c = w.openCase({ Inquiry: ["Grace Period"], Status: "Activated" }, { createdAt: AT - 2 * HOUR }), at = await activate(w, c); await w.pass(MIN);
  await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN); assert.equal(dates(w, id)["Grace Activated"], at);
});
test("while the Player Profile itself is not written, no date is either", async (t) => {
  const w = await start(t, { write: false }); const id = w.player(), player = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" };
  assert.deepEqual(await ledger(w).date({ player, what: "event", caseId: "recCase00001", kind: "claim", inquiry: ["7D"], at: AT }), { off: true }); await w.pass(HOUR); assert.deepEqual(dates(w, id), {});
});
test("the script: the player's own write waits while the rows are written together", async (t) => {
  const { w, id } = await filledWorld(t), c = w.openCase(), player = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" }; await script(w, "dry"); let at = 0, between = -1;
  w.onLark = async (call) => { if (call.kind === "batch" && call.table === T.ZYRA && !at) { at = Date.now(); await ledger(w).date({ player, what: "event", caseId: c, kind: "claim", inquiry: ["19D"], at }); w.offset += 10 * SEC; await ledger(w).run(); between = w.writes().filter((one) => one.kind === "update").length; } };
  await script(w, "save"); await w.pass(5 * MIN); assert.deepEqual([between, dates(w, id)["Last 19D"]], [0, at]);
});
test("the script: an old claim that was undone in the app later is left out", async (t) => {
  const { w } = await filledWorld(t); w.oldClaim(50, { case_id: "recOldGone1", inquiry: "19D", at: AT - 60 * DAY }); w.claimLine("recOldGone1", -50, { program: "undo:19d", at: AT - DAY });
  const dry = await script(w, "dry"); assert.equal(dry.counts.get("ZYRA|19D"), undefined);
});
test("the script: rows that cannot be written together are written by the app, one by one", async (t) => {
  const { w, id, two } = await filledWorld(t); await script(w, "dry");
  w.onLark = (call) => (call.kind === "batch" ? new Response(JSON.stringify({ code: 1254043, msg: "RecordIdNotFound" }), { headers: { "content-type": "application/json" } }) : null);
  const got = await script(w, "save"); assert.deepEqual([got.saved.alone, got.after.all, dates(w, id), "Last 14D" in dates(w, two, T.TC)], [2, 0, RIGHT, true]);
});
test("the script: old claims of December with only a day stop --save", async (t) => {
  const { w, id } = await filledWorld(t); w.oldClaim(40, { inquiry: "19D", at: ms("2026-12-02T00:00:00") });
  const dry = await script(w, "dry"); assert.deepEqual([dry.only.december, dry.stop], [1, true]); assert.match(w.said.join("\n"), /STOP: 1 old claim from 01\/12\/2026/);
  await assert.rejects(script(w, "save"), /only a day/); assert.deepEqual([dates(w, id), dateWrites(w).length], [{}, 0]);
  await script(w, "save", { dayOnlyOk: true }); await w.pass(5 * MIN); assert.equal(dates(w, id)["Last 19D"], ms("2026-12-02T00:00:00"));
});
test("the script: no dry run, no YES, or the setting off: nothing is written", async (t) => {
  const { w } = await filledWorld(t); await assert.rejects(script(w, "save"), /no dry run/);
  await script(w, "dry"); await assert.rejects(script(w, "save", { question: async () => "no" }), /Not confirmed/);
  w.datesOn(false); const dry = await script(w, "dry"); assert.deepEqual([dry.would, dry.counts.get("ZYRA|7D").exact], [null, 2]); await assert.rejects(script(w, "save"), /not "on"/); assert.equal(dateWrites(w).length, 0);
});
test("the script: a player without a profile row is kept, and written when the row is there", async (t) => {
  const { w } = await filledWorld(t); w.oldClaim(50, { username: "later1", inquiry: "7D", at: AT - 30 * DAY }); await script(w, "dry"); const got = await script(w, "save"); assert.equal(got.saved.noRow, 1);
  const id = w.player({ fields: { Username: "later1" } }), f = await start2(w); await w.pass(f + 10 * MIN); assert.equal(dates(w, id)["Last 7D"], AT - 30 * DAY);
});
test("the script: a player with only an activation and no profile row: written by the daily check when the row is there", async (t) => {
  const { w } = await filledWorld(t); w.row(JULY, { Username: "later2", Brand: "RM", Inquiry: ["Grace Period"], Status: "Activated", "Created on": "2026/07/10 15:00" });
  await script(w, "dry"); const got = await script(w, "save"); assert.equal(got.saved.noRow, 1);
  await w.pass(await start2(w) + 5 * MIN); // one check before the row is there
  const id = w.player({ fields: { Username: "later2" }, createdAt: Date.now() }); await w.pass(2 * HOUR); assert.deepEqual(dates(w, id), {});
  const last = await day(w); await w.pass(10 * MIN); assert.deepEqual([dates(w, id), last.differ, await listed(w)], [{ "Grace Activated": ms("2026-07-10T15:00:00") }, 0, []]);
});
test("the daily check: only new profile rows are asked about an activation; one that does not answer is asked again the next day", async (t) => {
  const { w } = await filledWorld(t); w.row(JULY, { Username: "later2", Brand: "RM", Inquiry: ["Grace Period"], Status: "Activated", "Created on": "2026/07/10 15:00" });
  w.player({ fields: { Username: "old1" } }); await w.pass(2 * HOUR); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  const check = async (fails) => { const wait = await start2(w), { datesOf } = w.hub, asked = []; w.hub.datesOf = async (player) => { if (player.username !== "player2") asked.push(player.username); /* player2: a date ticked by hand, always asked */ if (fails && player.username === "later2") throw new Error("away"); return datesOf(player); }; await w.pass(wait + 15 * MIN); return asked; };
  const id = w.player({ fields: { Username: "later2" }, createdAt: Date.now() + HOUR }); await w.pass(2 * HOUR);
  assert.deepEqual([await check(true), (await w.hub.overview()).daily.last.dates.differ, dates(w, id)], [["later2"], 0, {}]);
  await w.pass(3 * DAY); // nobody looked for some days: it is not forgotten
  assert.deepEqual([await check(false), dates(w, id)], [["later2"], { "Grace Activated": ms("2026-07-10T15:00:00") }]);
  w.player({ fields: { Username: "later3" }, createdAt: Date.now() }); await w.pass(2 * HOUR); assert.deepEqual(await check(false), ["later3"]);
  await w.pass(2 * DAY); assert.deepEqual(await check(false), [], "without an activation: not asked every day");
});
const start2 = async (w) => { w.dailyOn = true; w.restart(); await w.hub.plan(); return nextCheck(Date.now()) - Date.now(); };

// ---- the daily check ----
const day = async (w) => { await w.pass(await start2(w) + 5 * MIN); return (await w.hub.overview()).daily.last.dates; };
const listed = async (w) => (await problems(w)).filter((item) => item.code === "dates");
test("the daily check: all right; by hand is not listed; a date that differs is, once for each row", async (t) => {
  const { w, id, two } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  assert.deepEqual([await day(w), await listed(w)], [{ differ: 0, hand: 1, gone: 0, undone: 0, waiting: 0 }, []]);
  w.profile(id)["Last 7D"] = AT - 9 * DAY; delete w.profile(two, T.TC)["Last 14D"]; await w.pass(2 * HOUR);
  assert.equal((await day(w)).differ, 1); const [item] = await listed(w); assert.deepEqual([item.id, item.kind, item.brand], [`dates:${id}`, "check", "RM"]);
  assert.match(item.reason, /Last 7D: profile 21\/12\/2026 10:00, claim database 30\/12\/2026 07:00/); assert.ok(!item.reason.includes("player1"));
  assert.equal(w.profile(id)["Last 7D"], AT - 9 * DAY, "never corrected");
  await w.api("resolve", { id: item.id, how: "accept" }); assert.deepEqual(await listed(w), []); await day(w); assert.deepEqual(await listed(w), [], "taken off by the admin");
  w.profile(id)["Last 7D"] = AT - 8 * DAY; await w.pass(2 * HOUR); await day(w); assert.equal((await listed(w)).length, 1, "another date: listed again");
  w.profile(id)["Last 7D"] = RIGHT["Last 7D"]; await w.pass(2 * HOUR); await day(w); assert.deepEqual(await listed(w), []);
});
test("the daily check: before --save, or with the setting off, no dates are compared", async (t) => {
  const { w } = await filledWorld(t); assert.deepEqual([await day(w), await listed(w)], [undefined, []]);
});
test("the daily check: a claim that another agent undid is counted in one number, not listed; a real difference still is", async (t) => {
  const { w, id } = await filledWorld(t), open = (over, inquiry, at) => { const c = w.openCase(over); w.claimLine(c, 18, { program: "riskPlayer", inquiry, at }); return c; };
  open({ Inquiry: ["19D"] }, "19D", AT - HOUR); open({ Inquiry: ["Birthday"], "Claim Secret": true }, "24D", AT - 2 * HOUR); // no tick; a tick for another bonus
  await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN); assert.deepEqual([dates(w, id)["Last 19D"], dates(w, id)["Last 24D"]], [undefined, undefined]);
  let last = await day(w); assert.deepEqual([last.differ, last.undone, (await listed(w)).length], [0, 2, 0]);
  // Neither what the row says nor what the claim log says: listed. The date of the claim log itself is right too.
  w.profile(id)["Last 24D"] = AT - 9 * DAY; w.profile(id)["Last 19D"] = AT - HOUR; await w.pass(2 * HOUR); last = await day(w); assert.deepEqual([last.differ, last.undone], [1, 0]);
  assert.match((await listed(w))[0].reason, /Last 24D: profile/); assert.ok(!/Last 19D/.test((await listed(w))[0].reason));
  // An older claim that its row does have is what the date must be.
  delete w.profile(id)["Last 24D"]; delete w.profile(id)["Last 19D"]; open({ Inquiry: ["19D"], "Claim Secret": true }, "19D", AT - 5 * HOUR); await w.pass(2 * HOUR);
  last = await day(w); assert.deepEqual([last.differ, last.undone], [1, 1]); assert.match((await listed(w))[0].reason, /Last 19D: profile empty/);
});
test("the daily check: a claim on another site is in the database but not in the profile: listed, and --save repairs it", async (t) => {
  const { w, id } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  const c = w.openCase({ Inquiry: ["24D"], "Claim Secret": true }); w.claimLine(c, 18, { program: "riskPlayer", inquiry: "24D", at: AT - HOUR }); assert.equal((await day(w)).differ, 1); assert.match((await listed(w))[0].reason, /Last 24D: profile empty/);
  await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN); assert.equal(dates(w, id)["Last 24D"], AT - HOUR); assert.equal((await day(w)).differ, 0);
});
test("the daily check: a claim of a moment ago is still on its way and is not listed", async (t) => {
  const { w } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  w.claimLine(w.openCase({ Inquiry: ["24D"], "Claim Secret": true }), 18, { program: "riskPlayer", inquiry: "24D", at: Date.now() + await start2(w) }); assert.equal((await day(w)).differ, 0); assert.equal((await day(w)).differ, 1);
});
test("the rows of Customer Approaching are deleted: the daily check still knows whose claims they were, and lists nothing", async (t) => {
  const { w, id } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  const c = w.openCase(), at = await claim(w, c, "30D"); w.claimLine(c, 18, { program: "riskPlayer", inquiry: "30D", at }); await w.pass(HOUR);
  w.tables[T.ca].clear(); const last = await day(w); assert.deepEqual([last.differ, (await w.hub.overview()).daily.last.lost, await problems(w)], [0, 0, []]);
  w.profile(id)["Last 30D"] = 1; await w.pass(2 * HOUR); assert.equal((await day(w)).differ, 1, "and it still sees a wrong date");
  // A claim nobody ever told the app about is still listed when its row is not there.
  w.claimLine("recNobody01", 30); await day(w); assert.ok((await problems(w)).some((item) => item.id === "lost:claims"));
});
test("a claim that is gone from the claim database too is not listed: the app remembers it", async (t) => {
  const { w, id } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); await w.pass(5 * MIN);
  const c = w.openCase(), at = await claim(w, c, "19D"); await w.pass(MIN); assert.deepEqual([(await day(w)).gone, await listed(w), dates(w, id)["Last 19D"]], [1, [], at]);
});
test("the claim log Worker is still the old version: said once, and the other parts of the check go on", async (t) => {
  const { w } = await filledWorld(t); await script(w, "dry"); await script(w, "save"); w.claimBook.claimdates = undefined;
  await day(w); const [item] = (await problems(w)).filter(({ id }) => id === "daily:dates"); assert.match(item.reason, /Deploy it first/); assert.ok((await w.hub.overview()).daily.last.added >= 0);
  delete w.claimBook.claimdates; await day(w); assert.ok(!(await problems(w)).some(({ id }) => id === "daily:dates"));
});
test("\"OK, seen\" works for a claim on an empty row (it went to the wrong place before)", async (t) => {
  const w = await start(t, { inquiries: true }); w.player(); const c = w.openCase(); w.claimLine(c, 18); await day(w);
  const [item] = (await problems(w)).filter((one) => one.code === "empty"); assert.equal(item.id, `empty:${c}`); await w.api("resolve", { id: item.id, how: "accept" }); assert.ok(!(await problems(w)).some((one) => one.code === "empty")); await day(w); assert.ok(!(await problems(w)).some((one) => one.code === "empty"));
});
test("every bonus with a counter has a date", () => { assert.equal(new Set(DATED).size, 17); });
