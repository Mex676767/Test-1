import test from "node:test";
import assert from "node:assert/strict";
import { handler } from "./lark-record.js";
import { initEnv } from "./_lib/lark.js";

test("VS96 claim requires and saves both feedback answers", async () => {
  initEnv({
    LARK_APP_ID: "app-id",
    LARK_APP_SECRET: "app-secret",
    LARK_BASE_APP_TOKEN: "base-token",
    LARK_TABLE_CUSTOMER_APPROACHING: "customer-table",
  });

  const originalFetch = globalThis.fetch;
  let updatedFields;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("tenant_access_token")) {
      return { json: async () => ({ code: 0, tenant_access_token: "token", expire: 3600 }) };
    }
    if (options.method === "PUT") {
      updatedFields = JSON.parse(options.body).fields;
      return { json: async () => ({ code: 0, data: { record: { record_id: "rec-1", fields: updatedFields } } }) };
    }
    return {
      json: async () => ({
        code: 0,
        data: { record: { record_id: "rec-1", fields: { "Agent Name": "Alice", Inquiry: [], Status: null } } },
      }),
    };
  };

  const baseBody = {
    recordId: "rec-1",
    agentName: "Alice",
    brand: "VS",
    inquiry: ["VS96 Feedback bonus"],
    status: "Given",
  };

  try {
    const rejected = await handler({ body: JSON.stringify({ ...baseBody, vs96FeedbackQuery1: "Answer one" }) });
    assert.equal(rejected.statusCode, 400);
    assert.match(JSON.parse(rejected.body).error, /both VS96 feedback answers/i);

    const accepted = await handler({
      body: JSON.stringify({ ...baseBody, vs96FeedbackQuery1: " Answer one ", vs96FeedbackQuery2: " Answer two " }),
    });
    assert.equal(accepted.statusCode, 200);
    assert.equal(updatedFields["Query 1 Feedback (VS96 Feedback)"], "Answer one");
    assert.equal(updatedFields["Query 2 Feedback (VS96 Feedback)"], "Answer two");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

let feedbackSerial = 0;
async function feedbackCall(columns, extra, { failFeedbackWrite = false } = {}) {
  // A new base per call: the field catalog is cached per base and table.
  initEnv({ LARK_APP_ID: "fb-app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: `fb-base-${++feedbackSerial}`, LARK_TABLE_CUSTOMER_APPROACHING: "customer-table" });
  const original = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("tenant_access_token")) return { json: async () => ({ code: 0, tenant_access_token: "token", expire: 3600 }) };
    if (String(url).includes("/fields")) return { json: async () => ({ code: 0, data: { items: columns.map((field_name) => ({ field_name })), has_more: false } }) };
    if (options.method === "PUT") {
      const fields = JSON.parse(options.body).fields;
      if (failFeedbackWrite && "Feedback" in fields) return { json: async () => ({ code: 1254068, msg: "FieldConvFail" }) };
      writes.push(fields);
      return { json: async () => ({ code: 0, data: { record: { record_id: "rec-1", fields } } }) };
    }
    return { json: async () => ({ code: 0, data: { record: { record_id: "rec-1", fields: { "Agent Name": "Alice", Inquiry: [], Status: null } } } }) };
  };
  try {
    const result = await handler({ body: JSON.stringify({ recordId: "rec-1", agentName: "Alice", brand: "VS", inquiry: ["Feedback"], status: "Solved", ...extra }) });
    return { statusCode: result.statusCode, body: JSON.parse(result.body), writes };
  } finally { globalThis.fetch = original; }
}
const FEEDBACK_COLUMNS = ["Feedback", "Still Deposited?"];

test("optional feedback is saved on the case row in the same update", async () => {
  const r = await feedbackCall(FEEDBACK_COLUMNS, { caseFeedback: "turnover", stillDeposited: "Y" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].Feedback, "Turnover");
  assert.equal(r.writes[0]["Still Deposited?"], "Y");
  assert.equal(r.writes[0].Status, "Solved");
});

test("a case without feedback does not touch the feedback columns, unless the agent cleared an answer", async () => {
  const untouched = await feedbackCall(FEEDBACK_COLUMNS, {});
  assert.equal("Feedback" in untouched.writes[0], false);
  assert.equal("Still Deposited?" in untouched.writes[0], false);
  const cleared = await feedbackCall(FEEDBACK_COLUMNS, { caseFeedback: "", stillDeposited: "N", feedbackTouched: true });
  assert.equal(cleared.writes[0].Feedback, null);
  assert.equal(cleared.writes[0]["Still Deposited?"], "N");
  const invalid = await feedbackCall(FEEDBACK_COLUMNS, { caseFeedback: "something else" });
  assert.equal("Feedback" in invalid.writes[0], false);
});

test("what the agent typed is saved with Other only, trimmed and capped; a missing note column loses only the note", async () => {
  const columns = [...FEEDBACK_COLUMNS, "Feedback Note"];
  const typed = await feedbackCall(columns, { caseFeedback: "Other", feedbackNote: "  Wants faster withdrawal  ", feedbackTouched: true });
  assert.equal(typed.writes[0].Feedback, "Other");
  assert.equal(typed.writes[0]["Feedback Note"], "Wants faster withdrawal");
  const long = await feedbackCall(columns, { caseFeedback: "Other", feedbackNote: "x".repeat(900) });
  assert.equal(long.writes[0]["Feedback Note"].length, 500);
  const switched = await feedbackCall(columns, { caseFeedback: "Bonus", feedbackNote: "left over", feedbackTouched: true });
  assert.equal(switched.writes[0]["Feedback Note"], null);
  const untouched = await feedbackCall(columns, { caseFeedback: "Bonus", feedbackNote: "left over" });
  assert.equal("Feedback Note" in untouched.writes[0], false);

  const noColumn = await feedbackCall(FEEDBACK_COLUMNS, { caseFeedback: "Other", feedbackNote: "Slow game" });
  assert.equal(noColumn.statusCode, 200);
  assert.equal(noColumn.writes[0].Feedback, "Other");
  assert.equal("Feedback Note" in noColumn.writes[0], false);
  assert.ok(noColumn.body.warnings.some((warning) => /Missing Lark field: Feedback Note/.test(warning)));
});

test("missing or mistyped feedback columns never stop the case from being recorded", async () => {
  const missing = await feedbackCall([], { caseFeedback: "Bonus", stillDeposited: "N" });
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.writes.length, 1);
  assert.equal("Feedback" in missing.writes[0], false);
  assert.equal(missing.writes[0].Status, "Solved");
  assert.ok(missing.body.warnings.some((warning) => /Missing Lark field: Feedback/.test(warning)));

  const mistyped = await feedbackCall(FEEDBACK_COLUMNS, { caseFeedback: "Bonus" }, { failFeedbackWrite: true });
  assert.equal(mistyped.statusCode, 200);
  assert.equal(mistyped.writes.length, 1);
  assert.equal("Feedback" in mistyped.writes[0], false);
  assert.ok(mistyped.body.warnings.some((warning) => /Feedback not saved/.test(warning)));
});

async function recordCall(body, ownerOnRow) {
  initEnv({ LARK_APP_ID: "own-app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base-token", LARK_TABLE_CUSTOMER_APPROACHING: "customer-table" });
  const original = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("tenant_access_token")) return { json: async () => ({ code: 0, tenant_access_token: "token", expire: 3600 }) };
    if (options.method === "PUT") { writes.push(JSON.parse(options.body).fields); return { json: async () => ({ code: 0, data: { record: { record_id: "rec-1", fields: {} } } }) }; }
    return { json: async () => ({ code: 0, data: { record: { record_id: "rec-1", fields: { "Agent Name": ownerOnRow, Inquiry: [], Status: null } } } }) };
  };
  try {
    const result = await handler({ body: JSON.stringify(body) });
    return { statusCode: result.statusCode, body: JSON.parse(result.body), writes };
  } finally { globalThis.fetch = original; }
}

test("link-only update of ANOTHER agent's row is refused and nothing is written", async () => {
  const r = await recordCall({ recordId: "rec-1", linkOnly: true, chatLink: "https://my.livechatinc.com/chats/A/B", agentName: "Bob" }, "Alice");
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.notOwner, true);
  assert.equal(r.writes.length, 0);
});

test("link-only update of your own row writes just the link", async () => {
  const r = await recordCall({ recordId: "rec-1", linkOnly: true, chatLink: "https://my.livechatinc.com/chats/A/B", agentName: "Alice" }, "Alice");
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.writes, [{ link: { link: "https://my.livechatinc.com/chats/A/B", text: "https://my.livechatinc.com/chats/A/B" } }]);
});

test("link-only without an agent name is rejected before any lookup or write", async () => {
  const r = await recordCall({ recordId: "rec-1", linkOnly: true, chatLink: "https://my.livechatinc.com/chats/A/B" }, "Alice");
  assert.equal(r.statusCode, 400);
  assert.equal(r.writes.length, 0);
});

test("unclaim of ANOTHER agent's row is refused and nothing is written", async () => {
  const r = await recordCall({ recordId: "rec-1", unclaim: true, agentName: "Bob" }, "Alice");
  assert.equal(r.statusCode, 409);
  assert.equal(r.writes.length, 0);
});
