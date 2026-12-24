import assert from "node:assert/strict";
import test from "node:test";
import { handler } from "./livechat-missed-chats.js";
import { NOT_COUNTED, isAcknowledgement, judgeChat } from "./_lib/missed-chat.js";
import { initEnv as initLiveChatEnv } from "./_lib/livechat.js";

// Invented chats only. at("10:07:30") is a Kuala Lumpur time.
const at = (time, day = "2026-12-10") => new Date(Date.parse(`${day}T${time}+08:00`)).toISOString();
const users = [
  { id: "c1", name: "Customer", type: "customer" },
  { id: "a@x", name: "R.Ana", type: "agent" }, { id: "b@x", name: "R.Ben", type: "agent" }, { id: "s@x", name: "Sam CS", type: "agent" },
  { id: "bot@x", name: "DEMO1 SUPPORT", type: "agent" },
];
const c = (time, text) => ({ type: "message", author_id: "c1", visibility: "all", created_at: time, text });
const pic = (time) => ({ type: "file", author_id: "c1", visibility: "all", created_at: time, name: "x.png" });
const a = (time, text, id = "a@x", extra = {}) => ({ type: "message", author_id: id, visibility: "all", created_at: time, text, ...extra });
const note = (time, text) => a(time, text, "a@x", { visibility: "agents" });
const s = (time, text) => ({ type: "system_message", created_at: time, text });
const idle = (time) => s(time, "Chat archived due to 5 minutes of inactivity");
const hello = (time, id = "a@x", name = "Ana") => a(time, `Hi boss, ${name} here and I will be assisting you today.`, id);
// Times are given as "10:07:30"; day moves the whole chat.
const chat = (events, day = "2026-12-10") => ({ id: "CHAT1", users, thread: { id: "THREAD1", created_at: at("10:00:00", day), events: events.map((event) => ({ ...event, created_at: at(event.created_at, day) })) } });
const judge = (events, { day, ...options } = {}) => {
  const result = judgeChat(chat(events, day), options);
  return result.notCounted || result.findings.map((item) => `${item.verdict} ${item.kind} ${item.agent} ${item.minutes}`).join(" + ");
};
const ASK = c("10:00:00", "Boss, is there any angpao for my account today?");
const CLOSING = "Thank you for contacting us boss, if you have more inquiries contact us anytime ya";

test("1. customer's message is last and the chat is archived 5 displayed minutes later: missed; 4 displayed minutes: not", () => {
  const events = (end) => [ASK, hello("10:00:03"), a("10:01:00", "Yes boss, RM 8 angpao is ready"), c("10:02:59", "how do I redeem it"), idle(end)];
  assert.equal(judge(events("10:07:01")), "missed archive R.Ana 5"); // 4 min 2 s on the clock, 5 displayed
  assert.equal(judge(events("10:06:59")), "tooSoon");
});

test("2. several follow-ups with no reply: missed; a reply before the archive: not", () => {
  const events = [ASK, hello("10:00:03"), a("10:01:00", "Yes boss, RM 8 angpao is ready"), c("10:02:00", "how do I redeem it"), c("10:03:00", "Hello"), c("10:04:00", "boss?")];
  assert.equal(judge([...events, idle("10:09:10")]), "missed archive R.Ana 5");
  assert.equal(judge([...events, a("10:08:00", "Tap Rewards then Redeem boss"), idle("10:13:10")]), "answered");
  // The last follow-up came just before the end: a person decides.
  assert.equal(judge([...events, c("10:09:00", "still there"), s("10:09:20", "R.Ana archived the chat")]), "check archive R.Ana 7");
});

test("3 and 4. never replied, or only greeted (typed, auto greeting or banner): missed", () => {
  const banner = a("10:00:00", "👑Welcome to DEMO1 Priority Support! VIP Programs with amazing benefits", "a@x");
  assert.equal(judge([ASK, banner, idle("10:05:10")]), "missed archive R.Ana 5");
  assert.equal(judge([c("10:00:00", "Hi"), hello("10:00:03"), c("10:00:30", "is there any angpao for my account"), idle("10:05:40")]), "missed archive R.Ana 5");
  assert.equal(judge([ASK, hello("10:00:03"), idle("10:05:10")]), "missed archive R.Ana 5");
  assert.equal(judge([ASK, a("10:00:01", "Selamat datang", "a@x", { custom_id: "frt-THREAD1-x" }), idle("10:05:10")]), "missed archive R.Ana 5");
  assert.equal(judge([ASK, a("10:00:01", "Good day to you", "a@x", { properties: { lc2: { welcome_message: true } } }), idle("10:05:10")]), "missed archive R.Ana 5");
  assert.equal(judge([ASK, hello("10:00:03"), s("10:03:10", "Customer left the chat")]), "check archive R.Ana 3");
});

test("a note to colleagues is not a reply, and a customer who leaves closes the chat too", () => {
  assert.equal(judge([ASK, hello("10:00:03"), note("10:01:00", "asking about angpao"), s("10:05:30", "Customer left the chat")]), "missed archive R.Ana 5");
});

test("5. auto-assign after 1 minute: missed for the first agent, the second is judged on their own part", () => {
  const given = s("10:01:10", "Chat assigned to R.Ben because R.Ana hasn't replied in 1 minutes");
  assert.equal(judge([ASK, given, hello("10:01:12", "b@x", "Ben"), a("10:02:00", "Yes boss, RM 8 is ready", "b@x"), idle("10:07:10")]), "missed autoAssign R.Ana 1");
  assert.equal(judge([ASK, given, hello("10:01:12", "b@x", "Ben"), idle("10:06:20")]), "missed autoAssign R.Ana 1 + missed archive R.Ben 5");
  const twice = s("10:02:15", "Chat assigned to R.Ana because R.Ben hasn't replied in 1 minutes");
  assert.equal(judge([ASK, given, twice, a("10:02:30", "Yes boss, RM 8 is ready"), idle("10:07:40")]), "missed autoAssign R.Ana 1 + missed autoAssign R.Ben 2");
  // The archive may keep the names apart from the text.
  const vars = { ...s("10:01:10", "Chat assigned to %agent_added% because %agent_removed% hasn’t replied in %duration% minutes"), text_vars: { agent_added: "R.Ben", agent_removed: "R.Ana", duration: "1" } };
  assert.equal(judge([ASK, vars, a("10:02:00", "Yes boss, RM 8 is ready", "b@x"), idle("10:07:10")]), "missed autoAssign R.Ana 1");
});

test("6. a slow first reply is not a missed chat (paused)", () => {
  assert.equal(judge([ASK, a("10:00:55", "Yes boss, RM 8 angpao is ready"), idle("10:06:10")]), "answered");
});

test("7. holding line last: not missed, also when the customer only says ok to it; a new question after it is", () => {
  const events = [ASK, hello("10:00:03"), a("10:00:40", "Please wait a moment boss")];
  assert.equal(judge([...events, idle("10:06:00")]), "holding");
  assert.equal(judge([...events, c("10:01:00", "ok boss"), idle("10:06:10")]), "holding");
  assert.equal(judge([...events, c("10:01:00", "how long do I wait?"), idle("10:06:10")]), "missed archive R.Ana 5");
});

test("8. ok / tq / emoji after a full closing: ignored; a new question after it counts; without a full closing a person checks", () => {
  const events = (last) => [ASK, hello("10:00:03"), a("10:01:00", "Yes boss, RM 8 angpao is ready"), last];
  for (const text of ["ok", "tq boss", "👍", "terima kasih", "好的", "tak pe"]) assert.equal(judge([...events(a("10:02:00", CLOSING)), c("10:02:10", text), idle("10:07:20")]), "closed", text);
  assert.equal(judge([...events(a("10:02:00", CLOSING)), c("10:02:10", "how do I redeem it"), idle("10:07:20")]), "missed archive R.Ana 5");
  assert.equal(judge([...events(c("10:02:10", "ok")), idle("10:07:20")]), "check archive R.Ana 5");
  assert.deepEqual(["ok?", "tak faham boss", "ok but how"].map(isAcknowledgement), [false, false, false]);
});

test("9. customer writes seconds before the agent archives: not missed", () => {
  assert.equal(judge([ASK, a("10:00:20", "Yes boss, RM 8 angpao is ready"), c("10:06:00", "how do I redeem it"), s("10:06:08", "R.Ana archived the chat")]), "tooSoon");
});

test("10. lost connection or signed out: not missed for that agent", () => {
  for (const why of ["had lost internet connection", "had signed out"]) {
    assert.equal(judge([ASK, s("10:01:00", `Chat assigned to R.Ben because R.Ana ${why}`), a("10:01:30", "Yes boss, RM 8 is ready", "b@x"), idle("10:06:40")]), "answered", why);
  }
});

test("11. maintenance chat inside the period: excluded, also for auto-assign; bonus chats are not; outside the period it counts", () => {
  const events = (text) => [c("10:00:00", text), s("10:01:10", "Chat assigned to R.Ben because R.Ana hasn't replied in 1 minutes"), idle("10:06:20")];
  const during = { day: "2026-12-20" };
  for (const text of ["withdraw saya belum masuk", "deposit not credited yet", "提款还没收到", "bila boleh cuci boss", "duit tak masuk lagi"]) assert.equal(judge(events(text), during), "maintenance", text);
  assert.match(judge(events("withdraw saya belum masuk"), { day: "2026-12-18" }), /^missed autoAssign/);
  assert.match(judge(events("withdraw saya belum masuk"), { ...during, maintenanceFrom: "" }), /^missed autoAssign/);
  assert.match(judge(events("withdraw saya belum masuk"), { day: "2026-12-25", maintenanceTo: "2026-12-24" }), /^missed autoAssign/);
  assert.match(judge(events("boss is there any angpao for me today"), during), /^missed autoAssign/);
  assert.match(judge(events("deposit pending so cannot claim my bonus"), during), /^check autoAssign/); // both: a person decides
});

test("12. Invalid and other excluded chats: hi, thanks, picture, one unclear word, Non-VVIP note, bot only, outreach", () => {
  for (const text of ["Hi", "thanks boss", "👍", "/start", "bonus", "boss?"]) assert.equal(judge([c("10:00:00", text), hello("10:00:03"), idle("10:05:20")]), "invalid", text);
  assert.equal(judge([pic("10:00:00"), hello("10:00:03"), idle("10:05:20")]), "invalid");
  assert.equal(judge([ASK, note("10:01:00", "non VVIP, kindly assist"), idle("10:06:00")]), "nonVvip");
  assert.equal(judge([ASK, a("10:00:01", "Live Chat Upgraded!", "bot@x"), idle("10:06:00")]), "noAgent");
  assert.equal(judge([a("10:00:00", "Hi boss, new angpao for you"), idle("10:06:00")]), "noCustomer");
  // A short but clear request is a normal chat.
  assert.equal(judge([c("10:00:00", "Withdrawal pending"), hello("10:00:03"), idle("10:05:20")]), "missed archive R.Ana 5");
});

test("13. a question skipped while the agent kept replying is not a missed chat", () => {
  assert.equal(judge([ASK, c("10:00:30", "and how do I redeem it?"), a("10:01:00", "RM 8 angpao is ready boss"), idle("10:06:10")]), "answered");
});

test("14. asked to close, delete, lock or block the account, or to stop contacting: no flag; with another request a person checks", () => {
  const events = (...texts) => [c("10:00:00", "Hello boss, good morning to you"), a("10:00:20", "Morning boss, the angpao is ready"), ...texts.map((text) => c("10:01:00", text)), idle("10:06:10")];
  for (const text of ["please delete my account", "tutup akaun saya", "block my id", "stop calling and stop contacting, jangan whatsapp saya"]) assert.equal(judge(events(text)), "account", text);
  assert.equal(judge(events("please delete my account", "how do I redeem the angpao")), "check archive R.Ana 5");
});

test("15. transferred chat: the end belongs to who had it", () => {
  assert.equal(judge([ASK, a("10:00:20", "I will transfer you boss"), s("10:01:00", "R.Ana transferred the chat to CS TC"), c("10:02:00", "are you there or not"), idle("10:12:00")]), "otherTeam");
  assert.equal(judge([ASK, s("10:01:00", "R.Ana transferred the chat to R.Ben"), hello("10:01:10", "b@x", "Ben"), idle("10:06:10")]), "missed archive R.Ben 5");
  assert.equal(judge([ASK, s("10:03:00", "R.Ana transferred the chat to R.Ben"), idle("10:05:10")]), "check archive R.Ben 2"); // Ben had it 2 minutes
  assert.equal(judge([ASK, s("10:01:00", "R.Ana transferred the chat to DEMO2 Priority Support"), idle("10:06:10")]), "check archive DEMO2 Priority Support 5");
});

test("only agents named R. are counted; a group stays under check because its agent is not known", () => {
  assert.equal(judge([ASK, hello("10:00:03", "s@x", "Sam"), idle("10:05:10")]), "otherAgent");
  assert.equal(judge([ASK, a("10:00:20", "RM 8 is ready boss", "s@x"), idle("10:05:40")]), "answered");
  assert.equal(judge([ASK, s("10:01:10", "Chat assigned to R.Ben because Sam CS hasn't replied in 1 minutes"), a("10:01:30", "RM 8 is ready boss", "b@x"), idle("10:07:00")]), "otherAgent");
  assert.equal(judge([ASK, s("10:01:10", "Chat assigned to R.Ben because Sam CS hasn't replied in 1 minutes"), idle("10:07:00")]), "missed archive R.Ben 6");
  assert.equal(judge([ASK, s("10:01:10", "Chat assigned to Sam CS because R.Ana hasn't replied in 1 minutes"), idle("10:07:00")]), "missed autoAssign R.Ana 1");
  for (const name of ["R. Ana", "r.ana"]) assert.equal(judge([ASK, s("10:01:10", `Chat assigned to ${name}`), idle("10:07:00")]), `missed archive ${name} 6`);
  assert.equal(judge([ASK, s("10:01:10", "Chat assigned to Rose"), idle("10:07:00")]), "otherAgent");
});

test("a chat without a closing line is not judged, and every not-counted key has a text", () => {
  assert.equal(judge([ASK]), "open");
  assert.deepEqual(judgeChat({ id: "X", thread: {} }), { findings: [], notCounted: "open" });
  assert.ok(Object.values(NOT_COUNTED).every((text) => text.length > 5));
});

// ---- the endpoint (a fake LiveChat, no network) ----
function world(pages, chats = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const name = String(url).split("/").pop();
    const body = JSON.parse(options.body || "{}");
    calls.push({ name, body, auth: options.headers?.Authorization });
    if (name === "list_archives") return { ok: true, status: 200, json: async () => pages(body) };
    if (name === "get_chat") return { ok: true, status: 200, json: async () => chats[body.thread_id] };
    throw new Error("unexpected " + url);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}
const call = async (body, method = "POST") => {
  initLiveChatEnv({ LIVECHAT_PAT: "pat-1", LIVECHAT_PAT_2: "pat-2" });
  const result = await handler({ httpMethod: method, body: JSON.stringify(body), env: {}, headers: {} });
  return { status: result.statusCode, body: JSON.parse(result.body) };
};

test("endpoint: judges one archive page of one license and names the chats listed without messages", async (t) => {
  const missed = chat([ASK, hello("10:00:03"), idle("10:05:10")]);
  const fine = chat([ASK, a("10:00:20", "RM 8 is ready boss"), idle("10:05:40")]);
  const w = world((body) => (body.page_id ? { chats: [] } : { chats: [missed, fine, { id: "CHAT3", users, thread: { id: "THREAD3" } }], next_page_id: "P2", found_chats: 3 }), { THREAD3: { ...missed, id: "CHAT3" } });
  t.after(w.restore);
  const range = { accountKey: "lc2", from: "2026-12-10", to: "2026-12-11" };
  const first = (await call(range)).body;
  assert.equal(w.calls[0].auth, "Basic pat-2");
  assert.deepEqual([first.chats, first.notCounted, first.pending, first.nextPageId, first.found], [2, { answered: 1 }, [{ chatId: "CHAT3", threadId: "THREAD3" }], "P2", 3]);
  assert.deepEqual(first.findings, [{
    accountKey: "lc2", chatId: "CHAT1", threadId: "THREAD1", verdict: "missed", kind: "archive", agent: "R.Ana", customerAt: "2026-12-10 10:00:00", endAt: "2026-12-10 10:05:10",
    minutes: 5, why: "Only a greeting, the request was never answered", lastMessage: ASK.text,
  }]);
  assert.deepEqual([(await call({ ...range, pageId: "P2" })).body.findings, w.calls[1].body], [[], { page_id: "P2" }]);
  const single = (await call({ accountKey: "lc2", step: "chat", chatId: "CHAT3", threadId: "THREAD3" })).body;
  assert.deepEqual([single.chats, single.findings[0].chatId, w.calls[2].name], [1, "CHAT3", "get_chat"]);
});

test("endpoint: a whole month (31 days) can be asked for", async (t) => {
  const w = world(() => ({ chats: [], found_chats: 0 }));
  t.after(w.restore);
  assert.equal((await call({ accountKey: "lc1", from: "2026-12-01", to: "2027-01-01" })).body.ok, true);
  assert.deepEqual(w.calls[0].body.filters, { from: "2026-11-30T16:00:00.000000+00:00", to: "2026-12-31T15:59:59.999000+00:00" });
});

test("endpoint: bad input is refused before LiveChat is asked, and a busy LiveChat is reported, not retried here", async (t) => {
  const w = world(() => ({ error: { message: "Too many requests" } }));
  t.after(w.restore);
  const range = { accountKey: "lc1", from: "2026-12-10", to: "2026-12-11" };
  assert.equal((await call(range, "GET")).status, 405);
  assert.equal((await call({ ...range, accountKey: "lc9" })).status, 400);
  assert.equal((await call({ ...range, to: "2026-12-10" })).status, 400);
  assert.match((await call({ ...range, to: "2027-01-11" })).body.error, /at most 31 days/);
  assert.equal((await call({ ...range, maintenanceFrom: "19/12/2026" })).status, 400);
  assert.equal(w.calls.length, 0);
  assert.deepEqual((await call(range)).body, { ok: false, error: "Too many requests" });
  assert.equal(w.calls.length, 1);
});
