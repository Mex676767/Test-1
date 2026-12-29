import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { handler as retention } from "../functions/qa-retention.js";
import { world } from "./claim-world.mjs";
import { claimAddress } from "../functions/_lib/claim-server.js";
import { claimLog } from "../scripts/claim-log.mjs";

const MIN = 60_000, DAY = 86_400_000;

test("the database cannot be reached: the claim saves as normal, the line waits on the site and goes in with the next claim, once", async (t) => {
  const w = world(t);
  await w.script("start");
  w.case();
  w.down.worker = true;
  const first = await w.claim(18, { atl: "Siti" });
  assert.deepEqual([first.ok, first.warnings], [true, []]);
  await w.claim(20); await w.undo();
  assert.equal(w.kv.names("claim-out:").length, 3);
  assert.equal(w.base.size, 0);
  assert.equal(JSON.stringify([...w.kv.map]).includes("player1"), false, "no username is kept with a waiting line");
  assert.ok(w.kv.names("qa-claim-warning:").length, "QA export says the case is not complete meanwhile");
  w.down.worker = false;
  await w.claim(5); await w.pass(5 * MIN);
  assert.equal(w.kv.names("claim-out:").length, 0);
  assert.equal(w.kv.names("qa-claim-warning:").length, 0);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:18", "ltvTest:20", "undo:ltvTest:-38", "ltvTest:5"]);
  assert.equal(w.lines()[0].atl, "Siti");
  assert.equal((await w.script()).matches, true, w.log.join("\n"));
});

test("the database saved the line but its answer was lost: it waits as well, and stays one line", async (t) => {
  const w = world(t);
  await w.script("start");
  w.down.answers = true; await w.claim(18); w.down.answers = false;
  assert.equal(w.kv.names("claim-out:").length, 1);
  await w.claim(20); await w.pass(MIN);
  assert.deepEqual([w.lines().length, w.base.size, w.sheet.rows().length], [2, 2, 2]);
});

test("neither the database nor the site's own store: the Base table as before, and the database picks it up there", async (t) => {
  const w = world(t);
  await w.script("start");
  w.down.worker = true; w.kv.fail = true;
  const answer = await w.claim(18);
  assert.equal(answer.ok, false, "not certain: the widget keeps it too and sends it again");
  assert.equal(w.base.size, 0);
  // The store fails for the waiting line only (the day's limit is reached in between).
  w.kv.fail = false; const put = w.kv.put; w.kv.put = async function (key, value) { if (key.startsWith("claim-out:")) throw new Error("limit"); return put.call(this, key, value); };
  await w.claim(19);
  assert.equal(w.base.size, 1);
  w.down.worker = false; await w.pass(6 * MIN);
  assert.deepEqual(w.short(w.lines()), ["ltvTest:19"]);
});

test("an undo that is safe nowhere is not worked out here: the widget is told to send it again", async (t) => {
  const w = world(t);
  await w.script("start");
  await w.claim(18); await w.pass(MIN);
  const eventTime = w.now += 1_000;
  w.down.answers = true; w.kv.fail = true;
  const answer = await w.undo({ eventTime });
  assert.deepEqual([answer.status, answer.ok], [500, false]);
  w.down.answers = false; w.kv.fail = false;
  assert.equal((await w.undo({ eventTime })).ok, true); await w.pass(5 * MIN);
  assert.deepEqual([w.baseShort(), w.short(w.lines())], [["ltvTest:18", "undo:ltvTest:-18"], ["ltvTest:18", "undo:ltvTest:-18"]]);
});

test("an amount that is not a number: the agent is told at once, also when the database is down", async (t) => {
  const w = world(t);
  w.down.worker = true;
  assert.equal((await w.claim("RM much")).warnings.length, 1);
  assert.equal(w.kv.names("claim-out:").length, 0);
});

test("the address: also without https://, with quotes or with a path; something else is off, and the script says so without showing it", async (t) => {
  for (const text of ["https://a.b.workers.dev", "a.b.workers.dev", ' "https://a.b.workers.dev/" ', "a.b.workers.dev/health"]) assert.equal(claimAddress(text), "https://a.b.workers.dev", text);
  for (const text of ["", undefined, "http://a.b.workers.dev", "x".repeat(64), "node script.mjs --setup:"]) assert.equal(claimAddress(text), "", String(text));
  const w = world(t), site = { ...w.env, CLAIM_LOG_URL: w.env.CLAIM_LOG_URL.replace("https://", "") };
  await w.claim(18, { env: site });
  assert.deepEqual([w.lines().length, w.kv.names("claim-out:").length], [1, 0]);
  await w.claim(19, { env: { ...w.env, CLAIM_LOG_URL: "zz" } });
  assert.equal(w.baseShort().at(-1), "ltvTest:19", "not an address: the Base table, as before");
  const secret = "s".repeat(40), run = (url, key = secret) => claimLog({ url, secret: key, mode: "setup", log: () => {} });
  await assert.rejects(run("k".repeat(50)), (error) => /CLAIM_LOG_URL is not a web address/.test(error.message) && !error.message.includes("kkk"));
  await assert.rejects(run(""), /CLAIM_LOG_URL is empty/);
  await assert.rejects(run("https://a.b.dev", "short"), (error) => /CLAIM_LOG_SECRET is too short/.test(error.message) && !error.message.includes("short\""));
});

test("a site without the settings works exactly as before", async (t) => {
  const w = world(t);
  await w.claim(18, { env: w.secondSite }); await w.undo({ env: w.secondSite });
  assert.deepEqual(w.baseShort(), ["ltvTest:18", "undo:ltvTest:-18"]);
  assert.equal(w.lines().length, 0);
  w.case();
  assert.deepEqual((await w.export(w.secondSite)).rows[0].claims.map((claim) => claim.amount), [18, -18]);
});

test("QA export: the same answer from the database as from the Base table, and from the Base table until the switch", async (t) => {
  const w = world(t);
  w.case(); w.case("CHATB", { "LiveChat Account": "lc2" }); w.case("");
  w.old({ "Chat ID": "CHATA", "CA Record ID": "recCaseA", Amount: 450, "ATL Approved By": "Siti" });
  w.old({ "Chat ID": "CHATA", "CA Record ID": "recCaseA", Amount: -450, Program: "undo:ltvTest" });
  w.old({ "Chat ID": "CHATB", "LiveChat Account": "lc1" });
  w.old({ "Chat ID": "CHATA" }, { createdAt: w.now - 91 * DAY });
  const old = await w.export(w.secondSite), readsBase = () => w.baseCalls.filter(({ table, kind }) => table === "tblClaimLog1" && kind === "search").length;
  assert.deepEqual(await w.export(), old, "not started yet");
  await w.claim(7, { chatId: "CHATB", caseChatId: "CHATB", accountKey: "lc2" }); await w.pass(MIN);
  const before = await w.export();
  assert.equal(before.rows[1].claims.length, 1);
  await w.script("start");
  const reads = readsBase(), now = await w.export();
  assert.equal(readsBase(), reads, "the Base table is not asked any more");
  assert.deepEqual(now, before, "also the record ID of a claim that was saved here before the switch");
  assert.deepEqual(now.rows[0].claims.map(({ amount, atlApprovedBy, bonusOver300 }) => [amount, atlApprovedBy, bonusOver300]), [[450, "Siti", true], [-450, null, false]]);
  assert.deepEqual(now.rows[0].claimNetByProgram, { ltvTest: 0 });
  await w.claim(20);
  const id = (await w.export()).rows[0].claims.at(-1).recordId;
  await w.pass(5 * MIN);
  const claims = (await w.export()).rows[0].claims;
  assert.deepEqual([claims.length, claims.at(-1).recordId, claims.at(-1).amount], [3, id, 20], "a line keeps its ID");
  w.down.worker = true;
  const down = (await w.export()).rows[0];
  assert.deepEqual([down.claimsComplete, down.warnings], [false, ["Claim history could not be read."]]);
});

test("the 90-day cleanup never touches the claim log, whatever it is asked", async (t) => {
  const w = world(t);
  w.old({}, { createdAt: w.now - 200 * DAY });
  w.row({ Username: "player1" }, { table: w.cases, createdAt: w.now - 10 * DAY });
  for (const body of [{ apply: true }, { apply: true, scopes: ["claims"] }]) {
    const answer = JSON.parse((await retention({ env: { ...w.env, SCAN_KEY: "k" }, headers: { "x-scan-key": "k" }, httpMethod: "POST", body: JSON.stringify(body) })).body);
    assert.deepEqual([answer.ok, answer.deleted.claims, answer.next.claims ?? null], [true, 0, null]);
  }
  assert.equal(w.base.size, 1);
  assert.equal(w.baseCalls.filter(({ table }) => table === "tblClaimLog1").length, 0);
});

// ---- the widget ----
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const from = app.indexOf("function reportClaim("), to = app.indexOf("// Unknown / Non-VVIP player (no ID");
function widget(answers) {
  const kept = new Map(), sent = [], status = [], timers = [];
  const context = vm.createContext({
    state: { A: { chatUrl: "https://my.livechatinc.com/chats/C1/T1", username: "zzali", brand: "EZ", caRecordId: "rec1", liveChatAccount: "lc1" } },
    previewMode: false, selectedAgent: "Aina", currentLiveChatAccount: "lc1", Date, Math, JSON, String, Array, Error,
    setTimeout: (job) => setImmediate(job), setInterval: (job, ms) => timers.push([job, ms]),
    localStorage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: (key) => kept.delete(key) },
    setStatus: (text, kind) => status.push({ text, kind }),
    fetch: async (url, init) => { sent.push(JSON.parse(init.body)); const next = answers.length > 1 ? answers.shift() : answers[0]; if (next === "lost") throw new Error("lost"); return { status: next, json: async () => ({ ok: next === 200, warnings: [] }) }; },
  });
  vm.runInContext(app.slice(from, to), context);
  const wait = async () => { for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return { answers, kept, sent, status, claim: async (amount) => { context.reportClaim("A", { program: "ltvTest", amount }); await wait(); }, minute: async () => { assert.equal(timers[0][1], 60_000); await timers[0][0](); await wait(); } };
}

test("the site cannot be reached: the widget keeps the report and sends the same one every minute until it is taken", async () => {
  const w = widget(["lost"]);
  await w.claim("18"); await w.claim("20");
  assert.equal(w.sent.length, 6, "three tries each");
  assert.equal(JSON.parse(w.kept.get("rc-claim-reports")).length, 2);
  assert.match(w.status.at(-1).text, /sent again by itself\. Do not claim again\./);
  await w.minute(); assert.equal(JSON.parse(w.kept.get("rc-claim-reports")).length, 2);
  w.answers.splice(0, 1, 503, 200); await w.minute(); assert.equal(JSON.parse(w.kept.get("rc-claim-reports")).length, 2, "an error of the server is not an answer");
  await w.minute();
  assert.equal(w.kept.has("rc-claim-reports"), false);
  assert.deepEqual(w.sent.slice(-2).map((body) => [body.claim.amount, body.eventTime]), [w.sent[0], w.sent[3]].map((body) => [body.claim.amount, body.eventTime]));
  const calls = w.sent.length; await w.minute(); assert.equal(w.sent.length, calls, "nothing kept, nothing asked");
});

test("a report that is taken is not kept; one the server refuses is not sent for ever", async () => {
  const ok = widget([200]); await ok.claim("18");
  assert.deepEqual([ok.sent.length, ok.kept.size, ok.status.length], [1, 0, 0]);
  const refused = widget(["lost", "lost", "lost", 400]); await refused.claim("18"); await refused.minute();
  assert.equal(refused.kept.size, 0);
});
