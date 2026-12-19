// Saving a case writes the chat's ids in the SAME update, instead of reading the row and updating it a second time.
import test from "node:test";
import assert from "node:assert/strict";
import { handler } from "./lark-record.js";
import { initEnv } from "./_lib/lark.js";

const ENV = { LARK_APP_ID: "record-calls-app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base-token", LARK_TABLE_CUSTOMER_APPROACHING: "customer-table" };
const LINK = "https://my.livechatinc.com/chats/CHAT1/THREAD1";
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function withLark({ fieldNames = ["Agent Name", "Chat ID", "Thread ID", "LiveChat Account"], owner = "Agent A", put, fieldsStatus = 200, table = "customer-table" } = {}, run) {
  initEnv({ ...ENV, LARK_TABLE_CUSTOMER_APPROACHING: table });
  const calls = { gets: 0, puts: [], searches: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const text = String(url);
    const method = options.method || "GET";
    if (text.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 3600 });
    const body = options.body ? JSON.parse(options.body) : {};
    if (text.includes("/fields")) return fieldsStatus === 200
      ? json({ code: 0, data: { items: fieldNames.map((field_name) => ({ field_name })) } })
      : json({ code: 1255001, msg: "InternalError" }, fieldsStatus);
    if (text.includes("/records/search")) {
      calls.searches++;
      return json({ code: 0, data: { items: [{ record_id: "rec1", fields: { Username: "player1", "Agent Name": owner } }], has_more: false } });
    }
    if (method === "GET") { calls.gets++; return json({ code: 0, data: { record: { record_id: "rec1", fields: { Username: "player1", "Agent Name": owner } } } }); }
    if (method === "PUT") {
      calls.puts.push(body.fields);
      return put ? put(body.fields, calls.puts.length) : json({ code: 0, data: { record: { record_id: "rec1", fields: body.fields } } });
    }
    return json({ code: 0, data: {} });
  };
  try { await run(calls); } finally { globalThis.fetch = original; }
}
const save = (extra = {}) => handler({ body: JSON.stringify({ recordId: "rec1", username: "player1", agentName: "Agent A", brand: "PP",
  inquiry: ["Others"], status: "Solved", chatLink: LINK, accountKey: "lc1", ...extra }), env: {} });

test("a case save is one ownership search and ONE update that also carries the chat ids", async () => {
  await withLark({}, async (calls) => {
    const result = await save();
    const body = JSON.parse(result.body);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(body.warnings, []);
    assert.equal(calls.searches, 1);
    assert.equal(calls.gets, 0, "the row is not read back");
    assert.equal(calls.puts.length, 1);
    assert.equal(calls.puts[0].Status, "Solved");
    assert.equal(calls.puts[0]["Chat ID"], "CHAT1");
    assert.equal(calls.puts[0]["Thread ID"], "THREAD1");
    assert.equal(calls.puts[0]["LiveChat Account"], "lc1");
  });
});

test("a chat-id column the table does not have is reported as before and left out of the update", async () => {
  await withLark({ fieldNames: ["Agent Name", "Chat ID"], table: "customer-table-two-columns" }, async (calls) => {
    const body = JSON.parse((await save()).body);
    assert.deepEqual(body.warnings.sort(), ["Missing Lark field: LiveChat Account", "Missing Lark field: Thread ID"]);
    assert.equal(calls.puts.length, 1);
    assert.equal(calls.puts[0]["Chat ID"], "CHAT1");
    assert.ok(!("Thread ID" in calls.puts[0]));
  });
});

test("if Lark refuses an optional column, the case is still saved without it and the chat ids go the old way", async () => {
  await withLark({
    table: "customer-table-refusing",
    put: (fields, n) => n === 1 ? json({ code: 1254068, msg: "URLFieldConvFail" }) : json({ code: 0, data: { record: { record_id: "rec1", fields } } }),
  }, async (calls) => {
    const result = await save();
    assert.equal(result.statusCode, 200);
    assert.ok(!("Chat ID" in calls.puts[1]), "the retry carries only the case fields");
    assert.equal(calls.puts[1].Status, "Solved");
    assert.equal(calls.gets, 1, "the old path reads the row before writing the chat ids");
    assert.equal(calls.puts[2]["Chat ID"], "CHAT1");
  });
});

test("a link-only save of this agent's own row is one update with the link and the chat ids", async () => {
  await withLark({ table: "customer-table-link" }, async (calls) => {
    const body = JSON.parse((await save({ linkOnly: true, inquiry: undefined, status: undefined })).body);
    assert.equal(body.ok, true);
    assert.equal(calls.gets, 0);
    assert.equal(calls.puts.length, 1);
    assert.deepEqual(calls.puts[0].link, { link: LINK, text: LINK });
    assert.equal(calls.puts[0]["Thread ID"], "THREAD1");
  });
});

test("a link-only save on a row with no owner yet keeps the ownership refusal for the chat ids", async () => {
  await withLark({ owner: "", table: "customer-table-blank-owner" }, async (calls) => {
    const body = JSON.parse((await save({ linkOnly: true, inquiry: undefined, status: undefined })).body);
    assert.equal(body.ok, true);
    assert.equal(calls.puts.length, 1);
    assert.deepEqual(Object.keys(calls.puts[0]), ["link"]);
    assert.deepEqual(body.warnings, ["Case metadata not saved: case ownership could not be verified."]);
  });
});
