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

// Like Cloudflare KV: metadata up to 1,024 bytes, keys in order, at most 1,000 per list.
function fakeKv() {
  const saved = new Map();
  const kv = { saved, lists: 0, gets: 0,
    async put(key, value, options) { assert.ok(JSON.stringify(options.metadata).length <= 1024, "metadata fits"); saved.set(key, { value, ...options }); },
    async get(key) { kv.gets += 1; return saved.get(key)?.value ?? null; },
    async list({ prefix, limit = 1000, cursor }) {
      kv.lists += 1;
      const keys = [...saved.keys()].filter((key) => key.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      return { keys: keys.slice(from, from + limit).map((name) => ({ name, metadata: saved.get(name).metadata })), list_complete: from + limit >= keys.length, cursor: String(from + limit) };
    } };
  return kv;
}

test("a group of lines is one save, shows the verified agent, and is found again by chat, newest first and before older entries", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ account_id: "verified-agent" });
  const kv = fakeKv();
  const env = { SCAN_KEY: "admin", UNKNOWN_TICKS: kv };
  const call = async (body, headers = {}) => { const r = await handler({ httpMethod: "POST", env, headers, body: JSON.stringify({ accountKey: "lc1", ...body }) }); return { status: r.statusCode, ...JSON.parse(r.body) }; };
  const line = (n, extra = {}) => ({ id: `l${n}`, chatId: `T${String(n).padStart(9, "A")}`, runId: "run", requestedThreadId: "THREAD", action: "send_event", outcome: "accepted", messageId: "m", ageMs: 1000 * n, agent: "spoof", text: "private message", ...extra });
  assert.equal((await call({ operation: "append_group", lines: [line(1)] })).status, 401, "a LiveChat login is needed");
  const lines = Array.from({ length: 150 }, (_, i) => line(i));
  assert.equal((await call({ operation: "append_group", agentToken: "group-token", lines: [...lines, line(7, { id: "older", ageMs: 60000 }), line(8, { action: "invented" }), null] })).saved, 151, "a bad line is left out, the rest is saved");
  assert.equal(kv.saved.size, 1, "one save for 150 chats");
  assert.doesNotMatch(JSON.stringify([...kv.saved]), /group-token|spoof|private message/);
  const [entry] = kv.saved.values();
  assert.equal(entry.expirationTtl, RETENTION_SECONDS);
  assert.ok(entry.metadata.at > 0, "the daily cleanup goes by this time");
  await call({ operation: "append", agentToken: "group-token", chatId: line(7).chatId, eventId: "e", runId: "before", action: "resume_chat", outcome: "attempt" });
  const search = (extra) => call({ operation: "search", chatId: line(7).chatId, ...extra }, { "x-scan-key": "admin" });
  assert.equal((await call({ operation: "search", chatId: line(7).chatId })).status, 403);
  const found = await search();
  assert.deepEqual(found.events.map((item) => [item.runId, item.agent, item.account, item.action]), [["run", "verified-agent", "lc1", "send_event"], ["run", "verified-agent", "lc1", "send_event"], ["before", "verified-agent", "lc1", "resume_chat"]]);
  assert.ok(found.events[0].at > found.events[1].at);
  assert.equal(found.cursor, null);
  assert.deepEqual((await search({ accountKey: "lc2" })).events, [], "the other workspace stays apart");
});

test("a search looks through thousands of groups in parts and opens only the groups with that chat; a group sent twice shows once", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ account_id: "agent" });
  const kv = fakeKv();
  const env = { SCAN_KEY: "admin", UNKNOWN_TICKS: kv };
  const call = async (body) => JSON.parse((await handler({ httpMethod: "POST", env, headers: { "x-scan-key": "admin" }, body: JSON.stringify({ accountKey: "lc2", agentToken: "tok", ...body }) })).body);
  const { chatMark } = await import("./blast-audit.js");
  for (let i = 0; i < 4500; i += 1) kv.saved.set(`blast-audit:group:lc2:${String(i).padStart(13, "0")}:x`, { value: "null", metadata: { at: 1, marks: chatMark(`OTHER${i}`) } });
  const group = { operation: "append_group", lines: [{ id: "a", chatId: "WANTED", runId: "run", action: "send_event", outcome: "accepted" }] };
  await call(group); await call(group);
  const events = []; let cursor = null, requests = 0;
  do { const part = await call({ operation: "search", chatId: "WANTED", cursor }); events.push(...part.events); cursor = part.cursor; requests += 1; } while (cursor);
  assert.equal(requests, 3);
  assert.equal(events.length, 1);
  assert.ok(kv.gets <= 5, `${kv.gets} groups opened of 4,502`);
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
