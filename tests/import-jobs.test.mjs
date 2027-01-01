// The jobs Worker (jobs-server/): the three import scripts inside Cloudflare, without keys. The real scripts and the real Workers'
// code on a fake Lark; made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SECRET as CLAIM_SECRET, URL_, world as claimWorld } from "./claim-world.mjs";
import { SECRET, Storage, T, world as profileWorld } from "./profile-world.mjs";
import { answer } from "../claim-server/src/routes.js";
import { askInside } from "../profile-server/src/routes.js";
import { larkInside, lean } from "../profile-server/src/inside.js";
import { JobRunner, parse, quietUntil, TURN_MS } from "../jobs-server/src/runner.js";
import { JOBS, mayAsk } from "../jobs-server/src/jobs.js";
import { createdOn, oldClaims, MONTHS, personOf } from "../scripts/old-claims.mjs";
import { EARLY, PROFILE_TABLES } from "../scripts/old-claims-early.mjs";
import { INQUIRY_TABLE, inquiryLeftOut, LEFT_OUT_MONTHS } from "../scripts/inquiry-left-out.mjs";
import { OLD } from "../scripts/inquiry-catchup.mjs";
import { bonusDates } from "../scripts/bonus-dates.mjs";
import { initEnv, toDisplay } from "../functions/_lib/lark.js";
import { inquiriesOf } from "../functions/_lib/inquiry-groups.js";
import { isHiddenPath } from "../functions/_middleware.js";

const MIN = 60_000, HOUR = 60 * MIN, TITLE = "Old Claims 1", ms = (text) => Date.parse(`${text}+08:00`);
const CASES = ["Claim Secret", "Released amount", "Date Claim", "Created Date", "Username", "Brand", "Agent Name", "Inquiry", "Chat ID", "Thread ID", "LiveChat Account", "link", "Created on"];

// A runner on its own storage. w.clock: the time; it moves with every pause and, when `slow` is set, with every question.
function runnerOn(w, { profile, claims, time, move, slow = 0 }) {
  const storage = new Storage(); w.said = []; w.asked = []; w.slow = slow; let number = 1_000;
  const note = (kind, job) => async (...input) => { w.asked.push([kind, ...input]); if (w.slow) await move(w.slow); await w.onAsk?.(kind, ...input); return structuredClone(await job(...input)); };
  const tools = {
    storage, now: time, sleep: async (wait) => { await move(wait); }, print: (text) => w.said.push(text), number: () => String(number += 1),
    profile: { ask: note("profile", profile.ask), fields: note("fields", profile.fields), page: note("page", profile.page) }, claims: note("claims", claims),
  };
  w.jobs = { storage, set: (setting) => { w.setting = setting; w.runner = new JobRunner({ ...tools, setting }); return w.runner; } }; // like a deploy: a new object on the same storage
  // Ticks and alarms until nothing is running any more.
  w.go = async (setting, { turns = 400 } = {}) => {
    if (setting) w.jobs.set(setting);
    await w.runner.tick();
    for (let i = 0; i < turns; i++) { if (!(await storage.get("run"))) return storage.get("last"); const at = storage.alarmAt; if (at === null) { await w.runner.tick(); continue; } if (at > time()) await move(at - time()); storage.alarmAt = null; w.turns = (w.turns || 0) + 1; await w.runner.turn(); }
    throw new Error(`It did not end: ${w.said.at(-1)}`);
  };
  w.notes = () => storage.sql.exec("SELECT COUNT(*) AS n FROM notes").toArray()[0].n;
  return w;
}
// April to June: the claim world with the tables of these months. The numbers are made to be the expected ones.
async function claimsWorld(t, options = {}) {
  const w = claimWorld(t); let n = 0;
  w.now = ms("2027-01-02T10:00:00");
  w.sheet.tabs.push(w.sheet.tab("old001", TITLE, 2, 200, 20));
  for (const { table, total } of [...MONTHS, ...EARLY]) w.monthly.set(table, { rows: new Map(), columns: total ? ["Username", "Brand", "Total Claim"] : CASES });
  for (const { table } of PROFILE_TABLES) w.monthly.set(table, { rows: new Map(), columns: ["Username", "Brand", "Total Claim"] });
  const add = (table, fields, made = 1) => { const id = `recMade${String(++n).padStart(5, "0")}`; w.monthly.get(table).rows.set(id, { record_id: id, created_time: made, fields }); return id; };
  w.june = (fields = {}) => add(EARLY[2].table, { "Claim Secret": true, "Released amount": 10, "Created Date": ms("2026-06-05T00:00:00"), "Created on": [{ type: "text", text: "2026/06/05 09:30" }], Username: [{ type: "text", text: "player9" }], Brand: "RM", "Agent Name": "Amy", "PIC.": [{ id: "ou_1", name: "x", en_name: "Amy B", email: "a@x" }], Inquiry: "TOP P&L", ...fields });
  w.total = (month, amount) => add(EARLY[month].table, { Username: "player9", Brand: "RM", "Total Claim": { type: 2, value: [amount] } });
  w.profileRow = () => add(PROFILE_TABLES[0].table, { Username: "player9", Brand: "RM", "Total Claim": -5 }, ms("2026-12-20T10:00:00"));
  await w.script("start"); w.total(0, 12.5); w.total(1, 20); w.june(); w.june({ "Released amount": null, "Agent Name": "" }); w.june({ "Released amount": 33, Username: "007", link: [{ type: "text", text: "https://my.livechatinc.com/chats/CHATX/THREADX" }] }); w.profileRow();
  // The real months and sums are for the real tables; here they are what the made-up tables have.
  const kept = JSON.stringify([EARLY, MONTHS]); t.after(() => { const [early, months] = JSON.parse(kept); early.forEach((one, i) => Object.assign(EARLY[i], one)); months.forEach((one, i) => Object.assign(MONTHS[i], one)); });
  const expect = (list, i, rows, amounts, cents, read) => Object.assign(list[i], { rows, amounts, cents, ...(read ? { read } : {}) });
  expect(EARLY, 0, 1, 1, 1_250, 1); expect(EARLY, 1, 1, 1, 2_000, 1); expect(EARLY, 2, 3, 2, 4_300, 3); MONTHS.forEach((_, i) => expect(MONTHS, i, 0, 0, 0));
  w.expect = expect; w.saved = () => w.book.all("SELECT case_id, source, amount FROM old_claims ORDER BY case_id"); w.old1 = () => w.sheet.rows(TITLE);
  const lark = () => larkInside(w.workerEnv);
  runnerOn(w, { time: () => w.now, move: (wait) => { w.now += wait; }, claims: (what, input) => answer(w.book, what, input), profile: { ask: async () => ({ status: 404, body: { ok: false } }), fields: (table) => lark().fields(table), page: (table, query) => lark().page(table, query) }, ...options });
  w.script2 = async (mode) => { const log = [], memory = {}; const got = await oldClaims({ env: { ...w.workerEnv, CLAIM_LOG_URL: URL_, CLAIM_LOG_SECRET: CLAIM_SECRET }, mode, early: true, pause: async () => {}, log: (text) => log.push(text), now: () => w.now, dryRuns: { read: (part) => memory[part] || null, write: (part, value) => { memory[part] = value; } } }); return { got, log }; };
  return w;
}
const clean = (lines) => lines.join("\n").split("\n").filter((line) => !/good for 60 minutes/.test(line)).join("\n");

test("RUN_JOB: only these texts, and the quiet time", () => {
  assert.deepEqual(parse("april-june dry 1"), { job: "april-june", mode: "dry", number: "1" }); assert.deepEqual(parse(" left-out import 4821 "), { job: "left-out", mode: "import", number: "4821" });
  for (const wrong of ["off", "", "april-june", "april-june import", "grace import 1", "left-out check 1", "april-june remove 1", "constructor dry 1", "april-june dry 1 x"]) assert.equal(parse(wrong), null, wrong);
  assert.deepEqual(["14:29", "14:30", "17:29", "17:30"].map((at) => quietUntil(ms(`2027-01-02T${at}:00`))), [0, ms("2027-01-02T17:30:00"), ms("2027-01-02T17:30:00"), 0]);
});

test("April to June: the dry run says word for word what the script says, and writes nothing", async (t) => {
  const w = await claimsWorld(t), script = await w.script2("dry-run"), before = w.sheet.calls.length, last = await w.go("april-june dry 1");
  assert.equal(last.ok, true, last.problem); assert.equal(clean(last.lines), clean(script.log)); assert.match(last.lines.join("\n"), /All numbers are as expected/);
  assert.deepEqual([w.saved().length, w.old1().length, w.sheet.calls.length], [0, 0, before]); assert.equal(w.notes(), 0, "the notes have player names, so they are gone");
  const said = w.said.join("\n"); assert.match(said, /The import is "april-june import 1001", until 2027-01-02 1\d:\d\d\. Only after the owner's yes/); assert.doesNotMatch(said + JSON.stringify([...w.jobs.storage.map]), /player9|007|Amy|secret/i);
});
test("the result is shown again every 5 minutes, and a finished text does not run again, also after a deploy", async (t) => {
  const w = await claimsWorld(t); await w.go("april-june dry 1"); const asked = w.asked.length;
  w.said.length = 0; w.jobs.set("april-june dry 1"); await w.runner.tick(); await w.runner.tick(); assert.equal(w.asked.length, asked); assert.equal(w.said.filter((text) => /^FINISHED: "april-june dry 1"/.test(text)).length, 2); assert.match(w.said.join("\n"), /April +1 \/ 1/);
  w.said.length = 0; w.jobs.set("off"); await w.runner.tick(); assert.match(w.said.join("\n"), /April +1 \/ 1/); w.now += 25 * HOUR; w.said.length = 0; await w.runner.tick(); assert.deepEqual([w.said.length, /^FINISHED/.test(w.said[0])], [1, true]);
});
test("April to June: the import saves what the script would save, once; the number is good for one import", async (t) => {
  const w = await claimsWorld(t); await w.go("april-june dry 1"); const last = await w.go("april-june import 1001");
  assert.equal(last.ok, true, last.problem + last.lines.join("\n")); assert.match(last.lines.join("\n"), /ALL THREE MATCH/); assert.deepEqual(w.saved().map(({ source, amount }) => [source, amount]).sort(), [["April", 12.5], ["June", 10], ["June", 33], ["June", null], ["May", 20]].sort()); assert.equal(w.old1().length, 5); assert.deepEqual(w.book.all("SELECT chat, thread FROM old_claims WHERE amount = 33"), [{ chat: "CHATX", thread: "THREADX" }]);
  assert.equal((await w.go("april-june check 1")).ok, true);
  const again = await w.go("april-june import 01001".replace("01001", "1001")); assert.equal(again.setting, "april-june check 1", "the same text runs once");
  await w.go("april-june dry 2"); const second = await w.go("april-june import 1002"); assert.equal(second.ok, true); assert.deepEqual([w.saved().length, w.old1().length], [5, 5]); assert.match(second.lines.join("\n"), /Database: 0 new, 5 were already there/);
});
test("no import: a wrong number, no dry run, older than 60 minutes, or a dry run that is not as expected", async (t) => {
  const w = await claimsWorld(t), refused = async (setting, why) => { const last = await w.go(setting); assert.equal(last.ok, false); assert.match(last.problem, why); assert.equal(w.saved().length, 0); };
  await refused("april-june import 1999", /not the number/); await w.go("april-june dry 1"); await refused("april-june import 1000", /not the number/); await refused("left-out import 1001", /not the number/);
  w.now += 61 * MIN; await refused("april-june import 1001", /older than 60 minutes/);
  w.total(0, 1); const other = await w.go("april-june dry 2"); assert.deepEqual([other.ok, other.number], [false, ""]); assert.match(w.said.at(-1), /FINISHED, BUT LOOK.*No import can follow/); await refused("april-june import 1002", /not the number/);
  await refused("april-june remove 3", /not one of the texts/);
});
test("no import when something changed since the dry run; a new profile row alone is no reason", async (t) => {
  const w = await claimsWorld(t); await w.go("april-june dry 1"); const [id] = [...w.monthly.get(EARLY[2].table).rows.keys()], row = w.monthly.get(EARLY[2].table).rows.get(id);
  row.fields.Username = "player8"; // the same numbers, but another player
  let last = await w.go("april-june import 1001"); assert.match(last.problem, /Not confirmed\. Nothing was written/); assert.match(last.lines.join("\n"), /CHANGED since the dry run/); assert.equal(w.saved().length, 0);
  await w.go("april-june dry 2"); w.profileRow(); last = await w.go("april-june import 1002"); assert.equal(last.ok, true, last.problem); assert.equal(w.saved().length, 5);
});
test("a dry run cannot write, whatever the script asks", () => {
  for (const [place, what, input] of [["https://claims.inside", "oldsave"], ["https://claims.inside", "oldsheet"], ["https://claims.inside", "oldsetup"], ["https://profile.inside", "inquiryleftout", { mode: "add" }]]) assert.deepEqual([mayAsk(place, what, input || {}, false), mayAsk(place, what, input || {}, true)], [false, true], what);
  for (const [place, what, input] of [["https://claims.inside", "oldremove"], ["https://claims.inside", "save"], ["https://profile.inside", "datefill", { mode: "save" }], ["https://profile.inside", "golive"], ["https://profile.inside", "datesfilled"], ["https://other.test", "log"]]) assert.equal(mayAsk(place, what, input || {}, true), false, what);
  assert.deepEqual(Object.keys(JOBS.grace.modes), ["dry"]);
});
test("a script that would write in a dry run gets a no, and nothing reaches the Worker", async (t) => {
  const w = await claimsWorld(t), { run } = JOBS["april-june"]; t.after(() => { JOBS["april-june"].run = run; });
  JOBS["april-june"].run = async (_mode, { fetcher, log }) => { for (const what of ["oldsave", "oldremove"]) { const got = await fetcher(`https://claims.inside/${what}`, { body: "{}" }); log(`${what} ${got.status}`); } return { matches: true }; };
  const last = await w.go("april-june dry 1"); assert.deepEqual([last.lines, w.asked.length], [["oldsave 400", "oldremove 400"], 0]);
});

test("slow answers: many turns, the same result, and nothing is asked twice", async (t) => {
  const plain = await claimsWorld(t), one = await plain.go("april-june dry 1"), asked = plain.asked.length;
  const w = await claimsWorld(t, { slow: 2 * MIN }), last = await w.go("april-june dry 1"); assert.ok(w.turns > 3, `${w.turns} turns`); assert.equal(w.asked.length, asked); assert.equal(clean(last.lines), clean(one.lines)); assert.ok(2 * MIN < TURN_MS);
});
test("a deploy or a restart at any step of an import: it goes on, and nothing counts twice", async (t) => {
  const count = async () => { const w = await claimsWorld(t); await w.go("april-june dry 1"); const from = w.asked.length; await w.go("april-june import 1001"); return w.asked.length - from; };
  const all = await count(); assert.ok(all > 15);
  for (let at = 1; at <= all; at += 2) {
    const w = await claimsWorld(t); await w.go("april-june dry 1"); let left = at, reached; const gone = new Promise((resolve) => { reached = resolve; }); w.onAsk = async () => { left -= 1; if (left === 0) { w.jobs.set("april-june import 1001"); reached(); await new Promise(() => {}); } }; // the answer never comes: the object is gone
    w.jobs.set("april-june import 1001"); await w.runner.tick(); const first = w.runner; w.now += 2_000; w.jobs.storage.alarmAt = null; await Promise.race([gone, first.turn()]);
    w.jobs.storage.alarmAt = null; const last = await w.go(); assert.equal(last.ok, true, `${at}: ${last.problem}`); assert.deepEqual([w.saved().length, w.old1().length], [5, 5], `step ${at}`);
  }
});
test("stopped by the setting: nothing more is written, the next run adds only what is missing", async (t) => {
  const w = await claimsWorld(t); await w.go("april-june dry 1"); w.onAsk = async (kind, what) => { if (what === "oldsheet") { const now = w.runner; w.jobs.set("off"); await w.runner.tick(); now.round += 1; } };
  w.jobs.set("april-june import 1001"); await w.runner.tick(); w.jobs.storage.alarmAt = null; w.now += 2_000; await w.runner.turn().catch(() => {}); w.onAsk = null;
  await new Promise((resolve) => setTimeout(resolve, 10)); assert.match((await w.jobs.storage.get("last")).problem, /Stopped by the setting/); assert.equal(await w.jobs.storage.get("run"), undefined); assert.equal(w.notes(), 0);
  await w.go("april-june dry 2"); assert.equal((await w.go("april-june import 1002")).ok, true); assert.deepEqual([w.saved().length, w.old1().length], [5, 5]);
});
test("never between 14:30 and 17:30: a dry run waits and starts again, an import goes on after it and does not start from 13:30 on", async (t) => {
  let w = await claimsWorld(t); w.now = ms("2027-01-02T15:00:00"); w.jobs.set("april-june dry 1"); await w.runner.tick(); assert.match(w.said.at(-2), /waits until 17:30/); assert.equal(w.asked.length, 0); w.now = ms("2027-01-02T17:31:00"); assert.equal((await w.go()).ok, true);
  w = await claimsWorld(t, { slow: MIN }); w.now = ms("2027-01-02T14:25:00"); const times = []; w.onAsk = async () => { times.push(w.now); }; assert.equal((await w.go("april-june dry 1")).ok, true); assert.ok(times.some((at) => at < ms("2027-01-02T14:31:00")) && times.every((at) => !quietUntil(at - MIN))); assert.equal(w.asked.filter(([kind, table]) => kind === "fields" && table === EARLY[0].table).length, 2, "read again from the start");
  w = await claimsWorld(t); w.now = ms("2027-01-02T13:20:00"); await w.go("april-june dry 1"); w.slow = 4 * MIN; w.now = ms("2027-01-02T13:29:00"); const last = await w.go("april-june import 1001"); assert.equal(last.ok, true, last.problem); assert.ok(last.at >= ms("2027-01-02T17:30:00")); assert.equal(w.saved().length, 5);
  w = await claimsWorld(t); w.now = ms("2027-01-02T13:25:00"); await w.go("april-june dry 1"); w.now = ms("2027-01-02T13:31:00"); assert.match((await w.go("april-june import 1001")).problem, /does not start between 13:30 and 17:30/);
});
test("Lark or a Worker is down: it tries again, and says so when it stays down; names never come into the result", async (t) => {
  const w = await claimsWorld(t); let down = 2; w.onAsk = async (kind) => { if (kind !== "fields" && down-- > 0) throw new Error("network lost"); }; assert.equal((await w.go("april-june dry 1")).ok, true);
  down = 1e9; const last = await w.go("april-june dry 2"); assert.equal(last.ok, false); assert.match(last.problem, /network lost|There was no answer to the question/); assert.equal(w.notes(), 0); assert.match(w.said.at(-1), /^STOPPED/);
  w.onAsk = null; w.monthly.get(EARLY[0].table).code = 1254041; assert.equal((await w.go("april-june dry 3")).ok, false); assert.ok(w.asked.filter(([kind, table]) => kind === "fields" && table === EARLY[0].table).length < 6, "no such table: not asked again and again");
});
test("ended again and again at the same place (memory): it gives up and says so", async (t) => {
  const w = await claimsWorld(t); w.jobs.set("april-june dry 1"); await w.runner.tick();
  for (let i = 0; i < 20 && await w.jobs.storage.get("run"); i++) { w.now += MIN; w.jobs.set("april-june dry 1"); w.runner.play = () => new Promise(() => {}); void w.runner.turn(); await new Promise((resolve) => setTimeout(resolve, 2)); }
  assert.match((await w.jobs.storage.get("last")).problem, /ended several times at the same place/);
});

test("a cell without what nobody looks at reads the same", () => {
  for (const value of ["x", 5, true, [{ type: "text", text: "a" }, { type: "text", text: "b" }], { type: 2, value: [12.5] }, { link: "https://x.test/1", text: "y", type: "url" }, [{ id: "ou", name: "N", en_name: "E", email: "e@x", avatar_url: "z" }], ["KYC", "Feedback"], { odd: 1 }, [], [{ text: "", type: "text" }], [{ text: " a ", type: "text" }], { link: "https://x.test/2", text: "https://x.test/2" }, [{ link: "https://x.test/2", text: "https://x.test/2", type: "url" }], [{ text: "2026/06/05 09:30", type: "text" }], { type: 1, value: [{ text: "q", type: "text" }] }]) {
    assert.equal(toDisplay(lean(value)), toDisplay(value)); assert.equal(personOf(lean(value)), personOf(value)); assert.ok(Object.is(createdOn(lean(value)), createdOn(value))); assert.equal([lean(value, false)].flat()[0]?.link, [value].flat()[0]?.link); assert.equal(toDisplay(lean(value, false)), toDisplay(value)); assert.deepEqual(inquiriesOf(lean(value)), inquiriesOf(value));
  }
});

// Inquiries and Grace Activated: the profile world.
async function profilesWorld(t, options) {
  const w = await profileWorld(t, options), lark = () => larkInside(w.workerEnv);
  return runnerOn(w, { time: () => Date.now(), move: (wait) => w.pass(wait), claims: async () => ({ ok: false, status: 404 }), profile: { ask: async (what, input) => { const got = await askInside(w.workerEnv, what, input); await w.settle(); return got; }, fields: (table) => lark().fields(table), page: (table, query) => lark().page(table, query) } });
}
const memory = () => { const kept = {}; return { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = value; } }; };
const KEYS = { LARK_APP_ID: "app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base" };
// player1 has an old line; late1 got a profile row later and has none.
async function leftOutWorld(t) {
  const w = await profilesWorld(t, { write: false, inquiries: true }), [june, july] = [EARLY[2].table, LEFT_OUT_MONTHS[0].table], december = LEFT_OUT_MONTHS.at(-1).table;
  w.player(); w.player({ createdAt: ms("2026-12-29T15:00:00"), fields: { Username: "late1", Brand: "SK" } }); w.sheet.old("2026-12-20", "10:00", "RM", "player1", "KYC"); await w.oldIn(); await w.pass(2 * HOUR);
  const lines = OLD.lines; OLD.lines = w.sheet.rows().filter((line) => line[0] && !line[6]).length; t.after(() => { OLD.lines = lines; });
  for (const { table } of [EARLY[2], ...LEFT_OUT_MONTHS]) { w.tables[table] = new Map(); w.columns[table] = ["Username", "Brand", "Inquiry", "Thread ID", "link", "Created on"].map((field_name) => ({ field_name, type: 1 })); }
  w.tables[INQUIRY_TABLE] = w.tables[T.inquiry] ||= new Map();
  w.late = (table, over = {}, createdAt) => w.row(table, { Username: [{ type: "text", text: "late1" }], Brand: "SK", Inquiry: ["KYC"], ...(table === december ? {} : { "Created on": ms("2026-07-05T10:00:00") }), ...over }, createdAt ? { createdAt } : {});
  w.late(june, { "Created on": ms("2026-06-05T10:00:00") }); w.late(july, { Inquiry: ["KYC", "Feedback"] }); w.late(december, {}, ms("2026-12-04T10:00:00"));
  w.december = december; w.before = w.counted("late1").length;
  return w;
}
test("inquiries: the dry run says what the script says; the import adds them once and compares", async (t) => {
  const w = await leftOutWorld(t), log = [];
  await inquiryLeftOut({ env: { ...KEYS, PROFILE_SERVER_URL: "https://profile.test", PROFILE_SECRET: SECRET, JUNE_TABLE: EARLY[2].table }, pause: (wait) => w.pass(wait), log: (text) => log.push(text), dryRuns: memory() }); initEnv(w.env);
  const dry = await w.go("left-out dry 1"); assert.equal(dry.ok, true, dry.problem); assert.equal(clean(dry.lines), clean(log)); assert.match(dry.lines.join("\n"), /\n {2}Total +1 +3 +4/); assert.deepEqual(w.counted("late1"), []); assert.equal(w.notes(), 0);
  assert.doesNotMatch(w.said.join("\n"), /late1|player1|rec\d/); assert.equal(dry.number, "1001");
  const added = await w.go("left-out import 1001"); assert.equal(added.ok, true, `${added.problem}\n${added.lines.join("\n")}`); assert.match(added.lines.join("\n"), /THEY MATCH/); assert.deepEqual(w.counted("late1").sort(), ["Feedback:1", "KYC:1", "KYC:1", "KYC:1"]);
  const empty = await w.go("left-out dry 2"); assert.deepEqual([empty.ok, empty.number], [true, ""]); assert.match(empty.lines.join("\n"), /\n {2}Total +0 +0 +0/); assert.match(w.said.at(-1), /No import can follow/);
});
test("inquiries: one case more since the dry run, or a table that cannot be read: nothing is added", async (t) => {
  const w = await leftOutWorld(t); await w.go("left-out dry 1"); w.late(w.december, {}, ms("2026-12-05T10:00:00")); const last = await w.go("left-out import 1001");
  assert.equal(last.ok, false); assert.match(last.problem, /NOT THE SAME as the dry run\. Nothing was written/); assert.deepEqual(w.counted("late1"), []);
  w.columns[EARLY[2].table] = [{ field_name: "Username", type: 1 }]; const other = await w.go("left-out dry 2"); assert.deepEqual([other.ok, other.number], [false, ""]); assert.match(other.lines.join("\n"), /NOT READ, June/);
});
test("Grace Activated: only the dry run, with the script's own numbers; no date is written", async (t) => {
  const w = await profilesWorld(t, { dates: true, read: true }), log = [], grace = { Username: "player1", Brand: "RM", Inquiry: ["Grace Period"], Status: "Activated" };
  w.inPnl(); w.player(); for (const { table } of LEFT_OUT_MONTHS) w.tables[table] = new Map();
  for (const table of ["tblgf4fwa5s8bwju", "tblgN0xcmqFMPGXA", "tblEOpvf0sBu6tWu", "tblkJn8WvsOzS8YI", "tblLagst7OQ34e25"]) w.row(table, { ...grace, "Created on": ms("2026-12-10T10:00:00") }, { id: "recGone00001" });
  w.row(LEFT_OUT_MONTHS.at(-1).table, grace, { createdAt: ms("2026-12-20T10:00:00") });
  await bonusDates({ url: "https://profile.test", secret: SECRET, pause: async () => {}, log: (text) => log.push(text), dryRuns: memory() });
  const writes = w.writes().length, last = await w.go("grace dry 1"); assert.equal(last.ok, true, last.problem); assert.equal(clean(last.lines), clean(log)); assert.match(last.lines.join("\n"), /Grace Period activations with a player: 1 from the tables \+ 1 from the backups = 2/);
  assert.equal(w.writes().length, writes); assert.doesNotMatch(w.said.join("\n"), /player1/); assert.match((await w.go("grace import 1001")).problem, /not one of the texts/);
});

test("the private entry of the profile Worker: only what the scripts ask, only whole tables, and an error keeps its code", async (t) => {
  const w = await profilesWorld(t, {});
  for (const what of ["golive", "seed", "topup", "claim", "datesfilled", "inquirygolive", "constructor", "player"]) assert.equal((await askInside(w.workerEnv, what, {})).status, 404, what);
  assert.equal((await askInside(w.workerEnv, "datefill", { mode: "save", players: [] })).status, 400); assert.equal((await askInside(w.workerEnv, "switches")).body.ok, true);
  assert.equal((await larkInside(w.workerEnv).page("../x")).error.message, "This is not a table ID.");
  w.onLark = () => new Response(JSON.stringify({ code: 1254041, msg: "TableIdNotFound" })); assert.equal((await larkInside(w.workerEnv).page("tblNoTable1")).error.code, 1254041);
});
test("the Worker has no keys and no address, and starts switched off; its files are not on the site", () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), settings = read("jobs-server/wrangler.jsonc");
  assert.match(settings, /"RUN_JOB": "off"/); assert.match(settings, /"workers_dev": false/); assert.match(settings, /"preview_urls": false/); assert.doesNotMatch(settings, /routes|SECRET"|LARK_/); assert.match(settings, /"entrypoint": "InsideJobs"/); assert.match(read("profile-server/src/index.js"), /class InsideJobs extends WorkerEntrypoint/);
  assert.doesNotMatch(read("jobs-server/src/index.js"), /fetch/); assert.ok(isHiddenPath("/jobs-server/src/runner.js"));
});
