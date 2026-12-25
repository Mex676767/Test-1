// A lookup's case row costs as few Lark calls as it can: the pre-create check uses the player's rows the lookup already
// reads, and a row created in this request gets its chat details and VIP snapshot in ONE update with no read first.
import test from "node:test";
import assert from "node:assert/strict";
import { handler, blankCaseIn } from "./lark-search.js";
import { initEnv } from "./_lib/lark.js";

const ENV = {
  LARK_APP_ID: "fewer-calls-app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base-token",
  LARK_TABLE_CUSTOMER_APPROACHING: "customer-table", LARK_TABLE_PNL: "pnl-table", LARK_TABLE_VIP_BOOSTER: "vip-table",
};
const LINK = "https://my.livechatinc.com/chats/CHAT1/THREAD1";
const CA_FIELDS = ["Username", "Brand", "Agent Name", "Inquiry", "Status", "link", "Chat ID", "Thread ID", "LiveChat Account",
  "Player Tier at Lookup", "VIP Status", "Customer Gave ID", "Ticket ID"];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const rows = (items) => json({ code: 0, data: { items, has_more: false } });
const blankRow = (id, createdAt = 1) => ({ record_id: id, created_time: createdAt,
  fields: { Username: "player1", Brand: "PP", "Agent Name": "Agent A", link: { link: LINK, text: LINK } } });
const lookup = (extra = {}) => handler({ body: JSON.stringify({ username: "Player1", brand: "PP", picName: "Agent A", link: LINK, ...extra }), env: {} });

async function withLark({ playerRows = [], playerRead, blankSearch, vip = true, getFields = { "Agent Name": "Agent A" } } = {}, run) {
  initEnv({ ...ENV });
  const calls = { gets: [], puts: [], creates: [], blankSearches: 0, playerReads: 0, playerReadFields: null };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const text = String(url);
    const method = options.method || "GET";
    if (text.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 3600 });
    const body = options.body ? JSON.parse(options.body) : {};
    if (text.includes("customer-table/fields")) return json({ code: 0, data: { items: CA_FIELDS.map((field_name) => ({ field_name })) } });
    if (text.includes("/fields")) return json({ code: 0, data: { items: [] } });
    if (text.includes("customer-table/records/") && !text.includes("/records/search")) {
      const id = text.split("/").pop().split("?")[0];
      if (method === "GET") { calls.gets.push(id); return json({ code: 0, data: { record: { record_id: id, fields: getFields } } }); }
      if (method === "PUT") { calls.puts.push({ id, fields: body.fields, url: text }); return json({ code: 0, data: { record: { record_id: id, fields: body.fields } } }); }
    }
    if (text.includes("customer-table") && text.endsWith("/records") && method === "POST") {
      calls.creates.push(body.fields);
      return json({ code: 0, data: { record: { record_id: "rec-created", fields: body.fields } } });
    }
    if (text.includes("customer-table") && text.includes("/records/search")) {
      if ((body.filter?.conditions || []).some((c) => c.field_name === "Inquiry")) {
        calls.blankSearches++;
        return blankSearch ? blankSearch(calls.blankSearches) : rows([]);
      }
      calls.playerReads++;
      calls.playerReadFields = body.field_names;
      return playerRead ? playerRead(calls.playerReads) : rows(playerRows);
    }
    if (text.includes("pnl-table")) return rows(vip ? [{ record_id: "pnl1", fields: { Username: "player1", Brand: "PP", Tier: "Gold" } }] : []);
    return rows([]);
  };
  try { await run(calls); } finally { globalThis.fetch = original; }
}

test("a new case row: no blank-row search before the create, no read of the row, and ONE update with the snapshot and chat details", async () => {
  await withLark({}, async (calls) => {
    const body = JSON.parse((await lookup()).body);
    assert.equal(body.caRecordId, "rec-created");
    assert.equal(body.caseRowError, undefined);
    assert.deepEqual(body.lookupWarnings, []);
    assert.equal(calls.creates.length, 1);
    assert.equal(calls.blankSearches, 1, "only the post-create dedupe searches for blank rows");
    assert.deepEqual(calls.gets, [], "the row just created is not read back");
    assert.equal(calls.puts.length, 1, "one update, not two");
    assert.equal(calls.puts[0].id, "rec-created");
    assert.deepEqual(calls.puts[0].fields, { "VIP Status": "VVIP", "Player Tier at Lookup": "Gold", "Chat ID": "CHAT1", "Thread ID": "THREAD1", "Customer Gave ID": "Yes" });
    assert.match(calls.puts[0].url, /client_token=/, "the snapshot keeps its idempotency key");
    assert.deepEqual([...calls.playerReadFields].sort(), ["Agent Name", "Brand", "Inquiry", "Status", "Username", "link"]);
  });
});

test("this chat's blank row in the player's rows is reused: no create, no dedicated search, and the reused row is still read before it is written", async () => {
  await withLark({ playerRows: [blankRow("rec-newer", 9), blankRow("rec-oldest", 2)] }, async (calls) => {
    const body = JSON.parse((await lookup()).body);
    assert.equal(body.caRecordId, "rec-oldest", "the oldest matching blank row");
    assert.equal(calls.creates.length, 0);
    assert.equal(calls.blankSearches, 0);
    assert.deepEqual(calls.gets, ["rec-oldest"], "a row this request did not create keeps the ownership read");
  });
});

test("rows that are another agent's, another brand's, another chat's or already recorded are not reused", async () => {
  const other = (change) => { const row = blankRow(`rec-${Object.keys(change)[0]}`); Object.assign(row.fields, change); return row; };
  const playerRows = [other({ "Agent Name": "Agent B" }), other({ Brand: "MY" }), other({ Status: "Solved" }), other({ Inquiry: ["Deposit"] }),
    other({ link: { link: "https://my.livechatinc.com/chats/CHAT1/THREAD2", text: "x" } })];
  assert.equal(blankCaseIn(playerRows, "Agent A", "player1", "PP", LINK), null);
  assert.equal(blankCaseIn([...playerRows, blankRow("rec-mine")], "Agent A", "player1", "PP", `${LINK}/`), "rec-mine", "a trailing slash on the link is ignored");
  assert.equal(blankCaseIn([blankRow("rec-mine")], "Agent A", "player1", "PP", "https://example.com/no-thread"), null, "no conversation id, no reuse");
  await withLark({ playerRows }, async (calls) => {
    const body = JSON.parse((await lookup()).body);
    assert.equal(body.caRecordId, "rec-created");
    assert.equal(calls.creates.length, 1);
  });
});

test("when the player's rows cannot be read, the dedicated blank-row search still decides (and its row is reused)", async () => {
  await withLark({
    playerRead: () => json({ code: 1255001, msg: "InternalError" }, 500),
    blankSearch: () => rows([blankRow("rec-blank")]),
  }, async (calls) => {
    const body = JSON.parse((await lookup()).body);
    assert.equal(body.caRecordId, "rec-blank");
    assert.equal(calls.creates.length, 0);
    assert.ok(calls.blankSearches >= 1);
  });
});

test("a confirmed Non-VVIP lookup that the widget will tick Unknown writes nothing to the fresh row", async () => {
  await withLark({ vip: false }, async (calls) => {
    const body = JSON.parse((await lookup({ forceVip: false })).body);
    assert.equal(body.notVip, true);
    assert.equal(body.caRecordId, "rec-created");
    assert.deepEqual(calls.puts, []);
    assert.deepEqual(calls.gets, []);
  });
});

test("a forced lookup of a Non-VVIP player snapshots Non-VVIP on the fresh row in one update", async () => {
  await withLark({ vip: false }, async (calls) => {
    await lookup({ forceVip: true });
    assert.equal(calls.puts.length, 1);
    assert.equal(calls.puts[0].fields["VIP Status"], "Non-VVIP");
    assert.deepEqual(calls.gets, []);
  });
});

test("a preview lookup reads only the three columns it needs and creates nothing", async () => {
  await withLark({}, async (calls) => {
    await lookup({ preview: true });
    assert.deepEqual([...calls.playerReadFields].sort(), ["Brand", "Inquiry", "Status"]);
    assert.equal(calls.creates.length + calls.puts.length + calls.blankSearches, 0);
  });
});

const recordedRow = (id, change = {}) => { const row = blankRow(id); Object.assign(row.fields, { Inquiry: ["Deposit"], Status: "Solved" }, change); return row; };

test("a recorded case looked up again keeps its row: no new row, also when an empty row or no chat link is around", async () => {
  for (const [playerRows, extra] of [[[recordedRow("rec-done")], {}], [[blankRow("rec-empty"), recordedRow("rec-done")], {}], [[recordedRow("rec-done")], { link: "" }]]) {
    await withLark({ playerRows }, async (calls) => {
      const body = JSON.parse((await lookup({ recordedRecordId: "rec-done", ...extra })).body);
      assert.equal(body.caRecordId, "rec-done");
      assert.equal(calls.creates.length, 0);
      assert.ok(calls.puts.every((put) => put.id === "rec-done" && !("Inquiry" in put.fields) && !("Status" in put.fields)), "what was recorded is not touched");
    });
  }
});

test("another player, brand or agent than the recorded case gets a new row, and so does a lookup that names no recorded case (Log another)", async () => {
  for (const [playerRows, extra] of [[[], { recordedRecordId: "rec-done" }], [[recordedRow("rec-done", { Brand: "MY" })], { recordedRecordId: "rec-done" }],
    [[recordedRow("rec-done", { "Agent Name": "Agent B" })], { recordedRecordId: "rec-done" }], [[recordedRow("rec-done")], {}]]) {
    await withLark({ playerRows }, async (calls) => {
      assert.equal(JSON.parse((await lookup(extra)).body).caRecordId, "rec-created");
      assert.equal(calls.creates.length, 1);
    });
  }
});

test("when the player's rows cannot be read, the recorded row itself is checked instead of making a new one", async () => {
  const failed = () => new Response(JSON.stringify({ code: 1254000, msg: "bad request" }), { status: 400 });
  await withLark({ playerRead: failed, getFields: recordedRow("x").fields }, async (calls) => {
    assert.equal(JSON.parse((await lookup({ recordedRecordId: "rec-done" })).body).caRecordId, "rec-done");
    assert.equal(calls.creates.length, 0);
  });
});
