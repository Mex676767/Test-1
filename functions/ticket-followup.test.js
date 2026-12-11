import test from "node:test";
import assert from "node:assert/strict";
import { handler } from "./ticket-followup.js";
import { agentWroteIn } from "./livechat-agent-wrote.js";
import { initEnv } from "./_lib/livechat.js";

const LINK = "https://my.livechatinc.com/chats/CHAT1/OLDTHREAD";
function world(t, { chats = {}, archives = {}, resume = { thread_id: "NEWTHREAD" }, resumeError } = {}) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    const auth = options.headers.Authorization;
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url.endsWith("/v2/info")) return auth === "Bearer tok" ? ok({ account_id: "agent-uuid" }) : { ok: false, status: 401, json: async () => ({}) };
    const name = url.split("/").pop();
    const body = JSON.parse(options.body);
    calls.push({ name, auth, body });
    if (name === "get_chat") return chats[auth]?.[body.chat_id] ? ok({ thread: chats[auth][body.chat_id] }) : { ok: false, status: 404, json: async () => ({ error: { type: "not_found", message: "Chat not found" } }) };
    if (name === "list_archives") return ok({ chats: (archives[auth] || []).filter((c) => c.thread.id === body.filters.thread_ids[0]) });
    if (name === "resume_chat") return resumeError ? { ok: false, status: 400, json: async () => ({ error: resumeError }) } : ok(resume);
    throw new Error("unexpected " + url);
  };
  initEnv({ LIVECHAT_PAT: "pat1", LIVECHAT_PAT_2: "pat2" });
  return calls;
}
const call = async (body) => JSON.parse((await handler({ httpMethod: "POST", env: {}, body: JSON.stringify({ accountKey: "lc1", agentToken: "tok", link: LINK, ...body }) })).body);
const closed = { id: "OLDTHREAD", active: false };

test("a closed chat is reopened with the agent's own login, and the link is the new conversation", async (t) => {
  const calls = world(t, { chats: { "Basic pat1": { CHAT1: closed } } });
  const out = await call();
  assert.equal(out.ok, true);
  assert.equal(out.resumed, true);
  assert.equal(out.url, "https://my.livechatinc.com/chats/CHAT1/NEWTHREAD");
  assert.ok(Math.abs(Date.now() - out.openedAt) < 60_000);
  assert.deepEqual(calls.find((c) => c.name === "resume_chat"), { name: "resume_chat", auth: "Bearer tok", body: { chat: { id: "CHAT1" } } });
});

test("an ongoing chat is only located: nothing is sent, and the link is its current conversation, not the old one", async (t) => {
  const calls = world(t, { chats: { "Basic pat1": { CHAT1: { id: "LATEST", active: true } } } });
  const out = await call();
  assert.deepEqual([out.ok, out.resumed, out.threadId], [true, false, "LATEST"]);
  assert.ok(calls.every((c) => c.name === "get_chat"));
});

test("an archive link is found by its conversation", async (t) => {
  world(t, { chats: { "Basic pat1": { CHAT1: closed } }, archives: { "Basic pat1": [{ id: "CHAT1", thread: { id: "OLDTHREAD" } }] } });
  assert.equal((await call({ link: "https://my.livechatinc.com/archives/OLDTHREAD" })).threadId, "NEWTHREAD");
});

test("the other workspace's chat, an unknown chat, a bad link and an expired login never reopen anything", async (t) => {
  const calls = world(t, { chats: { "Basic pat2": { CHAT1: closed } } });
  assert.match((await call()).error, /other LiveChat workspace/);
  assert.equal((await call({ link: "https://my.livechatinc.com/chats/NONE1/OLDTHREAD" })).notFound, true);
  for (const link of ["", "https://evil.test/chats/CHAT1/OLDTHREAD", "https://my.livechatinc.com/reports", "javascript:alert(1)"]) assert.match((await call({ link })).error, /not a LiveChat chat link/);
  assert.equal((await call({ agentToken: "old" })).loginExpired, true);
  assert.equal((await call({ agentToken: "" })).ok, false);
  assert.ok(!calls.some((c) => c.name === "resume_chat"));
});

test("a refusal says so; a chat that became active meanwhile is used as it is", async (t) => {
  world(t, { chats: { "Basic pat1": { CHAT1: closed } }, resumeError: { type: "missing_access", message: "Requester not allowed" } });
  assert.match((await call()).error, /not allowed to open this chat/);
  world(t, { chats: { "Basic pat1": { CHAT1: closed } }, resumeError: { type: "validation", message: "Chat is already active" } });
  assert.deepEqual([(await call()).ok, (await call()).resumed], [true, false]);
});

test("only a message sent after the follow-up was opened counts as proof", () => {
  const chat = (at) => ({ users: [], thread: { events: [{ type: "message", author_id: "a@x.com", created_at: at }] } });
  const since = Date.parse("2026-12-11T10:00:00Z");
  assert.equal(agentWroteIn(chat("2026-12-11T09:59:00.000000Z"), ["a@x.com"], since).wrote, false);
  assert.equal(agentWroteIn(chat("2026-12-11T10:00:30.000000Z"), ["a@x.com"], since).wrote, true);
  assert.equal(agentWroteIn(chat(undefined), ["a@x.com"], since).wrote, false);
  assert.equal(agentWroteIn(chat(undefined), ["a@x.com"]).wrote, true, "no start time: as before");
});
