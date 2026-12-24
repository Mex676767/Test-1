import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../auto-greet.js', import.meta.url), 'utf8');

function loadCore() {
  const context = { __AUTO_GREET_NO_BOOT: true, Date, JSON, Math, Number, String, Set, Map, Promise, Object, Array, Error };
  context.globalThis = context;
  vm.runInContext(source, vm.createContext(context));
  return context.AutoGreetCore;
}

const core = loadCore();
const ME = 'agent.one@example.test';
const NOW = Date.parse('2026-12-15T08:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (k) => (values.has(k) ? values.get(k) : null), setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
}

const summary = ({ id = 'C1', thread = 'T1', createdAt = NOW - 5000, agents = [ME], customer = 'cust-1', lastMessageBy, active = true, transferredAt } = {}) => ({
  id,
  users: [{ id: customer, type: 'customer' }, ...agents.map((a) => ({ id: a, type: 'agent', present: true }))],
  last_thread_summary: { id: thread, created_at: iso(createdAt), active, ...(transferredAt ? { properties: { routing: { last_transfer_timestamp: Math.floor(transferredAt / 1000) } } } : {}) },
  ...(lastMessageBy ? { last_event_per_type: { message: { thread_id: thread, event: { author_id: lastMessageBy } } } } : {}),
});

test('classifies returning visitors by visit count', () => {
  assert.equal(core.classifyCustomer({ statistics: { visits_count: 4, chats_count: 1 } }).isReturning, true);
});

test('uses the "Is first contact" session field for Telegram customers', () => {
  const yes = core.classifyCustomer({ session_fields: [{ 'Is first contact (yes/no)': 'yes' }], statistics: { chats_count: 9 } });
  const no = core.classifyCustomer({ session_fields: [{ is_first_contact: 'no' }] });
  assert.deepEqual([yes.isReturning, yes.source], [false, 'first_contact']);
  assert.deepEqual([no.isReturning, no.source], [true, 'first_contact']);
});

test('falls back to chat count, then unknown', () => {
  assert.equal(core.classifyCustomer({ statistics: { chats_count: 3 } }).isReturning, true);
  assert.equal(core.classifyCustomer({ statistics: { chats_count: 1 } }).isReturning, false);
  assert.equal(core.classifyCustomer({}).isReturning, null);
});

test('picks the returning greeting only for returning customers, falling back to the other', () => {
  const s = { messageNew: 'Hi new', messageReturning: 'Welcome back' };
  assert.equal(core.pickMessage(s, { isReturning: true }), 'Welcome back');
  assert.equal(core.pickMessage(s, { isReturning: false }), 'Hi new');
  assert.equal(core.pickMessage(s, { isReturning: null }), 'Hi new');
  assert.equal(core.pickMessage({ messageNew: '', messageReturning: 'Welcome back' }, { isReturning: false }), 'Welcome back');
});

test('candidates are active threads this agent is in and has not written in yet (transfers included, any age)', () => {
  const ids = new Set([ME]);
  const chats = [
    summary({ id: 'mine' }),
    summary({ id: 'other', thread: 'T2', agents: ['someone@example.test'] }),
    summary({ id: 'old-thread', thread: 'T3', createdAt: NOW - 6 * 3600_000 }),
    summary({ id: 'transferred', thread: 'T4', lastMessageBy: 'someone@example.test' }),
    summary({ id: 'customer-wrote', thread: 'T5', lastMessageBy: 'cust-1' }),
    summary({ id: 'closed', thread: 'T6', active: false }),
    summary({ id: 'i-replied', thread: 'T7', lastMessageBy: ME }),
  ];
  assert.deepEqual([...core.pickCandidates(chats, ids, NOW)].map((c) => c.chatId), ['mine', 'old-thread', 'transferred', 'customer-wrote', 'i-replied'],
    'a thread whose last message is mine stays a candidate: it may only be the automatic welcome message; reading the chat decides');
});

test('only my own message or my own greeting counts as answered; a colleague, bot or customer does not', () => {
  const ids = new Set([ME]);
  const users = [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent' }];
  const withEvents = (events) => ({ users, thread: { events } });
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'cust-1' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'b0t1d' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'system_message', author_id: 'system' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'other@example.test' }]), 'T1', ids), false, 'the agent who transferred the chat');
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'cust-1' }, { type: 'message', author_id: 'Agent.One@Example.test' }]), 'T1', ids), true, 'my message after the customer\'s first one');
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'Agent.One@Example.test', properties: { lc2: { welcome_message: true }, chats: { welcome_message_source: 'welcome_phrase' } } }, { type: 'message', author_id: 'cust-1' }]), 'T1', ids), false, 'LiveChat\'s automatic welcome message under my name is not my reply');
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'Agent.One@Example.test' }, { type: 'message', author_id: 'cust-1' }]), 'T1', ids), true, 'an ordinary message of mine is, wherever it sits');
  const greeted = (customId) => core.threadAnswered(withEvents([{ type: 'message', author_id: 'other@example.test', custom_id: customId }]), 'T1', ids);
  assert.equal(greeted(core.greetIdFor('T1', ids)), true, 'my own greeting');
  assert.equal(greeted(core.greetIdFor('T1', new Set(['other@example.test']))), false, "another agent's auto greeting before the transfer");
});

test('settings default to off and the delay is fixed at 2 seconds', () => {
  assert.deepEqual({ ...core.normalizeSettings(null) }, { enabled: false, messageNew: '', messageReturning: '', delayMs: 2000, live: true, replyTransferred: '', replyReassigned: '' });
  assert.equal(core.SEND_DELAY_MS, 2000);
  for (const saved of [0, 500, 10000, -5, 'x']) {
    assert.equal(core.normalizeSettings({ delayMs: saved }).delayMs, 2000, 'the delay is 2 s for everyone, whatever an old slider saved');
  }
  assert.equal(core.normalizeSettings({ enabled: 'yes' }).enabled, false);
});

function harness({ settings, chats, chatDetail, sendFails = 0, sendHangs = false, onSleep, listStatus, random = () => 0, identity = { ok: true, login: 'uuid-1', email: ME, organizationId: 'org-1' }, local, tabId = 'tab-A', server, channel } = {}) {
  let time = NOW;
  const timers = [];
  const sockets = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    open() { this.onopen?.(); }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    login() { this.open(); this.receive({ action: 'login', type: 'response', success: true, payload: {} }); }
    push(action, payload) { this.receive({ action, type: 'push', payload }); }
  }
  const calls = [];
  let failuresLeft = sendFails;
  local ||= memoryStorage();
  // The settings kept on the server for this agent: the same for every page given the same browser storage.
  server ||= local.server || { record: settings ? { settings, at: 1 } : null, down: false };
  local.server = server;
  const session = memoryStorage({
    'rc-livechat-account': 'lc1',
    'ca-livechat-agent-token:lc1': 'agent-token',
    'ca-livechat-agent-token-expiry:lc1': String(NOW + 3600_000),
  });
  const json = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data), json: async () => data });
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    if (url === '/livechat-agent-identity') { calls.push({ action: 'identity', body }); return json(identity); }
    if (url === '/auto-greet-settings') {
      calls.push({ action: 'settings', body });
      if (server.down) return json({ ok: false, temporary: true, error: 'server down' }, 503);
      if (body.op === 'put') server.record = { settings: body.settings, at: (server.record?.at || 1) + 1 };
      return json({ ok: true, login: 'uuid-1', stored: Boolean(server.record), settings: server.record?.settings || {}, at: server.record?.at || 0 });
    }
    const action = String(url).split('/').pop();
    calls.push({ action, body, auth: init.headers?.Authorization, at: time });
    if (action === 'list_chats') { const status = listStatus?.() || 200; return status === 200 ? json({ chats_summary: chats() }) : json({ error: { type: 'too_many_requests', message: 'slow down' } }, status); }
    if (action === 'get_chat') return json(chatDetail(body));
    if (action === 'send_event') {
      if (sendHangs) return new Promise(() => {});
      if (failuresLeft > 0) { failuresLeft -= 1; return json({ error: { type: 'internal', message: 'boom' } }, 500); }
      return json({ event_id: 'E1' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const greeter = core.createAutoGreeter({
    fetch, localStorage: local, sessionStorage: session, now: () => time, random, tabId, channel, WebSocket: FakeSocket,
    sleep: async (ms) => { time += ms; await onSleep?.(ms); }, setTimer: (fn, ms) => { timers.push({ fn, ms }); },
  });
  return { greeter, calls, local, session, server, timers, sockets, lists: () => calls.filter((c) => c.action === 'list_chats').length, advance: (ms) => { time += ms; }, sends: () => calls.filter((c) => c.action === 'send_event') };
}

const detail = (events = [], customer = { id: 'cust-1', type: 'customer', name: 'Ali', statistics: { visits_count: 3 } }, { agentOpened = false } = {}) =>
  () => ({ users: [customer, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true,
    events: agentOpened ? events : [{ type: 'message', author_id: 'cust-1', text: 'hello' }, ...events] } });

test('does nothing while disabled', async () => {
  const h = harness({ settings: { enabled: false, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail() });
  await h.greeter.tick();
  assert.deepEqual(h.calls.map((c) => c.action), ['settings'], 'only its own settings are asked for');
});

test('greets a new assigned chat once, with the returning template and a custom_id, using the agent token', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi new', messageReturning: 'Welcome back' }, chats: () => [summary()], chatDetail: detail() });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  await h.greeter.tick();
  const sends = h.sends();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].auth, 'Bearer agent-token');
  assert.match(sends[0].body.event.custom_id, /^frt-T1-[0-9a-z]+$/);
  assert.deepEqual(sends[0].body, { chat_id: 'C1', event: { type: 'message', text: 'Welcome back', visibility: 'all', custom_id: sends[0].body.event.custom_id } });
  assert.equal(h.calls.filter((c) => c.action === 'identity').length, 1);
});

test('another tab of the same browser does not greet a thread already greeted', async () => {
  const shared = memoryStorage();
  const settings = { enabled: true, messageNew: 'Hi' };
  const a = harness({ settings, chats: () => [summary()], chatDetail: detail(), local: shared, tabId: 'tab-A' });
  const b = harness({ chats: () => [summary()], chatDetail: detail(), local: shared, tabId: 'tab-B' });
  await a.greeter.tick();
  await b.greeter.tick();
  assert.equal(a.sends().length + b.sends().length, 1);
});

test('greets a chat transferred to me even though the previous agent already wrote in it', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi new', messageReturning: 'Welcome back' },
    chats: () => [summary({ lastMessageBy: 'ursula@example.test', createdAt: NOW - 2 * 3600_000, transferredAt: NOW - 5000 })],
    chatDetail: detail([
      { type: 'message', author_id: 'ursula@example.test', text: 'Hi Boss! Ursula here' },
      { type: 'message', author_id: 'cust-1', text: 'thx' },
      { type: 'system_message', author_id: 'system', text: 'Transferred' },
    ]) });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.equal(h.sends().length, 1);
});

test('a chat opened by an agent (nothing from the customer in it) is not greeted', async () => {
  // Blast reopening a chat, or an agent starting one: the thread has no customer message.
  for (const events of [[], [{ type: 'system_message', author_id: 'system', text: 'Chat started' }], [{ type: 'message', author_id: 'blast.colleague@example.test', text: 'Promo!' }]]) {
    const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail(events, undefined, { agentOpened: true }) });
    assert.deepEqual([...await h.greeter.tick()], ['agent-opened']);
    await h.greeter.tick();
    const early = h.calls.filter((c) => c.action === 'get_chat').length;
    assert.equal(early, 2, 'it is looked at again for the first seconds');
    h.advance(core.QUIET_RECHECK_MS + 1000);
    for (let i = 0; i < 4; i += 1) assert.deepEqual([...await h.greeter.tick()], []);
    assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, early, 'after that it is left alone');
    assert.equal(h.sends().length, 0);
    assert.equal(h.greeter.readLog().filter((e) => /opened by an agent/.test(e.msg)).length, 1);
  }
});

test('a brand-new chat listed before the customer\'s first message is in it is greeted once the message shows up', async () => {
  let arrived = false;
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary({ createdAt: NOW })],
    chatDetail: (body) => detail([], undefined, { agentOpened: !arrived })(body) });
  assert.deepEqual([...await h.greeter.tick()], ['agent-opened'], 'first look: the conversation is still empty');
  arrived = true;
  h.advance(1000);
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.equal(h.sends().length, 1);
});

test('a quiet chat is greeted later when the chat list shows the customer wrote', async () => {
  let wrote = false;
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' },
    chats: () => [summary(wrote ? { lastMessageBy: 'cust-1' } : {})],
    chatDetail: (body) => detail([], undefined, { agentOpened: !wrote })(body) });
  await h.greeter.tick();
  h.advance(60_000);
  assert.deepEqual([...await h.greeter.tick()], []);
  wrote = true;
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
});

test('customerWrote: a message, file or pre-chat form from the customer counts; system and agent events do not', () => {
  const users = [{ id: 'Cust-1', type: 'customer' }, { id: ME, type: 'agent' }];
  const wrote = (events) => core.customerWrote({ users, thread: { events } });
  assert.equal(wrote([{ type: 'message', author_id: 'cust-1' }]), true);
  assert.equal(wrote([{ type: 'file', author_id: 'cust-1' }]), true);
  assert.equal(wrote([{ type: 'filled_form', author_id: 'cust-1' }]), true);
  assert.equal(wrote([{ type: 'system_message', author_id: 'cust-1' }]), false);
  assert.equal(wrote([{ type: 'message', author_id: ME }]), false);
  assert.equal(wrote([]), false);
  assert.equal(core.customerWrote(null), false);
});

test('skips a thread I already replied in', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()],
    chatDetail: detail([{ type: 'message', author_id: ME }]) });
  assert.deepEqual([...await h.greeter.tick()], ['answered']);
  await h.greeter.tick();
  assert.equal(h.sends().length, 0);
  assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, 1, 'answered threads are not re-fetched');
});

const ON = { enabled: true, messageNew: 'Hi' };

test('a new chat is read at once and greeted exactly 2 s after it started, in a single check', async () => {
  const h = harness({ settings: { ...ON, delayMs: 0 }, chats: () => [summary({ createdAt: NOW })], chatDetail: detail() });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.ok(h.calls.find((c) => c.action === 'get_chat').at < NOW + 200, 'the chat is read as soon as it is seen');
  assert.equal(h.sends().length, 1);
  assert.equal(h.sends()[0].at, NOW + 2000, 'sent when the delay ends; a saved delay of 0 does not make it instant');
  await h.greeter.tick();
  assert.equal(h.sends().length, 1, 'the next check does not send again');
});

test('switching auto greeting off during the delay cancels the greeting', async () => {
  let h;
  h = harness({ settings: ON, chats: () => [summary({ createdAt: NOW })], chatDetail: detail(),
    onSleep: (ms) => { if (ms > 200) h.greeter.saveSettings({ enabled: false }, 'lc1'); } });
  assert.deepEqual([...await h.greeter.tick()], ['disabled']);
  assert.equal(h.sends().length, 0);
});

test('checks keep running while a greeting waits, and never start a second one for the same chat', async () => {
  let h;
  const during = [];
  h = harness({ settings: ON, chats: () => [summary({ createdAt: NOW })], chatDetail: detail(),
    onSleep: async (ms) => { if (ms > 200) during.push([...await h.greeter.tick()]); } });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.deepEqual(during, [[]], 'the check during the wait ran (it was not blocked) and started nothing');
  assert.equal(h.calls.filter((c) => c.action === 'list_chats').length, 2);
  assert.equal(h.sends().length, 1);
});

test('time lost to a widget reload counts toward the delay: a chat already older than the delay is greeted at once', async () => {
  const h = harness({ settings: ON, chats: () => [summary({ createdAt: NOW - 4000 })], chatDetail: detail() });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.ok(h.sends()[0].at < NOW + 200);
});

test('a transferred chat counts the delay from the transfer time given by the chat list', async () => {
  const old = NOW - 2 * 3600_000;
  const late = harness({ settings: ON, chats: () => [summary({ createdAt: old, transferredAt: NOW - 12_000, lastMessageBy: 'elena@example.test' })], chatDetail: detail() });
  assert.deepEqual([...await late.greeter.tick()], ['greeted']);
  assert.ok(late.sends()[0].at < NOW + 200, 'transferred 12 s ago: greeted at once');
  const soon = harness({ settings: ON, chats: () => [summary({ createdAt: old, transferredAt: NOW, lastMessageBy: 'elena@example.test' })], chatDetail: detail() });
  await soon.greeter.tick();
  assert.equal(soon.sends()[0].at, NOW + 2000, 'transferred just now (the list gives whole seconds): the full delay is left');
});

test('when the chat list has no transfer time, it is read from the "Transferred" entry in the conversation', async () => {
  // The case of a chat the agent does not have open: the widget notices it 0.8 s after the transfer.
  const transfer = { type: 'system_message', system_message_type: 'transfer', text: 'Transferred', created_at: new Date(NOW - 800).toISOString() };
  const h = harness({ settings: ON, chats: () => [summary({ createdAt: NOW - 2 * 3600_000, lastMessageBy: 'ursula@example.test' })],
    chatDetail: detail([{ type: 'message', author_id: 'ursula@example.test', text: 'Hi Boss!' }, transfer]) });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.equal(h.sends()[0].at, NOW + 1200, '2 s after the transfer, not 2 s after the widget noticed it');
  assert.equal(core.arrivedAtFromChat({ thread: { created_at: new Date(NOW - 9000).toISOString(), events: [transfer, { type: 'message', author_id: 'x', created_at: new Date(NOW).toISOString() }] } }), NOW - 800);
  assert.equal(core.arrivedAtFromChat(null), 0);
});

test('with no transfer time anywhere, a chat in an old conversation waits the delay from when the widget first sees it', async () => {
  const h = harness({ settings: ON, chats: () => [summary({ createdAt: NOW - 2 * 3600_000, lastMessageBy: 'ursula@example.test' })], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.sends()[0].at, NOW + 2000);
});

test('when LiveChat says to slow down (429), checking pauses for 10 s and then carries on', async () => {
  let status = 429;
  const h = harness({ settings: ON, chats: () => [summary()], chatDetail: detail(), listStatus: () => status });
  await h.greeter.tick();
  status = 200;
  h.advance(5000); await h.greeter.tick();
  assert.equal(h.calls.filter((c) => c.action === 'list_chats').length, 1, 'no calls during the pause');
  assert.match(h.greeter.readLog()[0].msg, /limiting requests/, 'and the log says why greetings are late');
  h.advance(5000); await h.greeter.tick();
  assert.equal(h.sends().length, 1);
});

test('retries a failed send, and the custom_id check stops a duplicate if the first one landed', async () => {
  let delivered = false;
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], sendFails: 1,
    chatDetail: () => detail(delivered ? [{ type: 'message', author_id: ME, custom_id: 'frt-T1' }] : [])() });
  assert.deepEqual([...await h.greeter.tick()], ['failed']);
  delivered = true;
  h.advance(1000);
  assert.deepEqual([...await h.greeter.tick()], ['answered']);
  assert.equal(h.sends().length, 1);
});

test('keeps trying through a LiveChat fault for about a minute, then gives up on the chat', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail(), sendFails: 99 });
  for (let i = 0; i < 120; i += 1) { await h.greeter.tick(); h.advance(1000); }
  assert.equal(h.sends().length, 12);
  assert.equal(h.greeter.readLog().filter((e) => /failed/.test(e.msg)).length, 4, 'the log is not flooded');
});

test('without a LiveChat token it only logs once and calls nothing', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail() });
  const session = memoryStorage({ 'rc-livechat-account': 'lc1' });
  const greeter = core.createAutoGreeter({ fetch: async () => { throw new Error('should not fetch'); }, localStorage: h.local, sessionStorage: session, now: () => NOW });
  await greeter.tick(); await greeter.tick();
  assert.equal(greeter.readLog().filter((e) => /not connected/.test(e.msg)).length, 1);
});

// ---- live connection (LiveChat RTM websocket), fake socket only ----

const LIVE = { enabled: true, messageNew: 'Hi', live: true };

test('Auto Greet always uses the live connection: there is no separate switch, and an old saved "off" is ignored', async () => {
  assert.equal(core.normalizeSettings({ live: false }).live, true);
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', live: false }, chats: () => [], chatDetail: detail() });
  await h.greeter.tick(); await h.greeter.tick();
  assert.equal(h.sockets.length, 1, 'it connects');
  assert.equal(h.lists(), 2, 'and keeps asking on every check until the connection is up');
  const off = harness({ settings: { enabled: false, messageNew: 'Hi' }, chats: () => [], chatDetail: detail() });
  await off.greeter.tick();
  assert.equal(off.sockets.length, 0, 'with Auto Greet off there is no connection at all');
});

const started = new Date(NOW - 20_000).toISOString();
const at = (ms) => new Date(NOW - 20_000 + ms).toISOString();
const chatWith = (events) => () => ({ users: [{ id: 'cust-1', type: 'customer', name: 'Ali' }, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true, created_at: started, events } });

test('the automatic welcome message sent under my name before the customer\'s first message is not my reply: the chat is greeted', async () => {
  const welcome = { type: 'message', author_id: ME, text: 'Welcome to Priority Support!', created_at: at(300), properties: { lc2: { welcome_message: true }, chats: { welcome_message_source: 'welcome_phrase' } } };
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary({ lastMessageBy: ME })],
    chatDetail: chatWith([welcome, { type: 'message', author_id: 'cust-1', text: 'Tiada', created_at: at(900) }]) });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.equal(h.sends().length, 1);
});

test('a message of mine after the customer\'s first message is a reply: no greeting', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()],
    chatDetail: chatWith([{ type: 'message', author_id: ME, text: 'Welcome!', created_at: at(300), properties: { lc2: { welcome_message: true }, chats: { welcome_message_source: 'welcome_phrase' } } }, { type: 'message', author_id: 'cust-1', text: 'hi', created_at: at(900) }, { type: 'message', author_id: ME, text: 'Yes boss?', created_at: at(4000) }]) });
  assert.deepEqual([...await h.greeter.tick()], ['answered']);
  assert.equal(h.sends().length, 0);
});

test('a chat an agent opened is never greeted, also not when the customer replies in it', async () => {
  const reply = { type: 'message', author_id: 'cust-1', text: 'ok', created_at: at(15_000) };
  const cases = {
    'Blast: sent the moment the chat was reopened, with its own id': [{ type: 'message', author_id: ME, text: 'Promo!', custom_id: '0f8fad5b-d9cb-469f-a165-70867728950e', created_at: at(0), properties: { source: { client_id: 'x' } } }, reply],
    'opened by hand, typed later': [{ type: 'message', author_id: ME, text: 'Hi boss, about your withdrawal', created_at: at(12_000) }, reply],
    'agent sent a file first': [{ type: 'file', author_id: ME, created_at: at(0) }, reply],
    'customer has not replied yet': [{ type: 'message', author_id: ME, text: 'Promo!', created_at: at(0) }],
    'a system line first': [{ type: 'system_message', author_id: 'system', text: 'Chat started' }, { type: 'message', author_id: ME, text: 'Promo!', created_at: at(0) }, reply],
  };
  for (const [name, events] of Object.entries(cases)) {
    const h = harness({ settings: REPLIES, chats: () => [summary({ lastMessageBy: 'cust-1' })], chatDetail: chatWith(events) });
    assert.deepEqual([...await h.greeter.tick()], ['opened-by-agent'], name);
    for (let i = 0; i < 3; i += 1) { h.advance(1000); await h.greeter.tick(); }
    assert.equal(h.sends().length, 0, name);
    assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, 1, `${name}: decided once, not looked at again`);
    assert.equal(h.greeter.readLog().filter((e) => /opened by an agent \(Blast or by hand\)/.test(e.msg)).length, 1, name);
  }
});

test('a chat a colleague opened and then transferred to me is not greeted either', async () => {
  const chat = () => ({ users: [{ id: 'cust-1', type: 'customer' }, { id: 'amy@example.test', type: 'agent' }, { id: ME, type: 'agent' }],
    thread: { id: 'T1', active: true, events: [{ type: 'message', author_id: 'amy@example.test', text: 'Hi boss' }, { type: 'message', author_id: 'cust-1', text: 'yes?' }, sys('R.Amy transferred the chat to R.Roxanne')] } });
  const h = harness({ settings: REPLIES, chats: () => [summary({ lastMessageBy: 'cust-1' })], chatDetail: chat });
  assert.deepEqual([...await h.greeter.tick()], ['opened-by-agent']);
  assert.equal(h.sends().length, 0);
});

test('the live connection reporting a customer reply in an agent-opened chat does not greet it', async () => {
  const me = { id: ME, type: 'agent', present: true };
  const events = [{ type: 'message', author_id: ME, text: 'Promo!', custom_id: '0f8fad5b-d9cb-469f-a165-70867728950e' }];
  const h = harness({ settings: REPLIES, chats: () => [], chatDetail: () => chatWith(events)() });
  await h.greeter.tick();
  h.sockets[0].login();
  h.sockets[0].push('incoming_chat', { chat: { id: 'C1', users: [{ id: 'cust-1', type: 'customer' }, me], thread: { id: 'T1' } }, requester_id: ME });
  await h.greeter.pushesDone();
  events.push({ type: 'message', author_id: 'cust-1', text: 'what promo?' });
  h.sockets[0].push('incoming_event', { chat_id: 'C1', thread_id: 'T1', event: { type: 'message', author_id: 'cust-1' } });
  await h.greeter.pushesDone();
  for (let i = 0; i < 3; i += 1) { h.advance(1000); await h.greeter.tick(); await h.greeter.pushesDone(); }
  assert.equal(h.sends().length, 0);
});

test('openedByAgent: decided by the first real entry of the conversation', () => {
  const users = [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent' }];
  const opened = (events) => core.openedByAgent({ users, thread: { events } });
  const welcome = { type: 'message', author_id: ME, properties: { lc2: { welcome_message: true } } };
  assert.equal(opened([welcome, { type: 'message', author_id: 'cust-1' }]), false, 'customer chat: welcome message first');
  assert.equal(opened([{ type: 'message', author_id: 'cust-1' }]), false, 'customer chat: customer message first');
  assert.equal(opened([{ type: 'filled_form', author_id: 'cust-1' }, { type: 'message', author_id: ME }]), false, 'customer chat: pre-chat form first');
  assert.equal(opened([welcome]), false);
  assert.equal(opened([]), false, 'nothing yet: not decided');
  assert.equal(opened([{ type: 'system_message' }]), false);
  assert.equal(opened([{ type: 'message', author_id: ME }]), true);
  assert.equal(opened([{ type: 'system_message' }, { type: 'message', author_id: 'AGENT.ONE@example.test' }, { type: 'message', author_id: 'cust-1' }]), true);
  assert.equal(opened([{ type: 'message', author_id: 'someone-not-in-the-chat' }]), false, 'unknown author: not assumed to be an agent');
  assert.equal(core.openedByAgent(null), false);
});

test('only the welcome message so far (customer has not written): it waits, then greets when the customer writes', async () => {
  let wrote = false;
  const welcome = { type: 'message', author_id: ME, text: 'Welcome!', created_at: at(300), properties: { lc2: { welcome_message: true }, chats: { welcome_message_source: 'welcome_phrase' } } };
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary({ lastMessageBy: wrote ? 'cust-1' : ME })],
    chatDetail: (body) => chatWith(wrote ? [welcome, { type: 'message', author_id: 'cust-1', text: 'hello' }] : [welcome])(body) });
  assert.deepEqual([...await h.greeter.tick()], ['agent-opened']);
  wrote = true;
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
});

test('switched on, it connects with the organisation id, logs in as away with the agent token, and then stops asking every second', async () => {
  const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].url, 'wss://api.livechatinc.com/v3.6/agent/rtm/ws?organization_id=org-1');
  assert.equal(h.greeter.liveState(), 'connecting');
  h.sockets[0].open();
  const login = h.sockets[0].sent[0];
  assert.equal(login.action, 'login');
  assert.equal(login.payload.token, 'Bearer agent-token');
  assert.equal(login.payload.away, true, 'this connection must never keep the agent accepting chats');
  assert.ok(login.payload.pushes['3.6'].includes('incoming_chat') && login.payload.pushes['3.6'].includes('chat_transferred'));
  h.sockets[0].receive({ action: 'login', type: 'response', success: true, payload: {} });
  assert.equal(h.greeter.liveState(), 'live');
  const before = h.lists();
  await h.greeter.tick();
  assert.equal(h.lists(), before + 1, 'one check right after connecting, to catch anything that arrived meanwhile');
  for (let i = 0; i < 14; i += 1) { h.advance(1000); await h.greeter.tick(); }
  assert.equal(h.lists(), before + 1, 'no asking every second while live');
  h.advance(1000); await h.greeter.tick();
  assert.equal(h.lists(), before + 2, 'a backup check every 15 s');
  assert.equal(h.sockets.length, 1);
  assert.ok(h.timers.some((timer) => timer.ms === 15_000), 'a ping is scheduled');
  assert.ok(!h.sockets[0].sent.some((m) => m.action === 'logout'), 'never logs the agent out');
});

test('a pushed new chat, transfer, or being added to a chat is greeted 2 s after the push, without asking for the chat list', async () => {
  const pushes = [
    ['incoming_chat', { chat: { id: 'C1', users: [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent', present: true }], thread: { id: 'T1' } } }],
    ['chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason: 'manual', transferred_to: { agent_ids: [ME], group_ids: [] } }],
    ['user_added_to_chat', { chat_id: 'C1', thread_id: 'T1', user: { id: ME, type: 'agent', present: true } }],
  ];
  for (const [action, payload] of pushes) {
    const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
    await h.greeter.tick();
    h.sockets[0].login();
    await h.greeter.tick();
    const lists = h.lists();
    h.advance(5000);
    const at = NOW + 5000;
    h.sockets[0].push(action, payload);
    await h.greeter.pushesDone();
    assert.equal(h.sends().length, 1, action);
    assert.equal(h.sends()[0].at, at + 2000, `${action}: sent 2 s after the push`);
    assert.equal(h.lists(), lists, `${action}: no chat list request was needed`);
    h.sockets[0].push(action, payload);
    await h.greeter.pushesDone();
    assert.equal(h.sends().length, 1, `${action}: a repeated push does not greet twice`);
  }
});

test('pushes about other agents\' chats are ignored', async () => {
  const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await h.greeter.tick();
  h.sockets[0].login();
  h.sockets[0].push('incoming_chat', { chat: { id: 'C9', users: [{ id: 'cust-9', type: 'customer' }, { id: 'other@example.test', type: 'agent', present: true }], thread: { id: 'T9' } } });
  h.sockets[0].push('chat_transferred', { chat_id: 'C9', thread_id: 'T9', transferred_to: { agent_ids: ['other@example.test'] } });
  h.sockets[0].push('user_added_to_chat', { chat_id: 'C9', thread_id: 'T9', user: { id: 'cust-9', type: 'customer' } });
  h.sockets[0].push('incoming_event', { chat_id: 'C9', thread_id: 'T9', event: { type: 'message', author_id: 'cust-9' } });
  await h.greeter.pushesDone();
  assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, 0);
  assert.equal(h.sends().length, 0);
});

test('a chat still empty at the push is greeted when the customer\'s first message is pushed', async () => {
  let wrote = false;
  const h = harness({ settings: LIVE, chats: () => [], chatDetail: (body) => detail([], undefined, { agentOpened: !wrote })(body) });
  await h.greeter.tick();
  h.sockets[0].login();
  h.sockets[0].push('incoming_chat', { chat: { id: 'C1', users: [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent' }], thread: { id: 'T1' } } });
  await h.greeter.pushesDone();
  assert.equal(h.sends().length, 0);
  wrote = true;
  h.sockets[0].push('incoming_event', { chat_id: 'C1', thread_id: 'T1', event: { type: 'message', author_id: 'cust-1' } });
  await h.greeter.pushesDone();
  assert.equal(h.sends().length, 1);
});

test('when LiveChat says not to reconnect (e.g. this connection was evicted), it stays off and the every-second check takes over', async () => {
  for (const reason of ['connection_evicted', 'too_many_connections', 'agent_logged_out_remotely', 'access_token_revoked']) {
    const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
    await h.greeter.tick();
    h.sockets[0].login();
    await h.greeter.tick();
    h.sockets[0].push('agent_disconnected', { reason });
    assert.equal(h.greeter.liveState(), 'off');
    assert.equal(h.sockets[0].closed, true);
    const lists = h.lists();
    for (let i = 0; i < 5; i += 1) { h.advance(60_000); await h.greeter.tick(); }
    assert.equal(h.sockets.length, 1, `${reason}: no reconnect`);
    assert.equal(h.lists(), lists + 5, `${reason}: back to asking on every check`);
    assert.equal(h.greeter.readLog().filter((e) => /Live connection unavailable/.test(e.msg)).length, 1);
  }
});

test('a refused login is not retried; a dropped connection is, with a growing wait', async () => {
  const refused = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await refused.greeter.tick();
  refused.sockets[0].open();
  refused.sockets[0].receive({ action: 'login', type: 'response', success: false, payload: { error: { type: 'seats_limit_exceeded', message: 'x' } } });
  refused.advance(120_000); await refused.greeter.tick();
  assert.equal(refused.sockets.length, 1);
  assert.match(refused.greeter.readLog()[0].msg, /seats_limit_exceeded: x/, 'the log carries LiveChat\'s own explanation');

  const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await h.greeter.tick();
  h.sockets[0].login();
  h.sockets[0].onclose();
  assert.equal(h.greeter.liveState(), 'off');
  await h.greeter.tick();
  assert.equal(h.sockets.length, 1, 'not at once');
  assert.equal(h.lists(), 2, 'the every-second check is back meanwhile');
  h.advance(2000); await h.greeter.tick();
  assert.equal(h.sockets.length, 2, 'reconnects after 2 s');
  h.sockets[1].push('agent_disconnected', { reason: 'connection_timeout' });
  h.advance(2000); await h.greeter.tick();
  assert.equal(h.sockets.length, 2, 'second wait is longer');
  h.advance(2000); await h.greeter.tick();
  assert.equal(h.sockets.length, 3);
});

test('only one tab of the browser holds the live connection; switching Auto Greet off closes it', async () => {
  const shared = memoryStorage();
  const a = harness({ settings: LIVE, chats: () => [], chatDetail: detail(), local: shared, tabId: 'tab-A' });
  const b = harness({ chats: () => [], chatDetail: detail(), local: shared, tabId: 'tab-B' });
  await a.greeter.tick();
  a.sockets[0].login();
  await a.greeter.tick();
  await b.greeter.tick(); await b.greeter.tick();
  assert.equal(b.sockets.length, 0, 'the second tab does not open its own');
  assert.equal(b.lists(), 1, 'and it does not ask every second either while the first tab is live');
  a.greeter.saveSettings({ enabled: false }, 'lc1');
  await a.greeter.tick();
  assert.equal(a.sockets[0].closed, true);
  assert.equal(a.greeter.liveState(), 'off');
});

test('a login refused as "validation" is tried once more with nothing optional (still away); a second refusal stops it', async () => {
  const invalid = { action: 'login', type: 'response', success: false, payload: { error: { type: 'validation', message: 'wrong format of request' } } };
  const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await h.greeter.tick();
  h.sockets[0].open();
  assert.ok(!h.sockets[0].sent[0].payload.pushes['3.6'].includes('agent_disconnected'));
  assert.equal(h.sockets[0].sent[0].payload.application, undefined);
  h.sockets[0].receive(invalid);
  assert.equal(h.sockets[0].closed, true);
  await h.greeter.tick();
  assert.equal(h.sockets.length, 2, 'the simpler login is tried at the next check');
  h.sockets[1].open();
  assert.deepEqual(h.sockets[1].sent[0].payload, { token: 'Bearer agent-token', away: true });
  h.sockets[1].receive({ action: 'login', type: 'response', success: true, payload: {} });
  assert.equal(h.greeter.liveState(), 'live');

  const twice = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await twice.greeter.tick();
  twice.sockets[0].open(); twice.sockets[0].receive(invalid);
  await twice.greeter.tick();
  twice.sockets[1].open(); twice.sockets[1].receive(invalid);
  twice.advance(120_000); await twice.greeter.tick();
  assert.equal(twice.sockets.length, 2, 'no third attempt, and never one without away');
  assert.match(twice.greeter.readLog()[0].msg, /Live connection unavailable \(login refused: validation: wrong format of request\)/);
});

test('the chat is read again right before sending: a greeting that landed during the wait (same agent, another device) stops this one', async () => {
  let landed = false;
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary({ createdAt: NOW })],
    chatDetail: (body) => detail(landed ? [{ type: 'message', author_id: ME, text: 'Hi' }] : [])(body),
    onSleep: (ms) => { if (ms > 200) landed = true; } });
  assert.deepEqual([...await h.greeter.tick()], ['answered']);
  assert.equal(h.sends().length, 0);
  assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, 2, 'once when seen, once right before sending');
  await h.greeter.tick();
  assert.equal(h.sends().length, 0, 'and it is not tried again');
  assert.match(h.greeter.readLog()[0].msg, /already greeted or replied/);
});

test('the send is staggered by a random moment so two devices do not send in the same instant', () => {
  assert.ok(core.SEND_STAGGER_MS >= 300 && core.SEND_STAGGER_MS <= 1000);
});

// ---- separate replies for transferred / re-assigned chats ----

const REPLIES = { enabled: true, messageNew: 'Hi new', messageReturning: 'Welcome back', replyTransferred: 'My colleague passed your chat to me', replyReassigned: 'Connection issue, I am with you now' };
const sys = (text, type = '') => ({ type: 'system_message', author_id: 'system', text, ...(type ? { system_message_type: type } : {}) });
const pollChat = (events) => harness({ settings: REPLIES, chats: () => [summary({ lastMessageBy: 'cust-1' })], chatDetail: detail(events) });

test('classifyArrival: straight in, transferred by a person, re-assigned by LiveChat', () => {
  const chat = (events, properties) => ({ thread: { events, ...(properties ? { properties } : {}) } });
  assert.equal(core.classifyArrival(chat([{ type: 'message', author_id: 'cust-1' }, sys('Chat started')])).kind, '');
  assert.equal(core.classifyArrival(chat([sys('R.Amy transferred the chat to R.Roxanne')])).kind, 'transferred');
  assert.equal(core.classifyArrival(chat([sys('', 'manual_transfer')])).kind, 'transferred');
  assert.equal(core.classifyArrival(chat([sys('Chat transferred to R.Roxanne because R.Amy lost connection')])).kind, 'reassigned');
  assert.equal(core.classifyArrival(chat([sys('Transferred due to inactivity')])).kind, 'reassigned');
  assert.equal(core.classifyArrival(chat([], { routing: { last_transfer_timestamp: 1797321600 } })).kind, 'transferred');
  assert.equal(core.classifyArrival(chat([]), 'manual').kind, 'transferred', 'the live connection said a person transferred it');
  assert.equal(core.classifyArrival(chat([]), 'assigned').kind, 'transferred');
  for (const reason of ['inactive', 'unassigned', 'other']) assert.equal(core.classifyArrival(chat([]), reason).kind, 'reassigned', reason);
  assert.equal(core.classifyArrival(chat([sys('R.Amy transferred the chat')]), 'inactive').kind, 'reassigned', 'LiveChat\'s own reason wins over the wording');
  assert.equal(core.classifyArrival(chat([sys('Transferred because of connection'), sys('R.Amy transferred the chat to you')])).kind, 'transferred', 'the last transfer counts');
  assert.equal(core.classifyArrival(null).kind, '');
});

test('a transferred chat gets the transfer reply, a re-assigned chat the re-assign reply, a normal chat the normal greeting', async () => {
  const normal = pollChat([]);
  await normal.greeter.tick();
  assert.equal(normal.sends()[0].body.event.text, 'Welcome back');
  const moved = pollChat([sys('R.Amy transferred the chat to R.Roxanne')]);
  await moved.greeter.tick();
  assert.equal(moved.sends()[0].body.event.text, 'My colleague passed your chat to me');
  assert.match(moved.greeter.readLog()[0].msg, /Transferred chat/);
  const dropped = pollChat([sys('Chat transferred because the agent lost connection')]);
  await dropped.greeter.tick();
  assert.equal(dropped.sends()[0].body.event.text, 'Connection issue, I am with you now');
  assert.match(dropped.greeter.readLog()[0].msg, /Re-assigned chat/);
});

test('an empty transfer reply falls back to the normal greeting', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi new', messageReturning: 'Welcome back' }, chats: () => [summary()], chatDetail: detail([sys('R.Amy transferred the chat')]) });
  await h.greeter.tick();
  assert.equal(h.sends()[0].body.event.text, 'Welcome back');
  assert.match(h.greeter.readLog()[0].msg, /Transferred chat \(normal greeting\)/);
});

test('transferred chats are always greeted: there is no switch for it, and an old saved "off" is ignored', async () => {
  assert.equal('greetTransfers' in core.normalizeSettings({ greetTransfers: false }), false);
  const h = harness({ settings: { ...REPLIES, greetTransfers: false }, chats: () => [summary()], chatDetail: detail([sys('R.Amy transferred the chat')]) });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
  assert.equal(h.sends()[0].body.event.text, 'My colleague passed your chat to me');
});

test('the live connection\'s transfer reason picks the reply even when the conversation has no transfer entry yet', async () => {
  for (const [reason, text] of [['manual', 'My colleague passed your chat to me'], ['inactive', 'Connection issue, I am with you now']]) {
    const h = harness({ settings: REPLIES, chats: () => [], chatDetail: detail() });
    await h.greeter.tick();
    h.sockets[0].login();
    h.sockets[0].push('chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason, transferred_to: { agent_ids: [ME], group_ids: [] } });
    await h.greeter.pushesDone();
    assert.equal(h.sends()[0].body.event.text, text, reason);
  }
});

test('a chat moved from another group to ours gets the transfer reply: sent to the group first, or arriving marked "transferred from"', async () => {
  const me = { id: ME, type: 'agent', present: true };
  const viaGroup = harness({ settings: REPLIES, chats: () => [], chatDetail: detail() });
  await viaGroup.greeter.tick();
  viaGroup.sockets[0].login();
  viaGroup.sockets[0].push('chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason: 'manual', transferred_to: { agent_ids: [], group_ids: [7] } });
  await viaGroup.greeter.pushesDone();
  assert.equal(viaGroup.sends().length, 0, 'not mine yet');
  viaGroup.sockets[0].push('user_added_to_chat', { chat_id: 'C1', thread_id: 'T1', user: me });
  await viaGroup.greeter.pushesDone();
  assert.equal(viaGroup.sends()[0].body.event.text, 'My colleague passed your chat to me');

  const marked = harness({ settings: REPLIES, chats: () => [], chatDetail: detail() });
  await marked.greeter.tick();
  marked.sockets[0].login();
  marked.sockets[0].push('incoming_chat', { chat: { id: 'C1', users: [{ id: 'cust-1', type: 'customer' }, me], thread: { id: 'T1' } }, transferred_from: { group_ids: [3], agent_ids: [] } });
  await marked.greeter.pushesDone();
  assert.equal(marked.sends()[0].body.event.text, 'My colleague passed your chat to me');

  const fresh = harness({ settings: REPLIES, chats: () => [], chatDetail: detail() });
  await fresh.greeter.tick();
  fresh.sockets[0].login();
  fresh.sockets[0].push('incoming_chat', { chat: { id: 'C1', users: [{ id: 'cust-1', type: 'customer' }, me], thread: { id: 'T1' } } });
  await fresh.greeter.pushesDone();
  assert.equal(fresh.sends()[0].body.event.text, 'Welcome back', 'a chat that came straight in keeps the normal greeting');
});

// ---- every scenario, many times, with different random timings ----

test('repeat run: each scenario 40 times with random jitter always sends exactly one, correct message (or none when it should not)', async () => {
  const me = { id: ME, type: 'agent', present: true };
  const cust = { id: 'cust-1', type: 'customer' };
  const welcome = { type: 'message', author_id: ME, text: 'Welcome to VVIP Support', properties: { lc2: { welcome_message: true }, chats: { welcome_message_source: 'welcome_phrase' } } };
  const custMsg = { type: 'message', author_id: 'cust-1', text: 'hello' };
  const thread = (events) => () => ({ users: [{ ...cust, name: 'Ali', statistics: { visits_count: 3 } }, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true, events } });
  // [name, expected text or null, events in the conversation, how the chat is announced]
  const scenarios = [
    ['new chat, polled', 'Welcome back', [custMsg], { poll: true }],
    ['new chat with automatic welcome, polled', 'Welcome back', [welcome, custMsg], { poll: true }],
    ['new chat, pushed', 'Welcome back', [custMsg], { push: ['incoming_chat', { chat: { id: 'C1', users: [cust, me], thread: { id: 'T1' } } }] }],
    ['new chat with automatic welcome, pushed', 'Welcome back', [welcome, custMsg], { push: ['incoming_chat', { chat: { id: 'C1', users: [cust, me], thread: { id: 'T1' } } }] }],
    ['transferred by a colleague, polled', 'My colleague passed your chat to me', [custMsg, sys('R.Amy transferred the chat to R.Roxanne')], { poll: true }],
    ['transferred by a colleague, pushed', 'My colleague passed your chat to me', [custMsg], { push: ['chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason: 'manual', transferred_to: { agent_ids: [ME], group_ids: [] } }] }],
    ['from another group, pushed as new chat', 'My colleague passed your chat to me', [custMsg], { push: ['incoming_chat', { chat: { id: 'C1', users: [cust, me], thread: { id: 'T1' } }, transferred_from: { group_ids: [3] } }] }],
    ['re-assigned by LiveChat, polled', 'Connection issue, I am with you now', [custMsg, sys('Chat transferred because the agent lost connection')], { poll: true }],
    ['re-assigned by LiveChat, pushed', 'Connection issue, I am with you now', [custMsg], { push: ['chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason: 'inactive', transferred_to: { agent_ids: [ME], group_ids: [] } }] }],
    ['already answered by me', null, [custMsg, { type: 'message', author_id: ME, text: 'Yes boss?' }], { poll: true }],
    ['opened by an agent, customer silent', null, [], { poll: true }],
    ['Blast chat, customer replied, polled', null, [{ type: 'message', author_id: ME, text: 'Promo!' }, custMsg], { poll: true }],
    ['Blast chat, customer replied, pushed', null, [{ type: 'message', author_id: ME, text: 'Promo!' }, custMsg], { push: ['incoming_chat', { chat: { id: 'C1', users: [cust, me], thread: { id: 'T1' } } }] }],
    ['someone else\'s chat, pushed', null, [custMsg], { push: ['chat_transferred', { chat_id: 'C1', thread_id: 'T1', reason: 'manual', transferred_to: { agent_ids: ['other@example.test'], group_ids: [] } }] }],
  ];
  let seed = 12345;
  const nextRandom = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (const [name, expected, events, how] of scenarios) {
    for (let run = 0; run < 40; run += 1) {
      const h = harness({ settings: REPLIES, random: nextRandom, chats: () => (how.poll ? [summary({ lastMessageBy: 'cust-1' })] : []), chatDetail: thread(events) });
      await h.greeter.tick();
      if (how.push) {
        h.sockets[0].login();
        // The same notice arriving twice, and a check landing at the same moment, must not produce a second greeting.
        h.sockets[0].push(...how.push);
        h.sockets[0].push(...how.push);
        await Promise.all([h.greeter.pushesDone(), h.greeter.tick()]);
      }
      for (let i = 0; i < 3; i += 1) { h.advance(1000); await h.greeter.tick(); await h.greeter.pushesDone(); }
      const sent = h.sends().map((c) => c.body.event.text);
      assert.deepEqual(sent, expected ? [expected] : [], `${name}, run ${run + 1}`);
    }
  }
});

test('a lost or failed live connection says why in the log (close code, LiveChat reason) and when it retries', async () => {
  const h = harness({ settings: LIVE, chats: () => [], chatDetail: detail() });
  await h.greeter.tick();
  h.sockets[0].onclose({ code: 1006, reason: '' });
  assert.match(h.greeter.readLog()[0].msg, /could not be opened \(closed, code 1006\); retrying in 2 s/);
  h.advance(2000); await h.greeter.tick();
  h.sockets[1].login();
  h.sockets[1].onclose({ code: 1001, reason: 'going away' });
  assert.match(h.greeter.readLog()[0].msg, /Live connection lost \(closed, code 1001: going away\)/);
  h.advance(2000); await h.greeter.tick();
  h.sockets[2].login();
  h.sockets[2].push('agent_disconnected', { reason: 'connection_timeout' });
  assert.match(h.greeter.readLog()[0].msg, /Live connection lost \(LiveChat: connection_timeout\)/);
});

test('when the page goes away the connection is closed and a reloaded widget can connect at once', async () => {
  const shared = memoryStorage();
  const before = harness({ settings: LIVE, chats: () => [], chatDetail: detail(), local: shared, tabId: 'page-1' });
  await before.greeter.tick();
  before.sockets[0].login();
  await before.greeter.tick();
  before.greeter.shutdown();
  assert.equal(before.sockets[0].closed, true);
  const after = harness({ chats: () => [], chatDetail: detail(), local: shared, tabId: 'page-2' });
  await after.greeter.tick();
  assert.equal(after.sockets.length, 1, 'no waiting for the old page\'s mark to expire');
});

test('LiveChat\'s "inactivity" wording is read as a re-assigned chat and gets the re-assign reply', async () => {
  for (const text of ['Chat transferred due to inactivity', 'Transferred to R.Roxanne because of R.Amy\'s inactivity', 'The chat was reassigned after agent inactivity']) {
    assert.equal(core.classifyArrival({ thread: { events: [sys(text)] } }).kind, 'reassigned', text);
    const h = pollChat([sys(text)]);
    await h.greeter.tick();
    assert.equal(h.sends()[0].body.event.text, 'Connection issue, I am with you now', text);
    assert.match(h.greeter.readLog()[0].msg, /Re-assigned chat/);
  }
});

test('every wording I could think of for "LiveChat moved the chat because the agent was gone" is read as re-assigned', () => {
  const kind = (text, type) => core.classifyArrival({ thread: { events: [sys(text, type)] } }).kind;
  const reassigned = [
    'Chat transferred due to inactivity', 'Chat transferred to R.Roxanne because R.Amy was inactive', 'Transferred after 5 minutes of agent inactivity',
    'Chat transferred: agent idle', 'Transferred because the agent was idling', 'Chat transferred after a timeout', 'Chat transferred, agent timed out', 'Transferred (time-out)',
    'Transferred because of no response from the agent', 'Chat transferred: no reply', 'Chat transferred as there was no answer', 'Chat transferred, no activity from agent',
    'Transferred: the agent did not respond', 'Transferred because agent didn\'t reply', 'Transferred, agent is not responding', 'Transferred from an unresponsive agent', 'Chat left unanswered and transferred',
    'Transferred because R.Amy is away', 'Transferred, agent AFK', 'Transferred, agent absent', 'Transferred because R.Amy went offline', 'Transferred: agent off-line',
    'Transferred because R.Amy disconnected', 'Chat transferred because the agent lost connection', 'Transferred due to a connection issue', 'Transferred, the agent dropped',
    'Transferred because R.Amy is unavailable', 'Transferred, agent not available', 'Transferred, agent unreachable', 'Transferred: agent is not accepting chats',
    'Transferred because R.Amy logged out', 'Transferred, agent signed out', 'Transferred after agent logout', 'Transferred: agent logged off',
    'Chat was automatically transferred', 'Auto-transfer to R.Roxanne', 'Chat reassigned to R.Roxanne', 'Chat re-assigned', 'Chat rerouted to another agent',
    'Chat assigned to R.Roxanne because R.Amy lost connection', 'Chat routed to R.Roxanne after agent inactivity', 'Chat passed to R.Roxanne, previous agent offline', 'R.Roxanne took over, agent disconnected',
  ];
  for (const text of reassigned) assert.equal(kind(text), 'reassigned', text);
  for (const type of ['routing.assigned_inactive', 'transfer_inactive', 'routing.reassigned', 'transfer.connection_lost', 'routing.assigned_other_agent_offline']) assert.equal(kind('', type), 'reassigned', type);
});

test('a transfer made by a person, in any wording, is read as transferred', () => {
  const kind = (text, type) => core.classifyArrival({ thread: { events: [sys(text, type)] } }).kind;
  for (const text of ['R.Amy transferred the chat to R.Roxanne', 'Chat transferred to Priority Support', 'Transferred from group VIP to group VVIP', 'R.Amy passed the chat to R.Roxanne', 'Chat moved to VVIP Support', 'Chat handed over by R.Amy', 'R.Roxanne took over the chat', 'Chat forwarded to R.Roxanne', 'Supervisor transferred the chat']) {
    assert.equal(kind(text), 'transferred', text);
  }
  for (const type of ['manual_transfer', 'chat_transferred', 'transfer']) assert.equal(kind('', type), 'transferred', type);
});

test('ordinary lines on a normal chat are not mistaken for a transfer or re-assign', () => {
  const kind = (text, type) => core.classifyArrival({ thread: { events: [sys(text, type)] } }).kind;
  for (const text of ['Chat started', 'Chat assigned to R.Evelyn', 'Chat is idle due to 5 minutes of inactivity', 'Customer went offline', 'Customer is away', 'Customer lost connection', 'Customer left the chat', 'R.Evelyn joined the chat', 'Chat rated good', 'Customer did not respond', 'Queue: no agents available']) {
    assert.equal(kind(text), '', text);
  }
  for (const type of ['routing.assigned', 'routing.idle', 'customer_banned', 'rating.chat_rated']) assert.equal(kind('', type), '', type);
});

// LiveChat reloads the widget often (for example when the agent clicks a chat). A page killed at any point of a greeting
// must not keep the reloaded widget from greeting that chat.
const killedPage = async ({ during, pagehide }) => {
  const shared = memoryStorage();
  let reached;
  const atPoint = new Promise((resolve) => { reached = resolve; });
  const never = new Promise(() => {});
  let reads = 0;
  const page1 = harness({ settings: LIVE, chats: () => [summary({ createdAt: NOW })], local: shared, tabId: 'page-1',
    chatDetail: () => { reads += 1; return detail()(); },
    onSleep: (ms) => { if ((during === 'first-read' && ms === 50) || (during === 'delay' && reads === 1)) { reached(); return never; } return undefined; } });
  page1.greeter.tick();
  await atPoint;
  if (pagehide) page1.greeter.shutdown();
  const page2 = harness({ chats: () => [summary()], chatDetail: detail(), local: shared, tabId: 'page-2' });
  return { page1, page2 };
};

for (const during of ['first-read', 'delay']) {
  test(`widget reloaded in the middle of a greeting (${during}): the reloaded widget greets the chat at once`, async () => {
    const { page1, page2 } = await killedPage({ during, pagehide: true });
    assert.deepEqual([...await page2.greeter.tick()], ['greeted']);
    assert.equal(page1.sends().length + page2.sends().length, 1);
  });

  test(`widget killed without any notice in the middle of a greeting (${during}): greeted within 10 s, also with the live connection on`, async () => {
    const { page1, page2 } = await killedPage({ during, pagehide: false });
    for (let second = 0; second <= 10 && !page2.sends().length; second += 1) {
      await page2.greeter.tick();
      if (page2.sockets.length === 1 && page2.greeter.liveState() !== 'live') page2.sockets[0].login();
      page2.advance(1000);
    }
    assert.equal(page1.sends().length + page2.sends().length, 1);
  });
}

test('a page that lost its chat to another one while waiting does not send as well', async () => {
  const shared = memoryStorage();
  const a = harness({ settings: LIVE, chats: () => [summary()], chatDetail: detail(), local: shared, tabId: 'page-1', random: () => 0.5,
    onSleep: (ms) => { if (ms === 300) shared.setItem('ca-autogreet-claim:T1', JSON.stringify({ owner: 'page-2', at: NOW + 60_000 })); } });
  assert.deepEqual([...await a.greeter.tick()], ['claimed-elsewhere']);
  assert.equal(a.sends().length, 0);
});

test('reloaded while the greeting itself is being sent: the mark stays for a moment, then the chat is read again and not greeted twice', async () => {
  const shared = memoryStorage();
  const events = [];
  const page1 = harness({ settings: LIVE, chats: () => [summary()], local: shared, tabId: 'page-1',
    chatDetail: detail(events), sendHangs: true });
  page1.greeter.tick();
  while (!page1.sends().length) await new Promise((resolve) => setImmediate(resolve));
  page1.greeter.shutdown();
  assert.ok(shared.getItem('ca-autogreet-claim:T1'), 'still marked: the message may be on its way');
  events.push({ type: 'message', author_id: ME, custom_id: page1.sends()[0].body.event.custom_id });
  const page2 = harness({ chats: () => [summary()], chatDetail: detail(events), local: shared, tabId: 'page-2' });
  assert.deepEqual([...await page2.greeter.tick()], ['claimed-elsewhere']);
  for (let i = 0; i < 12; i += 1) { page2.advance(1000); await page2.greeter.tick(); }
  assert.equal(page2.sends().length, 0);
  assert.match(page2.greeter.readLog().map((e) => e.msg).join('\n'), /Skipped C1: you already replied/);
});
