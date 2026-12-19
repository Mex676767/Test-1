import test from "node:test";
import assert from "node:assert/strict";
import { handler, RETENTION_SECONDS } from "./blast-audit.js";

test("blast history verifies identity, isolates workspaces, paginates and stores only audit metadata", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ account_id: "verified-agent", client_id: "client" });
  const writes = [], lists = [];
  const env = { SCAN_KEY: "admin-secret", LIVECHAT_CLIENT_ID: "client", UNKNOWN_TICKS: {
    put: async (...args) => writes.push(args),
    list: async args => { lists.push(args); return { keys: [{ metadata: writes[0][2].metadata }], list_complete: false, cursor: "next" }; },
  } };
  const base = { accountKey: "lc1", agentToken: "secret-token", chatId: "CHAT", operation: "append", eventId: "event", runId: "run", action: "deactivate_chat", outcome: "attempt", requestedThreadId: "THREAD", agent: "spoof", text: "private message" };
  const call = (body, headers = {}) => handler({ httpMethod: "POST", env, headers, body: JSON.stringify(body) });
  assert.equal((await call(base)).statusCode, 200);
  assert.equal(writes[0][2].metadata.agent, "verified-agent");
  assert.equal(writes[0][2].expirationTtl, RETENTION_SECONDS);
  assert.doesNotMatch(JSON.stringify(writes), /secret-token|spoof|private message/);
  assert.match(writes[0][0], /^blast-audit:lc1:CHAT:/);
  assert.equal((await call({ ...base, operation: "search" })).statusCode, 403, "valid agent token cannot read history");
  assert.equal((await call({ ...base, operation: "search" }, { "x-scan-key": "wrong" })).statusCode, 403);
  assert.equal(lists.length, 0, "denied reads never query storage");
  const page = JSON.parse((await call({ ...base, agentToken: undefined, operation: "search", cursor: "older" }, { "x-scan-key": "admin-secret" })).body);
  assert.equal(page.cursor, "next");
  assert.deepEqual(lists[0], { prefix: "blast-audit:lc1:CHAT:", limit: 100, cursor: "older" });
  assert.equal((await call({ ...base, action: "invented" })).statusCode, 400);
  globalThis.fetch = async () => Response.json({ error: "invalid" }, { status: 401 });
  assert.equal((await call({ ...base, agentToken: "never-checked-token" })).statusCode, 401, "a login that was not checked before is checked, and refused");
  assert.equal(writes.length, 1);
});

test("audit endpoint reports invalid requests and unavailable storage", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ account_id: "agent" });
  assert.equal((await handler({ httpMethod: "GET" })).statusCode, 405);
  assert.equal((await handler({ httpMethod: "POST", body: "{" })).statusCode, 400);
  const r = await handler({ httpMethod: "POST", env: { SCAN_KEY: "admin" }, headers: { "x-scan-key": "admin" }, body: JSON.stringify({ accountKey: "lc2", chatId: "CHAT", operation: "search" }) });
  assert.equal(r.statusCode, 503);
});

test("a login checked a moment ago is not checked again for each audit line, a refused one is never remembered", async t => {
  const { forgetKnownAgents } = await import("./blast-audit.js");
  forgetKnownAgents();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; forgetKnownAgents(); });
  let checks = 0;
  let valid = true;
  globalThis.fetch = async () => { checks += 1; return valid ? Response.json({ account_id: "agent-a" }) : Response.json({ error: "invalid" }, { status: 401 }); };
  const writes = [];
  const env = { UNKNOWN_TICKS: { put: async (...args) => writes.push(args) } };
  const line = (agentToken, eventId) => handler({ httpMethod: "POST", env, headers: {}, body: JSON.stringify({ accountKey: "lc1", agentToken, chatId: "CHAT", operation: "append", eventId, runId: "run", action: "send_event", outcome: "attempt" }) });
  for (let i = 0; i < 8; i += 1) assert.equal((await line("token-a", `e${i}`)).statusCode, 200);
  assert.equal(checks, 1, "eight lines of one blast, one LiveChat check");
  assert.equal(writes.every((write) => write[2].metadata.agent === "agent-a"), true);
  assert.equal((await line("token-a", "other-account")).statusCode, 200);
  valid = false;
  assert.equal((await line("token-b", "e9")).statusCode, 401);
  assert.equal((await line("token-b", "e10")).statusCode, 401);
  assert.equal(checks, 3, "a refused login is asked about every time");
  assert.equal(writes.length, 9);
});
