// After a clean-up of Customer Approaching: the site's lists also have the deleted rows, the widget gives a clear answer, and the
// scripts that need every row stop. Made-up data only; the real endpoints and Workers on a fake Lark.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handler as exportHandler, resetExportCache } from "../functions/qa-export.js";
import { handler as crosscheck } from "../functions/crosscheck.js";
import { handler as lastUsername } from "../functions/lark-last-username.js";
import { handler as admin } from "../functions/player-profile-admin.js";
import { recordFollowUpDetail } from "../functions/_lib/maintenance-tracking.js";
import { isHiddenPath } from "../functions/_middleware.js";
import { caseCleanup } from "../scripts/case-cleanup.mjs";
import { stopWhenCleaned } from "../scripts/case-tables.mjs";
import { topUp } from "../scripts/profile-topup.mjs";
import { inquiryImport } from "../scripts/inquiry-import.mjs";
import { inquiryLeftOut } from "../scripts/inquiry-left-out.mjs";
import { bonusDates } from "../scripts/bonus-dates.mjs";
import { oldClaims } from "../scripts/old-claims.mjs";
import { SECRET } from "./profile-world.mjs";
import { CLEANUP_SECRET, CLEANUP_URL, cleanupWorld, DAY, MIN, T } from "./cleanup-world.mjs";

const day = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
// Two cases were deleted, two are still in the table.
async function cleaned(t, options) {
  const w = await cleanupWorld(t, { keep: 2, ...options }); w.profileId = w.player(); w.inPnl(); await w.pass(20 * MIN);
  w.columns[T.ca] = ["Username", "Brand", "Agent Name", "Inquiry", "Status", "Released amount", "Chat ID", "Thread ID", "LiveChat Account", "VIP Status", "Player Tier at Lookup", "Customer Gave ID", "Ticket ID", "Agent Acknowledgment For Double Bonus", "Follow Up Detail"].map((field_name) => ({ field_name, type: 1 })).concat({ field_name: "Created Time", type: 1001 });
  w.from = Date.now(); w.claim = await w.goodClaim(); w.inquiry = await w.goodInquiry("PG Maintenance", { chatLink: "https://my.livechatinc.com/chats/CHAT2/THREAD2", chatId: "CHAT2", threadId: "THREAD2", accountKey: "lc1" });
  await w.pass(11 * MIN); const extra = { "Chat ID": "CHAT3", "Thread ID": "THREAD3", "LiveChat Account": "lc1", link: { link: "https://my.livechatinc.com/chats/CHAT3/THREAD3", text: "https://my.livechatinc.com/chats/CHAT3/THREAD3" } };
  w.third = w.openCase(extra); w.fourth = w.openCase(extra); w.to = Date.now(); await w.later(3); await w.run("dry"); await w.run("delete");
  assert.deepEqual(w.rowsLeft(), [w.third, w.fourth]);
  Object.assign(w.env, { QA_EXPORT_KEY: "fake-export", QA_EXPORT_CREATED_TIME_FIELD: "Created Time", SCAN_KEY: "fake-scan" }); resetExportCache(); t.after(resetExportCache);
  // The fake Lark knows no dates; the range is checked by the site itself.
  w.onLark = async ({ kind, table, body }, run) => { if (kind === "search" && table === T.ca && body.filter?.conditions?.some(({ field_name: name }) => name === "Created Time")) { const keep = body.filter.conditions; body.filter.conditions = []; const answer = await run(); body.filter.conditions = keep; return answer; } };
  w.exported = async (query = {}) => { const got = await exportHandler({ httpMethod: "GET", headers: { "x-export-key": "fake-export" }, env: w.env, queryStringParameters: { from: day(w.from), to: day(w.to), account: "all", part: "cases", ...query } }); return { status: got.statusCode, ...JSON.parse(got.body) }; };
  w.all = async (query = {}) => { const rows = []; let cursor = ""; for (let i = 0; i < 20; i++) { const page = await w.exported({ ...query, ...(cursor ? { cursor } : {}) }); assert.equal(page.status, 200); rows.push(...page.rows); cursor = page.next; if (!cursor) return rows; } throw new Error("no end"); };
  w.check = async (body) => JSON.parse((await crosscheck({ httpMethod: "POST", headers: { "x-scan-key": "fake-scan" }, env: w.env, body: JSON.stringify(body) })).body);
  return w;
}

test("the export has the deleted cases too, each once and with all it had", async (t) => {
  const w = await cleaned(t);
  for (const limit of ["1", "3", "25"]) { resetExportCache(); assert.deepEqual((await w.all({ limit })).map(({ recordId }) => recordId).sort(), [w.claim, w.inquiry, w.third, w.fourth].sort(), limit); }
  const row = (await w.all()).find(({ recordId }) => recordId === w.claim), copy = w.copyOf(w.claim);
  assert.deepEqual([row.createdTime, row.username, row.brand, row.inquiry, row.status, row.releasedAmount, row.chatId, row.threadId, row.account, row.agent], [copy.created, "player1", "RM", ["Grace Period"], "Given", 18, "CHAT1", `TH-${w.claim}`, "lc1", "Amy"]);
  assert.deepEqual((await w.all({ account: "lc2" })), []); assert.deepEqual((await w.all({ from: day(w.to + 2 * DAY), to: day(w.to + 2 * DAY) })), []);
});

test("the export never ends without the deleted cases when the clean-up server is down", async (t) => {
  const w = await cleaned(t); w.cleanupDown = true;
  const first = await w.exported(); assert.ok(first.next); assert.equal((await w.exported({ cursor: first.next })).status, 503);
  w.cleanupDown = false; resetExportCache(); assert.equal((await w.exported({ cursor: first.next })).rows.length, 2);
});

test("not set up: the export and the QA lists are as before, and nobody is asked", async (t) => {
  const w = await cleaned(t); delete w.env.CLEANUP_SERVER_URL; w.cleanupDown = true;
  assert.equal((await w.exported()).next, null); assert.equal((await w.check({ step: "recorded" })).next, ""); assert.deepEqual((await w.check({ step: "chatlog", threadId: "THREAD2" })).rows, []);
});

test("QA tab: a deleted case is still recorded, for the whole list and for one chat", async (t) => {
  const w = await cleaned(t), threads = []; let pageToken = "", pages = 0;
  do { const page = await w.check({ step: "recorded", fromMs: w.from - DAY, pageToken }); assert.equal(page.ok, true); threads.push(...page.threads); pageToken = page.next; } while (pageToken && ++pages < 10);
  assert.deepEqual([...new Set(threads)].sort(), ["THREAD2", "THREAD3", `TH-${w.claim}`].sort());
  const { rows } = await w.check({ step: "chatlog", threadId: "THREAD2" });
  assert.deepEqual(rows.map(({ recordId, inquiry, agent }) => [recordId, inquiry, agent]), [[w.inquiry, ["PG Maintenance"], "Amy"]]);
  w.cleanupDown = true; assert.equal((await w.check({ step: "chatlog", threadId: "THREAD2" })).ok, false); assert.equal((await w.check({ step: "chatlog", threadId: "THREAD3" })).rows.length, 2);
  assert.equal((await w.check({ step: "recorded", pageToken: "copy:" })).ok, false);
});

test("the username of a chat is found in the Player Profile when P&L has no link any more", async (t) => {
  const w = await cleaned(t), ask = async (chatId, brand = "RM") => JSON.parse((await lastUsername({ env: w.env, body: JSON.stringify({ chatId, brand }) })).body);
  const fields = JSON.stringify({ ...w.profile(w.profileId), "Latest LC Link": { link: "https://my.livechatinc.com/chats/CHAT77/TH77", text: "x" } }); w.hub.all("UPDATE rows SET fields = ?", fields);
  assert.deepEqual(await ask("CHAT77"), { ok: true, found: true, username: "player1" }); assert.equal((await ask("CHAT77", "VS")).found, false); assert.equal((await ask("CHAT78")).found, false);
  w.tables[T.pnl].values().next().value.fields["Live Chat link"] = "https://my.livechatinc.com/chats/CHAT77/TH1"; w.sent.length = 0; assert.equal((await ask("CHAT77")).found, true); assert.equal(w.sent.length, 0, "P&L knows it: the profile is not asked");
});

test("a save of a case that was deleted: a clear answer at once, and no new row", async (t) => {
  const w = await cleaned(t), got = await w.save(w.inquiry, { username: "player1", brand: "RM", inquiry: ["KYC"], status: "Done", claimSecret: false, releasedAmount: "" });
  assert.deepEqual([got.status, got.gone, got.kept], [410, true, undefined]); assert.deepEqual(w.rowsLeft(), [w.third, w.fourth]); assert.equal(w.kv.map.size, 0);
});

test("a follow-up of a ticket of a deleted case does not go to the other case of that chat", async (t) => {
  const w = await cleaned(t), ticket = { fields: { remarks: `Chat: https://my.livechatinc.com/chats/CHAT3/THREAD3\nCA record: ${w.inquiry}` } }; w.tables[T.ca].delete(w.fourth);
  // The fake Lark knows no "or": this search finds the one case that is left of the chat.
  w.onLark = async ({ kind, table }) => { if (kind === "search" && table === T.ca) return new Response(JSON.stringify({ code: 0, data: { items: [w.tables[T.ca].get(w.third)], has_more: false } })); };
  w.calls.length = 0; await recordFollowUpDetail(w.env, { ref: "TK2612290001", ticket, agent: "Amy", remark: "done", at: Date.now() });
  assert.ok(w.calls.some(({ kind }) => kind === "search")); assert.equal(w.tables[T.ca].get(w.third).fields["Follow Up Detail"], undefined);
  // Without a case on the ticket the only case of the chat is still the one.
  await recordFollowUpDetail(w.env, { ref: "TK2612290001", ticket: { fields: { remarks: "Chat: https://my.livechatinc.com/chats/CHAT3/THREAD3" } }, agent: "Amy", remark: "done", at: Date.now() });
  assert.match(w.tables[T.ca].get(w.third).fields["Follow Up Detail"], /Amy: done/);
});

test("the five scripts that need every row stop after the first delete, and not before", async (t) => {
  const url = "https://profile.test", lark = { LARK_APP_ID: "app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base" }, quiet = { pause: async () => {}, log: () => {}, dryRuns: { read: () => null, write: () => {} } };
  const w = await cleaned(t), claims = async (address) => { const what = new URL(address).pathname.slice(1); return new Response(JSON.stringify(await w.workerEnv.CLAIM_LOG.get().ask(what, {}))); };
  const before = w.calls.length, runs = {
    topUp: () => topUp({ url, secret: SECRET, tables: [T.ca], ...quiet }), inquiryImport: () => inquiryImport({ url, secret: SECRET, tables: [T.ca], ...quiet }), bonusDates: () => bonusDates({ url, secret: SECRET, ...quiet }),
    inquiryLeftOut: () => inquiryLeftOut({ env: { ...lark, PROFILE_SERVER_URL: url, PROFILE_SECRET: SECRET }, ...quiet }),
    oldClaims: () => oldClaims({ env: { ...lark, CLAIM_LOG_URL: "https://claims.test", CLAIM_LOG_SECRET: SECRET }, fetcher: claims, ...quiet }), early: () => oldClaims({ env: { ...lark, CLAIM_LOG_URL: "https://claims.test", CLAIM_LOG_SECRET: SECRET }, early: true, fetcher: claims, ...quiet }),
  };
  for (const [name, run] of Object.entries(runs)) await assert.rejects(run(), /^Error: STOPPED: the automatic clean-up has deleted rows/, name);
  assert.equal(w.calls.length, before, "nothing was read from Lark");
  const says = (status, body) => stopWhenCleaned({ url, secret: SECRET, pause: async () => {}, fetcher: async () => new Response(JSON.stringify(body), { status }) });
  await says(404, { ok: false }); await says(200, { ok: true, at: 0 }); await assert.rejects(says(502, { ok: false }), /no answer/);
});

test("the script: a dry run, then YES, then at most 500 rows; the file with the copy; no player in what it prints", async (t) => {
  const w = await cleanupWorld(t); w.player(); w.inPnl(); await w.pass(20 * MIN); const id = await w.goodClaim(), kept = await w.goodInquiry(); w.tables[T.ca].get(kept).fields["Player D.O.B"] = 1; await w.later(3); w.openCase();
  const said = [], memory = {}, run = (mode, more = {}) => caseCleanup({ url: CLEANUP_URL, secret: CLEANUP_SECRET, mode, log: (text) => said.push(text), pause: () => w.ring(1), dryRuns: { read: (part) => memory[part] || null, write: (part, value) => { memory[part] = value; } }, ...more });
  await assert.rejects(run("delete"), /no dry run in the last 60 minutes/); await assert.rejects(run("x"), /Unknown option/);
  await run("dry"); assert.match(said.join("\n"), /Can be deleted: 1, .*\nLooked at, and stay: 1/); assert.match(said.join("\n"), new RegExp(`has a Player D.O.B: ${kept}`)); assert.ok(w.rowsLeft().includes(id));
  await assert.rejects(run("delete", { question: async () => "yes" }), /Not confirmed/); assert.ok(w.rowsLeft().includes(id));
  const done = await run("delete", { question: async () => "YES" }); assert.equal(done.deleted, 1); assert.ok(!w.rowsLeft().includes(id));
  const file = join(tmpdir(), `cleanup-test-${process.pid}.jsonl`); t.after(async () => (await import("node:fs")).rmSync(file, { force: true }));
  assert.equal((await run("save-copy", { save: file })).rows, 1); assert.deepEqual(JSON.parse(readFileSync(file, "utf8").trim()).record_id, id);
  await run("status"); assert.doesNotMatch(said.join("\n"), /player1|Amy/);
  w.settings.mode = "off"; w.cleanupAgain(); await run("dry"); await assert.rejects(run("delete", { question: async () => "YES" }), /"off"/);
  await assert.rejects(caseCleanup({ url: CLEANUP_URL, secret: "x".repeat(40), mode: "status", log: () => {}, pause: async () => {} }), /does not know this CLEANUP_SECRET/);
});

test("the admin page gets the clean-up's numbers and warnings, and has no button for it", async (t) => {
  const w = await cleaned(t), ask = async () => JSON.parse((await admin(w.event({ action: "list", accountKey: "lc1", agentToken: "tok" }))).body);
  w.livechat = async (url) => { const name = url.includes("/v2/info") ? "info" : url.split("/").pop(); return new Response(JSON.stringify(name === "info" ? { account_id: "amy", email: "amy@x.test" } : name === "list_agents" ? [{ id: "amy@x.test", account_id: "amy", name: "Amy", role: "administrator" }] : { id: "amy@x.test", account_id: "amy", name: "Amy", role: "administrator" })); };
  let got = await ask(); assert.equal(got.ok, true, got.error); assert.deepEqual([got.cleanup.deleted, got.cleanup.mode], [2, "on"]);
  w.cleanupDown = true; got = await ask(); assert.deepEqual([got.ok, got.cleanup], [true, false]); delete w.env.CLEANUP_SERVER_URL; assert.equal((await ask()).cleanup, null);
  const page = readFileSync(new URL("../profile-admin.js", import.meta.url), "utf8"), text = page.slice(page.indexOf("function cleanupText"), page.indexOf("function draw()")); assert.doesNotMatch(text, /<button/);
});

test("the Worker answers only with its secret, and its files are not on the site", async (t) => {
  const w = await cleanupWorld(t), ask = (what, secret) => w.cleanupFetch(`${CLEANUP_URL}/${what}`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" });
  assert.equal((await ask("status", "wrong")).status, 401); assert.equal((await ask("status", CLEANUP_SECRET)).status, 200); for (const what of ["tick", "alarm", "begin", "markGone"]) assert.equal((await ask(what, CLEANUP_SECRET)).status, 404, what);
  assert.ok(isHiddenPath("/cleanup-server/src/cleanup.js"));
  const settings = readFileSync(new URL("../cleanup-server/wrangler.jsonc", import.meta.url), "utf8"); assert.match(settings, /"CASE_CLEANUP": "(off|dry|on)"/);
  const same = (file, name) => readFileSync(new URL(`../${file}/wrangler.jsonc`, import.meta.url), "utf8").match(new RegExp(`"${name}": "([^"]+)"`))[1];
  for (const name of ["LARK_TABLE_PROFILE_TC", "LARK_TABLE_PROFILE_ZYRA", "DAILY_CHECK_REPLACED"]) assert.equal(same("cleanup-server", name), same("profile-server", name)); assert.equal(same("cleanup-server", "CLEANUP_TABLE"), same("profile-server", "DAILY_CHECK_TABLES"));
});
