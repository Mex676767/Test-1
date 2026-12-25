import test from "node:test";
import assert from "node:assert/strict";
import { handler } from "./lark-stale-records.js";
import { initEnv as initLarkEnv } from "./_lib/lark.js";
import { initEnv as initLiveChatEnv } from "./_lib/livechat.js";

test("retains the incomplete row when the exact link also has inquiry records", async () => {
  initLarkEnv({
    LARK_APP_ID: "app-id",
    LARK_APP_SECRET: "app-secret",
    LARK_BASE_APP_TOKEN: "base-token",
    LARK_TABLE_CUSTOMER_APPROACHING: "customer-table",
  });
  initLiveChatEnv({ LIVECHAT_PAT: "pat" });

  const createdAt = Date.now() - 5 * 60 * 1000;
  const common = {
    Username: "serap99",
    Brand: "ACE",
    "Agent Name": "96 Mexha - VIP RTN SNRmy",
    link: { link: "https://my.livechatinc.com/chats/chat-1/thread-1", text: "chat" },
  };
  const blank = { record_id: "rec-blank", created_time: createdAt, fields: { ...common, Inquiry: [], Status: null } };
  const complete = {
    record_id: "rec-complete",
    created_time: createdAt + 5_000,
    fields: { ...common, Inquiry: ["Reload - Ang Pao"], Status: "Given" },
  };
  const secondInquiry = {
    record_id: "rec-second-inquiry",
    created_time: createdAt + 120_000,
    fields: { ...common, Inquiry: ["Feedback"], Status: "Solved" },
  };

  const originalFetch = globalThis.fetch;
  let deletedUrl = "";
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("tenant_access_token")) {
      return { json: async () => ({ code: 0, tenant_access_token: "token", expire: 3600 }) };
    }
    if (String(url).includes("api.livechatinc.com")) {
      return { json: async () => ({ thread: { active: false } }) };
    }
    if (options.method === "DELETE") {
      deletedUrl = String(url);
      return { json: async () => ({ code: 0, data: {} }) };
    }
    const conditions = JSON.parse(options.body || "{}").filter?.conditions || [];
    const isBlankSearch = conditions.some((condition) => condition.field_name === "Inquiry");
    return { json: async () => ({ code: 0, data: { items: isBlankSearch ? [blank] : [blank, complete, secondInquiry] } }) };
  };

  try {
    const response = await handler({
      body: JSON.stringify({ agentName: "96 Mexha - VIP RTN SNRmy" }),
    });
    const body = JSON.parse(response.body);
    assert.equal(body.ok, true);
    assert.deepEqual(body.records.map(r => r.recordId), ['rec-blank']);
    assert.equal(deletedUrl, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Non-VVIP and Unknown chats are not listed, and stay out of resolvedIds; a failed VIP check hides nothing", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  initLarkEnv({ LARK_APP_ID: "stale-app", LARK_APP_SECRET: "s", LARK_BASE_APP_TOKEN: "base", LARK_TABLE_CUSTOMER_APPROACHING: "ca", LARK_TABLE_PNL: "pnl" });
  initLiveChatEnv({ LIVECHAT_PAT: "pat" });
  const agent = "96 Test  Agent";
  const row = (id, username, extra = {}) => ({ record_id: id, created_time: Date.now() - 3_600_000, fields: {
    Username: username, Brand: "EZ", "Agent Name": agent, Inquiry: [], Status: null, link: { link: `https://my.livechatinc.com/chats/C/thread-${id}` }, ...extra } });
  const items = [
    row("vvip", "a1", { "VIP Status": "VVIP" }), row("nonvvip", "a2", { "VIP Status": "Non-VVIP" }), row("pnlfailed", "a3", { "VIP Status": "Unknown" }),
    row("ticked", "a4", { "VIP Status": "VVIP" }), row("said-no", "a5", { "Customer Gave ID": "No" }),
    row("old-vip", "oldvip"), row("old-non", "oldnon"), row("old-error", "olderror"),
  ];
  const writes = [];
  const json = (data) => new Response(JSON.stringify(data));
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 3600 });
    if (u.includes("livechatinc")) return json({ thread: { active: false } });
    if (["PUT", "DELETE"].includes(options.method)) writes.push(u);
    if (!u.includes("/tables/pnl/")) return json({ code: 0, data: { items } });
    if (options.body.includes("olderror")) return new Response(JSON.stringify({ code: 1254000, msg: "bad request" }), { status: 400 });
    return json({ code: 0, data: { items: options.body.includes("oldvip") ? [{ record_id: "p", fields: {} }] : [] } });
  };
  const UNKNOWN_TICKS = { get: async (key) => key === "t:thread-ticked:96 test agent" ? "1" : null };
  const response = await handler({ env: { UNKNOWN_TICKS }, body: JSON.stringify({ agentName: agent, localRecordIds: ["nonvvip", "ticked", "gone"] }) });
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true, body.error);
  assert.deepEqual(body.records.map((r) => r.recordId).sort(), ["old-error", "old-vip", "pnlfailed", "vvip"]);
  assert.deepEqual(body.resolvedIds, ["gone"], "hidden rows are not mistaken for recorded ones");
  assert.deepEqual(writes, [], "the rows stay in Lark");
});

test("Remove deletes only the agent's own empty row, whatever its age; a filled, given or other agent's row is refused", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  initLarkEnv({ LARK_APP_ID: "remove-app", LARK_APP_SECRET: "s", LARK_BASE_APP_TOKEN: "base", LARK_TABLE_CUSTOMER_APPROACHING: "ca" });
  const agent = "96 Remover";
  const row = (extra = {}) => ({ created_time: Date.now() - 3_600_000, fields: { Username: "p1", Brand: "BM", "Agent Name": agent, Inquiry: [], Status: null, ...extra } });
  const rows = { empty: row(), filled: row({ Inquiry: ["PG Maintenance"], Status: "Solved" }), half: row({ Status: "Solved" }), given: row({ "Released amount": 50 }),
    secret: row({ "Claim Secret": true }), theirs: row({ "Agent Name": "96 Somebody" }), training: row({ Username: "edwintest" }) };
  const deleted = [];
  const json = (data) => new Response(JSON.stringify(data));
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 3600 });
    const id = String(url).split("?")[0].split("/records/")[1];
    if (options.method === "DELETE") { deleted.push(id); return json({ code: 0, data: {} }); }
    if (!rows[id]) return json({ code: 1254043, msg: "RecordIdNotFound" });
    return json({ code: 0, data: { record: { record_id: id, ...rows[id] } } });
  };
  const remove = async (id) => JSON.parse((await handler({ body: JSON.stringify({ agentName: agent, deleteRecordId: id }) })).body);
  assert.equal((await remove("empty")).ok, true, "an hour old: the 90 days do not stop the agent");
  assert.deepEqual(deleted, ["empty"]);
  assert.match((await remove("filled")).error, /already been filled in/);
  assert.match((await remove("half")).error, /already been filled in/);
  assert.match((await remove("given")).error, /bonus was given/);
  assert.match((await remove("secret")).error, /bonus was given/);
  assert.match((await remove("theirs")).error, /different agent/);
  assert.equal((await remove("training")).training, true);
  assert.equal((await remove("gone")).ok, true, "already deleted is not an error");
  assert.deepEqual(deleted, ["empty"]);
});
