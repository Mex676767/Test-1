import assert from "node:assert/strict";
import test from "node:test";
import { handler } from "./livechat-transcripts.js";
import { initEnv as initLiveChatEnv } from "./_lib/livechat.js";

const ENV = { SCAN_KEY: "scan-secret" };
const users = [{ id: "cust-1", name: "Abang Zimito", type: "customer" }, { id: "alice@x.com", name: "96 Alice", type: "agent" }];
const msg = (author, text, at) => ({ type: "message", author_id: author, text, created_at: at, visibility: "all" });
const archived = (id, events) => ({ id: "CHAT-" + id, users, thread: { id, created_at: "2026-12-18T16:30:00.000000Z", events } });

// A fake LiveChat: no network.
function world({ pages = () => ({ chats: [] }), chats = {} } = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const name = String(url).split("/").pop();
    const body = JSON.parse(options.body || "{}");
    calls.push({ name, body, auth: options.headers?.Authorization });
    if (name === "list_archives") return { ok: true, status: 200, json: async () => pages(body) };
    if (name === "get_chat") return chats[body.thread_id] ? { ok: true, status: 200, json: async () => chats[body.thread_id] } : { ok: false, status: 404, json: async () => ({ error: { message: "Chat not found" } }) };
    throw new Error("unexpected " + url);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}
const call = async (body, { env = ENV, key = "scan-secret", method = "POST" } = {}) => {
  initLiveChatEnv({ LIVECHAT_PAT: "pat-1", LIVECHAT_PAT_2: "pat-2" });
  const result = await handler({ httpMethod: method, body: JSON.stringify(body), env, headers: key === null ? {} : { "x-scan-key": key } });
  return { status: result.statusCode, body: JSON.parse(result.body), cache: result.headers["Cache-Control"] };
};

test("transcripts keep the admin key: hidden without SCAN_KEY, refused with a wrong or missing key, and LiveChat is not asked", async (t) => {
  const w = world();
  t.after(w.restore);
  const range = { accountKey: "lc1", from: "2026-12-19", to: "2026-12-20" };
  assert.equal((await call(range, { env: {} })).status, 404);
  assert.equal((await call(range, { key: "nope" })).status, 401);
  assert.equal((await call(range, { key: null })).status, 401);
  assert.equal((await call({ ...range, step: "chat", chatId: "CHAT1", threadId: "THREAD1" }, { key: null })).status, 401);
  assert.equal((await call(range, { method: "GET" })).status, 405);
  assert.equal(w.calls.length, 0);
});

test("one call reads one archive page of the chosen license for the Kuala Lumpur days asked, and answers rows", async (t) => {
  const bare = { id: "CHAT-T3", users, thread: { id: "T3", created_at: "2026-12-19T01:00:00.000000Z" } };
  const w = world({ pages: (body) => (body.page_id ? { chats: [] } : { chats: [archived("T1", [msg("cust-1", "hi", "2026-12-18T16:30:05Z"), msg("alice@x.com", "hello", "2026-12-18T16:30:09Z")]), bare, { id: "X" }], next_page_id: "P2", found_chats: 240 }) });
  t.after(w.restore);
  const first = await call({ accountKey: "lc2", from: "2026-12-19", to: "2026-12-21" });
  assert.deepEqual([first.status, first.body.ok, first.cache], [200, true, "no-store"]);
  assert.deepEqual(w.calls[0], { name: "list_archives", auth: "Basic pat-2", body: { filters: { from: "2026-12-18T16:00:00.000000+00:00", to: "2026-12-20T15:59:59.999000+00:00" }, limit: 100, sort_order: "asc" } });
  assert.deepEqual(first.body.head, ["license", "chat_id", "thread_id", "chat_started_kl", "time_kl", "author_type", "author_name", "author_id", "event_type", "visibility", "text"]);
  assert.deepEqual(first.body.rows, [
    ["lc2", "CHAT-T1", "T1", "2026-12-19 00:30:00", "2026-12-19 00:30:05", "customer", "Abang Zimito", "cust-1", "message", "all", "hi"],
    ["lc2", "CHAT-T1", "T1", "2026-12-19 00:30:00", "2026-12-19 00:30:09", "agent", "96 Alice", "alice@x.com", "message", "all", "hello"],
  ]);
  assert.deepEqual([first.body.chats, first.body.pending, first.body.nextPageId, first.body.found], [2, [{ chatId: "CHAT-T3", threadId: "T3" }], "P2", 240]);
  const second = await call({ accountKey: "lc2", from: "2026-12-19", to: "2026-12-21", pageId: "P2" });
  assert.deepEqual(w.calls[1].body, { page_id: "P2" });
  assert.deepEqual([second.body.rows, second.body.nextPageId], [[], ""]);
});

test("a conversation listed without messages is read on its own with step chat", async (t) => {
  const w = world({ chats: { THREAD3: { id: "CHAT-T3", users, thread: { id: "THREAD3", created_at: "2026-12-19T01:00:00.000000Z", events: [msg("alice@x.com", "from get_chat", "2026-12-19T01:00:01Z")] } } } });
  t.after(w.restore);
  const res = await call({ accountKey: "lc1", step: "chat", chatId: "CHAT-T3", threadId: "THREAD3" });
  assert.deepEqual(w.calls[0], { name: "get_chat", auth: "Basic pat-1", body: { chat_id: "CHAT-T3", thread_id: "THREAD3" } });
  assert.deepEqual(res.body.rows, [["lc1", "CHAT-T3", "THREAD3", "2026-12-19 09:00:00", "2026-12-19 09:00:01", "agent", "96 Alice", "alice@x.com", "message", "all", "from get_chat"]]);
  const gone = await call({ accountKey: "lc1", step: "chat", chatId: "CHAT-T4", threadId: "T404" });
  assert.deepEqual([gone.status, gone.body.ok, gone.body.error], [200, false, "Chat not found"]);
  assert.equal((await call({ accountKey: "lc1", step: "chat", chatId: "bad id!", threadId: "THREAD3" })).status, 400);
});

test("bad input is refused before LiveChat is asked: unknown license, missing or backwards dates, more than 92 days", async (t) => {
  const w = world();
  t.after(w.restore);
  assert.equal((await call({ accountKey: "lc3", from: "2026-12-19", to: "2026-12-20" })).status, 400);
  assert.equal((await call({ accountKey: "lc1", from: "2026-12-19" })).status, 400);
  assert.equal((await call({ accountKey: "lc1", from: "2026-12-20", to: "2026-12-20" })).status, 400);
  assert.equal((await call({ accountKey: "lc1", from: "19/12/2026", to: "2026-12-20" })).status, 400);
  assert.match((await call({ accountKey: "lc1", from: "2026-09-01", to: "2026-12-20" })).body.error, /at most 92 days/);
  assert.equal(w.calls.length, 0);
});
