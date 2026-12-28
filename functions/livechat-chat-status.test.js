import test from "node:test";
import assert from "node:assert/strict";
import { handler, getArchiveForThread, detectTelegram } from "./livechat-chat-status.js";
import { initEnv } from "./_lib/livechat.js";

test("old archive lookup uses the exact thread_ids filter", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://api.livechatinc.com/v3.6/agent/action/list_archives");
    assert.deepEqual(JSON.parse(options.body), { filters: { thread_ids: ["TM25Q40O8Q"] } });
    return { json: async () => ({ chats: [{ id: "CHAT123", thread: { id: "TM25Q40O8Q", active: false } }] }) };
  };

  const result = await getArchiveForThread("token", "TM25Q40O8Q");
  assert.equal(result.match.id, "CHAT123");
});

test("handler resolves an archive after the recent chat lookup misses", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  initEnv({ LIVECHAT_PAT: "first-token" });

  globalThis.fetch = async (url) => {
    if (url.endsWith("/list_chats")) {
      return { json: async () => ({ chats_summary: [], found_chats: 5000 }) };
    }
    if (url.endsWith("/list_archives")) {
      return {
        json: async () => ({
          chats: [{
            id: "CHAT123",
            users: [{ type: "customer", session_fields: [{ "Telegram ID": "42" }] }],
            thread: { id: "TM25Q40O8Q", active: false },
          }],
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const response = await handler({ body: JSON.stringify({ chatId: "TM25Q40O8Q" }) });
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.chatId, "CHAT123");
  assert.equal(body.threadId, "TM25Q40O8Q");
  assert.equal(body.accountKey, "lc1");
  assert.equal(body.lookup, "archive");
  assert.equal(body.isActive, false);
  assert.equal(body.isTelegram, true);
});

test("a Telegram chat is known by a session field's name or value, or by the chat's own properties", () => {
  const customer = (session_fields) => [{ type: "agent", session_fields: [{ telegram: "x" }] }, { type: "customer", session_fields }];
  assert.equal(detectTelegram(customer([{ "Telegram ID": "42" }])), true);
  assert.equal(detectTelegram(customer([{ source: "Telegram" }])), true);
  assert.equal(detectTelegram(customer([{ "Telegram ID": "" }, { page: "https://example.com" }])), false);
  assert.equal(detectTelegram(customer([]), { source: { client_id: "abc" } }, { routing: { idle: false } }), false);
  assert.equal(detectTelegram(customer([]), undefined, { integration: { name: "telegram-business" } }), true);
  assert.equal(detectTelegram(undefined), false);
  assert.equal(detectTelegram([{ type: "customer", session_fields: "odd" }]), false);
});

function twoAccountFetch(calls) {
  return async (url, options) => {
    const token = String(options.headers.Authorization || "").replace("Basic ", "");
    calls.push({ url: String(url).split("/").pop(), token });
    if (String(url).endsWith("/list_chats")) {
      return { json: async () => token === "second-token"
        ? { chats_summary: [{ id: "CHAT9", users: [], last_thread_summary: { id: "THREAD9", active: true } }] }
        : { chats_summary: [] } };
    }
    if (String(url).endsWith("/get_chat")) {
      return { json: async () => token === "second-token"
        ? { id: "CHAT9", thread: { id: "THREAD9", active: true }, users: [] }
        : { error: { message: "Chat not found" } } };
    }
    return { json: async () => ({ chats: [] }) };
  };
}

test("a caller that names its license is served by that license first (one API call, not one per license)", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  initEnv({ LIVECHAT_PAT: "first-token", LIVECHAT_PAT_2: "second-token" });
  const calls = [];
  globalThis.fetch = twoAccountFetch(calls);

  const body = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9", accountKey: "lc2" }) })).body);
  assert.equal(body.accountKey, "lc2");
  assert.equal(body.isActive, true);
  assert.equal(calls.length, 1, "no wasted call to the other license");
  assert.equal(calls[0].token, "second-token");

  const unlabeled = [];
  globalThis.fetch = twoAccountFetch(unlabeled);
  const fallback = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9" }) })).body);
  assert.equal(fallback.accountKey, "lc2", "without a label every license is still tried");
  assert.equal(unlabeled.length, 2);
});

test("a wrong license label cannot hide a chat: the other licenses are still tried", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  initEnv({ LIVECHAT_PAT: "first-token", LIVECHAT_PAT_2: "second-token" });
  globalThis.fetch = twoAccountFetch([]);
  const body = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9", accountKey: "lc1" }) })).body);
  assert.equal(body.accountKey, "lc2");
  assert.equal(body.isActive, true);
});

test("the raw LiveChat payload is returned only when requested or when the status could not be read", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  initEnv({ LIVECHAT_PAT: "first-token", LIVECHAT_PAT_2: "second-token" });
  globalThis.fetch = twoAccountFetch([]);
  const plain = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9" }) })).body);
  assert.equal(plain.raw, undefined, "normal poll carries no raw payload");
  const debug = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9", debug: true }) })).body);
  assert.ok(debug.raw, "debug poll carries it");
  const viaFastPath = JSON.parse((await handler({ body: JSON.stringify({ chatId: "THREAD9", realChatId: "CHAT9", accountKey: "lc2" }) })).body);
  assert.equal(viaFastPath.raw, undefined);
  const notFound = JSON.parse((await handler({ body: JSON.stringify({ chatId: "NOSUCH" }) })).body);
  assert.equal(notFound.notFound, true);
  assert.ok(notFound.raw, "not-found replies keep their diagnostic payload");
});

function limitedWorld(t, limitedPat) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  initEnv({ LIVECHAT_PAT: "pat-one", LIVECHAT_PAT_2: "pat-two" });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const pat = options.headers.Authorization.replace("Basic ", "");
    const action = String(url).split("/").pop();
    calls.push(`${pat}:${action}`);
    if (pat === limitedPat) return { status: 429, json: async () => ({ error: { type: "too_many_requests", message: "Too many requests" } }) };
    if (action === "get_chat" && pat === "pat-two") return { status: 200, json: async () => ({ id: "C1", users: [], thread: { id: "T1", active: true } }) };
    return { status: 200, json: async () => ({ chats_summary: [], chats: [] }) };
  };
  return { calls, ask: async (body) => JSON.parse((await handler({ body: JSON.stringify(body) })).body) };
}

test("the chat's own account at its request limit: one request, no other tries, and the chat is neither closed nor missing", async (t) => {
  const w = limitedWorld(t, "pat-one");
  const body = await w.ask({ chatId: "T1", realChatId: "C1", accountKey: "lc1" });
  assert.deepEqual(w.calls, ["pat-one:get_chat"]);
  assert.deepEqual([body.ok, body.limited, body.isActive, body.notFound, body.chatId], [true, true, null, undefined, undefined]);
  assert.match(body.error, /limiting requests/);
  w.calls.length = 0;
  assert.equal((await w.ask({ chatId: "T1", accountKey: "lc1" })).limited, true);
  assert.deepEqual(w.calls, ["pat-one:list_chats"], "the same when the chat id is not known yet");
});

test("account not known: the limited one is asked once, the chat is still found in the other", async (t) => {
  const w = limitedWorld(t, "pat-one");
  const found = await w.ask({ chatId: "T1", realChatId: "C1" });
  assert.deepEqual([found.isActive, found.accountKey, w.calls], [true, "lc2", ["pat-one:get_chat", "pat-two:get_chat"]]);
  w.calls.length = 0;
  const unknown = await w.ask({ chatId: "T9" });
  assert.deepEqual([unknown.limited, unknown.notFound], [true, undefined], "not called missing while one account could not be asked");
  assert.deepEqual(w.calls, ["pat-one:list_chats", "pat-two:list_chats", "pat-two:list_archives"]);
});

test("a newer chat with the same customer: the one asked for has ended; isActive stays the newest one's, which Blast needs", async (t) => {
  const w = limitedWorld(t, "");
  const older = await w.ask({ chatId: "T0", realChatId: "C1", accountKey: "lc2" });
  assert.deepEqual([older.threadEnded, older.isActive, older.threadId], [true, true, "T0"]);
  assert.deepEqual(w.calls, ["pat-two:get_chat"], "no extra request");
  const newest = await w.ask({ chatId: "T1", realChatId: "C1", accountKey: "lc2" });
  assert.deepEqual([newest.threadEnded, newest.isActive], [undefined, true]);
  assert.equal((await w.ask({ chatId: "C1", realChatId: "C1", accountKey: "lc2" })).threadEnded, undefined, "asked for the chat itself, not one thread");
});
