// The maintenance tracking table and Follow Up Detail. Fakes only: Lark, the ticket system and KV are in memory.
import test from "node:test";
import assert from "node:assert/strict";
import { initEnv } from "./_lib/lark.js";
import { followUpRemark } from "./_lib/followups.js";
import { TRAINING_USERNAME } from "./_lib/training.js";
import { fillAgents, isMaintenance, retryDelay, rowsWithoutAgent, trackingSetup } from "./_lib/maintenance-tracking.js";
import { resetTicketRateLimit, resetTicketReadCache } from "./_lib/tickets.js";
import { handler as record } from "./lark-record.js";
import { handler as createTicket } from "./ticket-create.js";
import { handler as comment } from "./ticket-comment.js";

retryDelay.ms = 0;
const REF = "TK2612270001";
const LINK = "https://my.livechatinc.com/chats/CHAT1/THREAD1";
const TRACKING = [["Username/UID", 1], ["Brand", 3, ["EZ", "VS"]], ["Tier", 1], ["Agent Name", 3, ["Alice"]], ["Query Type", 3, ["WD Delay"]], ["Ticket ID", 1], ["Date Created", 1001], ["Chat Link", 15], ["Follow Up Detail", 1]];
const CASES = ["Username", "Brand", "Agent Name", "Inquiry", "Status", "Chat ID", "Thread ID", "LiveChat Account", "Player Tier at Lookup", "Ticket ID", "Follow Up Detail", "link"].map((name) => [name, 1]);
let serial = 0;

function world(t, { caseRow = {}, tracking = TRACKING, cases = CASES, table = true, failCreates = 0, pointerLags = false } = {}) {
  const n = ++serial;
  const w = { calls: [], posted: [], background: [], kv: new Map(), failCreates, failTracking: 0, tokens: new Map(), trackingFields: tracking };
  w.tables = { [`cases${n}`]: new Map([["rec1", { Username: "player1", Brand: "EZ", "Agent Name": "Alice", ...caseRow }]]), [`track${n}`]: new Map() };
  w.cases = w.tables[`cases${n}`]; w.track = w.tables[`track${n}`];
  const kv = {
    get: async (key) => (pointerLags && key.startsWith("mtrack:") ? null : w.kv.get(key) ?? null),
    put: async (key, value) => { w.kv.set(key, value); },
    list: async ({ prefix }) => ({ keys: [...w.kv.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
  w.env = { LARK_APP_ID: `mt${n}`, LARK_APP_SECRET: "fake", LARK_BASE_APP_TOKEN: `mt-base${n}`, LARK_TABLE_CUSTOMER_APPROACHING: `cases${n}`, ...(table ? { LARK_TABLE_MAINTENANCE_TRACKING: `track${n}` } : {}), TICKETS_API_KEY: "fake", UNKNOWN_TICKS: kv };
  initEnv(w.env); resetTicketRateLimit(); resetTicketReadCache();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetTicketRateLimit(); resetTicketReadCache(); });
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const ok = (data) => answer({ code: 0, msg: "ok", data });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input)), method = options.method || "GET";
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    if (url.pathname.includes("tenant_access_token")) return answer({ code: 0, tenant_access_token: "fake", expire: 3600 });
    const lark = /\/tables\/([^/]+)\/(fields|records)(?:\/([^/]+))?/.exec(url.pathname);
    if (!lark) {
      if (method === "POST" && url.pathname.endsWith("/tickets")) { w.posted.push(body); return answer({ ok: true, id: 77, ref: REF }, 201); }
      if (method === "POST") return answer({ ok: true, comment: { id: 9 } }, 201);
      return answer({ ok: true, ticket: { id: 77, ref: REF, fields: w.ticketFields || {} } });
    }
    const [, tableId, kind, id] = lark, rows = w.tables[tableId];
    if (kind === "fields") return ok({ items: (rows === w.track ? w.trackingFields : cases).map(([field_name, type, options_]) => ({ field_name, type, property: options_ ? { options: options_.map((name) => ({ name })) } : null })) });
    const what = id === "search" ? "search" : { GET: "get", PUT: "update", POST: "create" }[method];
    w.calls.push(`${what} ${rows === w.track ? "tracking" : "case"}`);
    const shown = ([record_id, fields]) => ({ record_id, fields });
    if (what === "search") {
      const { conjunction, conditions } = body.filter;
      const hit = ([, fields]) => conditions[conjunction === "or" ? "some" : "every"](({ field_name, operator, value }) => (operator === "isEmpty" ? !fields[field_name] : operator === "contains" ? String(fields[field_name] || "").includes(value[0]) : String(fields[field_name] || "") === value[0]));
      return ok({ items: [...rows].filter(hit).map(shown), has_more: false });
    }
    if (what === "create") {
      if (w.failCreates-- > 0) return answer({ code: 1255040, msg: "timeout" });
      const token = url.searchParams.get("client_token");
      assert.ok(token, "a repeated create must be recognised by Lark");
      if (!w.tokens.has(token)) { w.tokens.set(token, `row${rows.size + 1}`); rows.set(w.tokens.get(token), body.fields); }
      return ok({ record: { record_id: w.tokens.get(token), fields: body.fields } });
    }
    if (!rows.has(id)) return answer({ code: 1254043, msg: "RecordIdNotFound" });
    if (what === "update") {
      if (rows === w.track && w.failTracking-- > 0) return answer({ code: 1255040, msg: "timeout" });
      rows.set(id, { ...rows.get(id), ...body.fields });
    }
    return ok({ record: { record_id: id, fields: rows.get(id) } });
  };
  const run = async (handler, body) => {
    const result = await handler({ httpMethod: "POST", env: w.env, headers: {}, body: JSON.stringify(body), waitUntil: (job) => w.background.push(job) });
    w.duringRequest = [...w.calls];
    await Promise.all(w.background.splice(0));
    return { status: result.statusCode, ...JSON.parse(result.body) };
  };
  w.save = (extra = {}) => run(record, { recordId: "rec1", username: "player1", agentName: "Alice", brand: "EZ", inquiry: ["PG Maintenance"], status: "Solved", chatLink: LINK, accountKey: "lc1", ...extra });
  w.ticket = ({ inquiry = ["PG Maintenance"], ...extra } = {}) => run(createTicket, {
    fields: { member_id: "player1", member_platform: "EZ96", query_type: "wd_delay", toDepartment: "PYM_MYR" }, chatLink: LINK,
    caseContext: { caRecordId: "rec1", username: "player1", agentName: "Alice", accountKey: "lc1", chatLink: LINK },
    tracking: { inquiry, username: "player1", brand: "EZ", tier: "Tier V", queryType: "WD DELAY" }, ...extra,
  });
  w.followUp = (remark = "Told the player it is done") => run(comment, { ref: REF, body: `Follow-up done: customer updated\nRemark: ${remark}\nAgent: Alice\nTime: 27 Dec 2026, 16:30 (Malaysia time)\nChat: https://my.livechatinc.com/chats/CHAT1/THREAD9`, author: { accountKey: "lc1", agentToken: "fake" } });
  w.linked = () => { w.ticketFields = { member_id: "player1", query_type: "wd_delay", remarks: `Please check\n\nChat: ${LINK}\nCA record: rec1` }; };
  return w;
}
const rows = (table) => [...table.values()];

test("a ticket on a maintenance case is in both tables, with the columns as Lark wants them", async (t) => {
  const w = world(t);
  assert.equal((await w.ticket()).status, 201);
  assert.deepEqual(rows(w.track), [{ "Username/UID": "player1", Brand: "EZ", Tier: "Tier V", "Agent Name": "Alice", "Query Type": "WD Delay", "Ticket ID": REF, "Chat Link": { link: LINK, text: LINK } }], "the existing Query Type option is used, and Date Created is left to Lark");
  assert.equal(w.cases.get("rec1")["Ticket ID"], `${REF} | 77`);
  assert.ok(!JSON.stringify(w.posted).includes("Tier V"), "the ticket system is not sent the tracking details");
});

test("the username is saved lowercase and without spaces or invisible characters, from the widget and from the ticket", async (t) => {
  for (const [tracking, fields] of [[{ username: " Sahabudin 10\u200B\n" }, {}], [{ username: "" }, { member_id: "\u00A0SAHABUDIN10 " }]]) {
    const w = world(t);
    await w.ticket({ tracking: { inquiry: ["PG Maintenance"], brand: "EZ", ...tracking }, fields: { toDepartment: "PYM_MYR", ...fields } });
    assert.equal(rows(w.track)[0]["Username/UID"], "sahabudin10");
  }
  const later = world(t);
  await later.ticket({ inquiry: [] });
  await later.save({ username: "Player1" });
  assert.equal(rows(later.track)[0]["Username/UID"], "player1");
});

test("the agent's name is saved, whichever way the row is made", async (t) => {
  const agent = (w) => rows(w.track)[0]["Agent Name"];
  const noCase = world(t);
  await noCase.ticket({ caseContext: undefined, tracking: { inquiry: ["PG Maintenance"], username: "player1", brand: "EZ", agentName: "96 Bob" } });
  assert.equal(agent(noCase), "96 Bob", "a chat without a case; a name the column does not have yet is sent as it is");
  const later = world(t);
  await later.ticket({ inquiry: [] });
  await later.save();
  assert.equal(agent(later), "Alice", "the inquiry was picked after the ticket");
  const followed = world(t, { caseRow: { Inquiry: "PG Maintenance" } });
  followed.linked();
  await followed.followUp();
  assert.equal(agent(followed), "Alice", "the row is first made at the follow-up");
  const old = world(t, { tracking: TRACKING.filter(([name]) => name !== "Agent Name") });
  await old.ticket();
  assert.equal(old.track.size, 1, "a table without the column still gets its row");
  assert.deepEqual((await trackingSetup()).tracking.missing, ["Agent Name"]);
});

test("rows without an agent get the name from the case with the same ticket; nothing else is touched or guessed", async (t) => {
  const w = world(t, { caseRow: { "Ticket ID": "TK2612270001 | 77\nTK2612270002 | 78" } });
  w.cases.set("rec2", { "Agent Name": "96 Bob", "Ticket ID": "TK2612270003 | 79" });
  w.cases.set("rec3", { "Agent Name": "Alice", "Ticket ID": "TK2612270005 | 80" });
  w.cases.set("rec4", { "Agent Name": "96 Bob", "Ticket ID": "TK2612270005 | 80" });
  const put = (id, ref, extra = {}) => w.track.set(id, { "Username/UID": id, "Ticket ID": ref, ...extra });
  put("a", "TK2612270001"); put("b", "TK2612270002"); put("c", "TK2612270003");
  put("kept", "TK2612270003", { "Agent Name": "Typed by hand" });
  put("unknown", "TK2612270004"); put("two", "TK2612270005"); put("blank", "");
  assert.equal((await rowsWithoutAgent()).rows.length, 5, "a row without a ticket number is not counted");
  w.calls.length = 0;
  assert.deepEqual(await fillAgents(), { filled: 3, left: ["TK2612270004", "TK2612270005"] });
  assert.deepEqual(w.calls, ["search tracking", "search case", ...Array(3).fill("update tracking")], "one search for all tickets together");
  assert.deepEqual(["a", "b", "c", "kept", "unknown", "two", "blank"].map((id) => w.track.get(id)["Agent Name"]), ["Alice", "Alice", "96 Bob", "Typed by hand", undefined, undefined, undefined]);
  assert.equal(w.track.get("a")["Username/UID"], "a");
  w.calls.length = 0;
  assert.equal((await fillAgents()).filled, 0);
  assert.ok(!w.calls.includes("update tracking"), "pressing it again changes nothing");
});

test("one row that cannot be written is listed; without the column or the table nothing is read", async (t) => {
  const w = world(t, { caseRow: { "Ticket ID": "TK2612270001 | 77\nTK2612270002 | 78" } });
  w.track.set("a", { "Ticket ID": "TK2612270001" }); w.track.set("b", { "Ticket ID": "TK2612270002" });
  w.failTracking = 99;
  assert.deepEqual(await fillAgents(), { filled: 0, left: ["TK2612270001", "TK2612270002"] });
  const old = world(t, { tracking: TRACKING.filter(([name]) => name !== "Agent Name") });
  assert.deepEqual(await fillAgents(), { filled: 0, left: [] });
  assert.deepEqual(old.calls, []);
  world(t, { table: false });
  assert.deepEqual((await rowsWithoutAgent()).rows, []);
});

test("lookup columns are left to Lark: the row is still made, and the admin page does not call them missing", async (t) => {
  const w = world(t, { tracking: TRACKING.map(([name, ...rest]) => (/^(Tier|Query Type)$/.test(name) ? [name, 19] : [name, ...rest])) });
  await w.ticket();
  assert.deepEqual(Object.keys(rows(w.track)[0]).sort(), ["Agent Name", "Brand", "Chat Link", "Ticket ID", "Username/UID"]);
  assert.deepEqual((await trackingSetup()).tracking, { set: true, missing: [], byLark: ["Tier", "Query Type"] });
});

test("only maintenance and a ticket together make a row", async (t) => {
  const w = world(t);
  await w.ticket({ inquiry: ["Feedback"] });
  await w.ticket({ tracking: undefined });
  assert.equal(w.track.size, 0, "a ticket on another inquiry");
  const noTicket = world(t);
  await noTicket.save();
  assert.equal(noTicket.track.size, 0, "a maintenance case without a ticket");
  assert.deepEqual(noTicket.calls, ["search case", "update case"], "and it costs no extra Lark call");
  assert.deepEqual([["PG Maintenance"], ["Feedback", "Maintenance"], "pg maintenance", [], ["Feedback"], undefined].map(isMaintenance), [true, true, true, false, false, false]);
});

test("the ticket came first and the inquiry later: saving the case adds the row, once", async (t) => {
  const w = world(t, { caseRow: { "Player Tier at Lookup": "Tier 3" } });
  await w.ticket({ inquiry: [] });
  assert.equal(w.track.size, 0);
  w.calls.length = 0;
  assert.equal((await w.save()).status, 200);
  assert.deepEqual(w.calls.sort(), ["create tracking", "search case", "update case"], "one create more, no extra read");
  assert.deepEqual([rows(w.track)[0]["Ticket ID"], rows(w.track)[0].Tier, rows(w.track)[0]["Query Type"]], [REF, "Tier 3", "WD Delay"]);
  await w.save();
  await w.save({ inquiry: ["Maintenance"] });
  assert.equal(w.track.size, 1);
});

test("storage that is behind, a retry and a failed first try never make a second row", async (t) => {
  const w = world(t, { pointerLags: true, failCreates: 1 });
  await w.ticket();
  await w.save();
  await w.save();
  assert.equal(w.track.size, 1);
});

test("a tracking table that fails, is missing or is not set never fails the ticket or the case", async (t) => {
  const failing = world(t, { failCreates: 99 });
  assert.equal((await failing.ticket()).status, 201);
  assert.equal((await failing.save()).status, 200);
  assert.equal(failing.cases.get("rec1").Status, "Solved");
  const unset = world(t, { table: false });
  assert.equal((await unset.ticket()).status, 201);
  assert.equal((await unset.save()).status, 200);
  assert.ok(unset.calls.every((call) => call.endsWith("case")));
});

test("the training player and a read-only case leave nothing in the table", async (t) => {
  const w = world(t);
  await w.ticket({ caseContext: undefined, tracking: { inquiry: ["PG Maintenance"], username: TRAINING_USERNAME } });
  await w.save({ readOnly: true });
  assert.deepEqual([w.track.size, w.posted.length, w.calls.length], [0, 0, 0]);
});

test("a follow-up is added to both tables, under what is already there", async (t) => {
  const w = world(t);
  await w.ticket(); await w.save(); w.linked();
  assert.equal((await w.followUp("Told the player\nit is done")).status, 201);
  await w.followUp("Asked again");
  for (const table of [w.cases, w.track]) {
    const lines = rows(table)[0]["Follow Up Detail"].split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0], new RegExp(`^\\d\\d/\\d\\d/\\d{4} \\d\\d:\\d\\d \\| ${REF} \\| Alice: Told the player it is done$`));
    assert.match(lines[1], /Alice: Asked again$/);
  }
  assert.ok(![...w.kv.values()].join().includes("Asked again"), "the remark is not kept in KV");
});

test("a follow-up on any other ticket is added to Customer Approaching only", async (t) => {
  const w = world(t);
  await w.ticket({ inquiry: ["Feedback"] }); w.linked(); w.calls.length = 0;
  await w.followUp();
  assert.match(w.cases.get("rec1")["Follow Up Detail"], /Alice: Told the player/);
  assert.equal(w.track.size, 0);
  assert.deepEqual(w.calls, ["get case", "update case"]);
});

test("the agent does not wait for Lark: both rows are written beside the answer", async (t) => {
  const w = world(t);
  await w.ticket(); w.linked(); w.calls.length = 0;
  await w.followUp();
  assert.deepEqual(w.duringRequest, []);
  assert.deepEqual(w.calls.sort(), ["get case", "get tracking", "update case", "update tracking"]);
});

test("a ticket that does not name its case is found by its number or its chat; nothing is guessed", async (t) => {
  const w = world(t, { caseRow: { "Thread ID": "THREAD1" } });
  w.ticketFields = { remarks: `Chat: ${LINK}` };
  await w.followUp();
  assert.match(w.cases.get("rec1")["Follow Up Detail"], /Alice/);
  const shared = world(t, { caseRow: { "Thread ID": "THREAD1" } });
  shared.cases.set("rec2", { "Thread ID": "THREAD1", Username: "other" });
  shared.ticketFields = { remarks: `Chat: ${LINK}` };
  await shared.followUp();
  assert.ok(rows(shared.cases).every((row) => !row["Follow Up Detail"]), "two cases in that chat, neither with the ticket");
  shared.cases.get("rec2")["Ticket ID"] = `${REF} | 77`;
  await shared.followUp();
  assert.match(shared.cases.get("rec2")["Follow Up Detail"], /Alice/);
});

test("one table failing does not stop the other, and the second try writes no line twice", async (t) => {
  const w = world(t);
  await w.ticket(); w.linked(); w.failTracking = 1;
  await w.followUp();
  for (const table of [w.cases, w.track]) assert.equal(rows(table)[0]["Follow Up Detail"].split("\n").length, 1);
  const noColumn = world(t, { cases: CASES.filter(([name]) => name !== "Follow Up Detail") });
  await noColumn.ticket(); noColumn.linked();
  assert.equal((await noColumn.followUp()).status, 201);
  assert.match(rows(noColumn.track)[0]["Follow Up Detail"], /Alice/);
});

test("the remark is read from the comment the widget writes, and other comments have none", () => {
  const text = (remark) => `Follow-up done: customer updated\nRemark: ${remark}\nAgent: Alice\nTime: 1 Dec 2026, 10:00 (Malaysia time)\nChat: ${LINK}`;
  assert.equal(followUpRemark(text("one\ntwo")), "one\ntwo");
  assert.equal(followUpRemark(text("x").replace("\nAgent: Alice", "")), "x");
  assert.equal(followUpRemark("Customer confirmed."), "");
});

test("the admin page is told which table or column is missing", async (t) => {
  world(t);
  assert.deepEqual(await trackingSetup(), { tracking: { set: true, missing: [], byLark: [] }, cases: { set: true, missing: [], byLark: [] } });
  world(t, { tracking: TRACKING.filter(([name]) => name !== "Tier").map(([name, ...rest]) => (name === "Follow Up Detail" ? [name, 17] : [name, ...rest])), cases: [["Username", 1]] });
  assert.deepEqual(await trackingSetup(), { tracking: { set: true, missing: ["Tier", "Follow Up Detail"], byLark: [] }, cases: { set: true, missing: ["Follow Up Detail"], byLark: [] } });
  world(t, { table: false });
  assert.equal((await trackingSetup()).tracking.set, false);
});
