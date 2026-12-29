// The old claims of the monthly tables: the read test, the dry run, the import and the check. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { SECRET, URL_, world } from "./claim-world.mjs";
import { amountOf, chatOf, dateOf, MONTHS, oldClaims, personOf } from "../scripts/old-claims.mjs";
import { OLD_COLUMNS } from "../claim-server/src/lark-claims.js";

const MIN = 60_000;
const ms = (text) => Date.parse(`${text}+08:00`);
const COLUMNS = ["Claim Secret", "Released amount", "Date Claim", "Created Date", "Username", "Brand", "Agent Name", "Inquiry", "Chat ID", "Thread ID", "LiveChat Account", "link", "Other"];
const TITLE = "Old Claims 1";

function start(t, { rows = {}, columns = {}, tab = true } = {}) {
  const w = world(t), kept = {};
  let n = 0;
  if (tab) w.sheet.tabs.push(w.sheet.tab("old001", TITLE, 2, 200, 20));
  for (const { name, table } of MONTHS) w.monthly.set(table, { rows: new Map(), columns: columns[name] || COLUMNS });
  const tableOf = (name) => w.monthly.get(MONTHS.find((month) => month.name === name).table);
  w.put = (name, fields = {}, id = `recOld${String(++n).padStart(5, "0")}`) => { tableOf(name).rows.set(id, { record_id: id, created_time: 1, fields: { "Claim Secret": true, "Released amount": 10, "Date Claim": ms("2026-08-05T09:30:00"), "Created Date": ms("2026-08-04T00:00:00"), Username: "player9", Brand: "RM", "Agent Name": "Amy", Inquiry: ["TOP P&L", "Feedback"], ...fields } }); return id; };
  for (const [name, list] of Object.entries(rows)) for (const [fields, id] of list) w.put(name, fields, id);
  w.monthOf = tableOf;
  w.dryRuns = { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = JSON.parse(JSON.stringify(value)); } };
  w.run = async (mode, over = {}) => { w.log = []; w.asked = 0; return oldClaims({ env: { ...w.workerEnv, CLAIM_LOG_URL: URL_, CLAIM_LOG_SECRET: SECRET }, mode, pause: async (time) => { w.now += time; }, log: (text) => w.log.push(text), dryRuns: w.dryRuns, question: async () => { w.asked += 1; return "YES"; }, now: () => w.now, ...over }); };
  w.saved = () => w.book.all("SELECT * FROM old_claims ORDER BY case_id");
  w.old1 = () => w.sheet.rows(TITLE);
  w.said = () => w.log.join("\n");
  return w;
}
// Every call that writes something at Lark.
const writes = (w) => w.sheet.calls.filter(({ path }) => path !== "metainfo" && !path.startsWith("values/")).length + w.baseCalls.filter(({ kind }) => !["search", "fields"].includes(kind)).length;

test("the owner's numbers add up to his totals", () => {
  const sum = (name) => MONTHS.reduce((total, month) => total + month[name], 0);
  assert.deepEqual([sum("rows"), sum("amounts"), sum("cents")], [18_763, 10_176, 35_871_232]);
});

test("--test reads 1 row of each table and says only OK or the Lark error code", async (t) => {
  const w = start(t); w.put("July"); w.monthOf("October").code = 1254040; w.baseCalls.length = 0;
  assert.equal((await w.run("test", { env: { ...w.workerEnv } })).ok, false, "without the address of the Worker");
  assert.deepEqual(w.log, ["July: OK", "August: OK", "September: OK", "October: Lark error 1254040", "November: OK", "December: OK"]);
  assert.deepEqual(w.baseCalls.map(({ kind }) => kind), Array(6).fill("search"));
  w.monthOf("October").code = 0;
  assert.equal((await w.run("test")).ok, true);
  await assert.rejects(w.run("test", { env: {} }), /LARK_APP_ID is empty/);
});

test("the rules: which rows, once each, dates and notes; the dry run writes nothing", async (t) => {
  const w = start(t);
  await w.script("start");
  const secretOnly = w.put("July", { "Released amount": null, "Date Claim": null });
  const amountOnly = w.put("July", { "Claim Secret": false, "Released amount": "RM 1,250.50", Username: "0123" });
  w.put("July", { "Claim Secret": false, "Released amount": 0 }); w.put("July", { "Claim Secret": false, "Released amount": null });
  const zero = w.put("July", { "Released amount": 0 });
  const twice = w.put("August", { "Released amount": null, "Agent Name": "First" }); w.put("September", { "Released amount": 77, "Agent Name": "Second" }, twice);
  const keeps = w.put("August", { "Released amount": 5 }); w.put("September", { "Released amount": 6 }, keeps);
  const both = w.put("July", { "Date Claim": null }); w.put("August", {}, both);
  const september = w.put("September", { "Date Claim": null }), october = w.put("October", { "Date Claim": null, "Released amount": null });
  const november = w.put("November", { "Date Claim": null }), december = w.put("December", { "Date Claim": null, "Created Date": null });
  const logged = w.put("December", {}); await w.claim(18, { caRecordId: logged }); await w.pass(MIN);
  const strange = w.put("November", { "Released amount": "50 + 20" });
  const before = [writes(w), w.lines().length];
  const { rows, matches } = await w.run("dry-run");
  const by = new Map(rows.map((row) => [row.case_id, row])), of = (id) => [by.get(id).source, by.get(id).amount, by.get(id).note];
  assert.equal(matches, false); assert.equal(rows.length, 11); assert.equal(by.has(logged), false);
  assert.deepEqual(of(secretOnly), ["July", null, "case date used; no amount"]);
  assert.deepEqual([of(amountOnly), by.get(amountOnly).username], [["July", 1250.5, ""], "0123"]);
  assert.deepEqual(of(zero), ["July", null, "no amount"]);
  assert.deepEqual([of(twice), by.get(twice).agent], [["August", 77, "also in September table"], "First"]);
  assert.deepEqual(of(keeps), ["August", 5, "also in September table"]);
  assert.deepEqual([of(both), by.get(both).at], [["July", 10, "also in August table; case date used"], ms("2026-08-04T00:00:00")]);
  assert.deepEqual([of(september), by.get(september).at], [["September", 10, "no date"], 0]);
  assert.deepEqual(of(october), ["October", null, "no date; no amount"]);
  assert.deepEqual([of(november), by.get(november).at], [["November", 10, "case date used"], ms("2026-08-04T00:00:00")]);
  assert.deepEqual([of(december), by.get(december).at], [["December", 10, "no date"], 0]);
  assert.deepEqual(of(strange), ["November", null, "no amount"]);
  assert.match(w.said(), new RegExp(`not a number.*${strange}`));
  assert.match(w.said(), /July and August 1/); assert.match(w.said(), /August and September 2/); assert.match(w.said(), /start with 0: 1\./);
  assert.match(w.said(), /July +4 \/ 2 \/ 1,260\.50 +2,747 \/ 1,355 \/ 52,541\.50 +DIFFERENT/); assert.match(w.said(), /nothing was written/);
  assert.doesNotMatch(w.said(), /player9|0123|Amy|First/);
  assert.deepEqual([writes(w), w.lines().length, w.saved().length, w.old1().length], [...before, 0, 0]);
});

test("no agent name: the person in PIC., then in PIC, with the English name first; the dry run counts who is left", async (t) => {
  const person = (en_name, name = "Normal") => [{ id: "ou_1", name, en_name, email: "x@example.com" }], columns = [...COLUMNS, "PIC.", "PIC"];
  const w = start(t, { columns: { July: columns.filter((name) => name !== "Agent Name"), August: columns, November: columns } });
  await w.script("start");
  const none = { "Agent Name": undefined };
  const dot = w.put("July", { ...none, "PIC.": person("English"), PIC: person("Other") }), plain = w.put("July", { ...none, "PIC.": [], PIC: person("", "Only normal") });
  const own = w.put("August", { "PIC.": person("English") }), empty = w.put("November", { "Agent Name": "", "PIC.": null, PIC: person("Nov") });
  const nobody = w.put("July", none), nobody2 = w.put("October", { "Agent Name": "" });
  const { rows } = await w.run("dry-run"), agent = (id) => rows.find((row) => row.case_id === id).agent;
  assert.deepEqual([dot, plain, own, empty, nobody, nobody2].map(agent), ["English", "Only normal", "Amy", "Nov", "", ""]);
  assert.match(w.said(), /Without an agent name: 2 \(July 1, October 1\)/); assert.doesNotMatch(w.said(), /English|Only normal|Nov\b|Amy|example/);
  w.put("July", { ...none, PIC: person("Now") }, nobody); w.monthOf("October").rows.delete(nobody2);
  await w.run("dry-run"); assert.match(w.said(), /Without an agent name: 0$/m);
  assert.equal((await w.run("import")).matches, true); assert.equal(w.old1()[0][3], "English");
});

test("import: database and sheet, 14 columns, text stays text, nothing twice, and nothing else is touched", async (t) => {
  const w = start(t);
  for (let i = 0; i < 5; i++) w.old();
  w.case(); await w.script("start"); await w.claim(18); await w.undo(); await w.pass(5 * MIN);
  const exported = (await w.export()).rows, base = JSON.stringify([...w.base]), inquiry = JSON.stringify(w.sheet.named("Inquiry Log 1")), claims = JSON.stringify(w.sheet.named("Claim Log 1").lines);
  const first = w.put("July", { Username: "0045", "Chat ID": "", link: { link: "https://my.livechatinc.com/chats/CH77/TH77", text: "x" } });
  const last = w.put("December", { "Released amount": 12.3 });
  for (let i = 0; i < 620; i++) w.put("October", { "Released amount": i % 3 ? i : null, "Date Claim": ms("2026-10-01T00:00:00") + (620 - i) * MIN });
  await assert.rejects(w.run("import"), /no dry run in the last 60 minutes/); assert.equal(w.saved().length, 0);
  await w.run("dry-run");
  await assert.rejects(w.run("import", { question: async () => "no" }), /Not confirmed/); assert.deepEqual([w.saved().length, w.old1().length], [0, 0]);
  const done = await w.run("import");
  assert.deepEqual([done.matches, done.added, done.written], [true, 622, 622], w.said());
  assert.match(w.said(), /ATTENTION: some numbers are NOT/); assert.match(w.said(), /ALL THREE MATCH/); assert.doesNotMatch(w.said(), /player9|0045|Amy/);
  const { lines } = w.sheet.named(TITLE);
  assert.deepEqual(lines[0], OLD_COLUMNS); assert.equal(OLD_COLUMNS.length, 14);
  assert.deepEqual(lines[1], ["CH77", "TH77", "", "Amy", "RM", "", "TOP P&L, Feedback", 10, (ms("2026-08-05T09:30:00") + 8 * 3_600_000) / 86_400_000 + 25_569, first, "", "0045", "July", ""]);
  assert.equal(lines.at(-1)[9], last);
  const october = lines.filter((line) => line[12] === "October").map((line) => line[8]); assert.deepEqual(october, [...october].sort((a, b) => a - b), "in order of date");
  // Again, also after somebody sorted the sheet: nothing new.
  w.sheet.named(TITLE).lines = [lines[0], ...lines.slice(1).reverse()];
  await w.run("dry-run"); const again = await w.run("import");
  assert.deepEqual([again.matches, again.added, again.written, w.old1().length], [true, 0, 0, 622]);
  const extra = w.put("October"); await w.run("dry-run"); const third = await w.run("import");
  assert.deepEqual([third.matches, third.added, third.written, w.old1().at(-1)[9]], [true, 1, 1, extra]);
  // The claim log, its check, QA export, the Base table and the other tabs do not know about it.
  w.restart(); // only here: the script and the site share one Lark client in this test, and the script set its own keys
  await w.pass(25 * 60 * MIN);
  assert.equal((await w.script()).matches, true, w.said()); assert.deepEqual((await w.export()).rows, exported); assert.equal(exported[0].claims.length, 2);
  assert.deepEqual([JSON.stringify([...w.base]), JSON.stringify(w.sheet.named("Inquiry Log 1")), JSON.stringify(w.sheet.named("Claim Log 1").lines)], [base, inquiry, claims]);
  assert.equal(w.sheet.overlap, 0);
});

test("answers get lost and the sheet is busy: still every row once", async (t) => {
  const w = start(t); await w.script("start");
  for (let i = 0; i < 30; i++) w.put("July", { "Released amount": i + 1 });
  await w.run("dry-run"); let lost = 0;
  w.sheet.fail = (path, run) => { if (path !== "values_batch_update" || ++lost !== 2) return null; run(); return new Response(JSON.stringify({ code: 1, msg: "timeout" })); };
  const done = await w.run("import", { fetcher: async (...args) => { const response = await fetch(...args); if (String(args[0]).endsWith("/oldsave") && !w.once) { w.once = true; throw new TypeError("lost"); } return response; } });
  assert.deepEqual([done.matches, w.saved().length, w.old1().length], [true, 30, 30], w.said());
});

test("--check finds a changed line, a double and a missing one, and writes nothing", async (t) => {
  const w = start(t); await w.script("start");
  for (let i = 0; i < 6; i++) w.put("July", { "Released amount": i + 1 });
  await w.run("dry-run"); await w.run("import");
  const { lines } = w.sheet.named(TITLE), before = writes(w);
  lines[1][7] = 999; lines[2][11] = 45; lines[3] = [...lines[4]];
  assert.equal((await w.run("check")).matches, false);
  assert.match(w.said(), /line 2: another value in Amount/); assert.match(w.said(), /line 3: another value in Username/); assert.match(w.said(), /line 5: \w+ is there twice/); assert.match(w.said(), /: not in the sheet/);
  assert.equal(writes(w), before);
});

test("later: a case that got a claim in the claim log, or was deleted, stays history and is named", async (t) => {
  const w = start(t); await w.script("start");
  const id = w.put("December"), gone = w.put("December", { "Released amount": 7 }); w.put("July");
  await w.run("dry-run"); await w.run("import");
  await w.claim(18, { caRecordId: id }); w.monthOf("December").rows.delete(gone); await w.pass(5 * MIN);
  assert.equal((await w.run("check")).matches, true, w.said());
  assert.match(w.said(), /2 rows \(17\.00\) are history here/); assert.equal(w.saved().length, 3);
});

test("no tab, a tab with something else, the claim log not copied yet, or the old Worker: nothing is written", async (t) => {
  const w = start(t, { tab: false }); w.put("July"); await w.run("dry-run");
  await assert.rejects(w.run("import"), /no tab with the name "Old Claims 1"/);
  const tab = w.sheet.tab("old001", TITLE, 2, 200, 20); w.sheet.tabs.push(tab); tab.lines = [["something"]];
  await assert.rejects(w.run("import"), /not the 14 headers/);
  tab.lines = []; tab.columns = 11;
  await assert.rejects(w.run("import"), /needs 14 columns/);
  tab.columns = 20;
  await assert.rejects(w.run("import"), /was not copied yet/);
  await assert.rejects(w.run("import", { fetcher: async () => new Response(JSON.stringify({ ok: false }), { status: 404 }) }), /deploy it again first/);
  assert.deepEqual([writes(w), w.saved().length, tab.lines.length], [0, 0, 0]);
});

test("a table with other columns: missing ones are named; without the amount or the tick the script stops", async (t) => {
  const w = start(t, { columns: { July: COLUMNS.filter((name) => !["Chat ID", "Created Date"].includes(name)), August: COLUMNS.filter((name) => name !== "Claim Secret") } });
  w.put("July", { "Date Claim": null });
  await assert.rejects(w.run("dry-run"), /August: the table has no column Claim Secret/);
  assert.match(w.said(), /July \(no column Created Date, PIC\., PIC, Chat ID/);
});

test("amounts, dates and links as Lark gives them", () => {
  assert.deepEqual([personOf({ type: 11, value: [{ name: "A", en_name: "B" }] }), personOf([{ name: "A", en_name: " " }, { en_name: "C" }]), personOf("Text"), personOf(null), personOf([])], ["B", "A, C", "Text", "", ""]);
  assert.deepEqual([amountOf(18), amountOf("RM1,250.5"), amountOf([{ text: "20" }]), amountOf(null), amountOf(""), amountOf("20 + 5")], [18, 1250.5, 20, null, null, NaN]);
  assert.deepEqual([dateOf(1785888000000), dateOf(null), dateOf(""), dateOf({ type: 5, value: [1785888000000] }), dateOf("5 August")], [1785888000000, 0, 0, 1785888000000, NaN]);
  assert.deepEqual([chatOf("https://my.livechatinc.com/archives/TH1"), chatOf("https://my.livechatinc.com/chats/CH1/TH1?x=1"), chatOf("")], [{ chat: "", thread: "TH1" }, { chat: "CH1", thread: "TH1" }, { chat: "", thread: "" }]);
});
