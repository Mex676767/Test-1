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
  assert.deepEqual([...core.pickCandidates(chats, ids, NOW)].map((c) => c.chatId), ['mine', 'old-thread', 'transferred', 'customer-wrote']);
});

test('only my own message or my own greeting counts as answered; a colleague, bot or customer does not', () => {
  const ids = new Set([ME]);
  const users = [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent' }];
  const withEvents = (events) => ({ users, thread: { events } });
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'cust-1' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'b0t1d' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'system_message', author_id: 'system' }]), 'T1', ids), false);
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'other@example.test' }]), 'T1', ids), false, 'the agent who transferred the chat');
  assert.equal(core.threadAnswered(withEvents([{ type: 'message', author_id: 'Agent.One@Example.test' }]), 'T1', ids), true);
  const greeted = (customId) => core.threadAnswered(withEvents([{ type: 'message', author_id: 'other@example.test', custom_id: customId }]), 'T1', ids);
  assert.equal(greeted(core.greetIdFor('T1', ids)), true, 'my own greeting');
  assert.equal(greeted(core.greetIdFor('T1', new Set(['other@example.test']))), false, "another agent's auto greeting before the transfer");
});

test('settings default to off and the delay is fixed at 3 seconds', () => {
  assert.deepEqual({ ...core.normalizeSettings(null) }, { enabled: false, messageNew: '', messageReturning: '', delayMs: 3000 });
  assert.equal(core.SEND_DELAY_MS, 3000);
  for (const saved of [0, 500, 10000, -5, 'x']) {
    assert.equal(core.normalizeSettings({ delayMs: saved }).delayMs, 3000, 'the delay is 3 s for everyone, whatever an old slider saved');
  }
  assert.equal(core.normalizeSettings({ enabled: 'yes' }).enabled, false);
});

function harness({ settings, chats, chatDetail, sendFails = 0, identity = { ok: true, login: 'uuid-1', email: ME }, local, tabId = 'tab-A' } = {}) {
  let time = NOW;
  const timers = [];
  const calls = [];
  let failuresLeft = sendFails;
  local ||= memoryStorage();
  if (settings) local.setItem('ca-autogreet-settings:lc1', JSON.stringify(settings));
  const session = memoryStorage({
    'rc-livechat-account': 'lc1',
    'ca-livechat-agent-token:lc1': 'agent-token',
    'ca-livechat-agent-token-expiry:lc1': String(NOW + 3600_000),
  });
  const json = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data), json: async () => data });
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    if (url === '/livechat-agent-identity') { calls.push({ action: 'identity', body }); return json(identity); }
    const action = String(url).split('/').pop();
    calls.push({ action, body, auth: init.headers?.Authorization, at: time });
    if (action === 'list_chats') return json({ chats_summary: chats() });
    if (action === 'get_chat') return json(chatDetail(body));
    if (action === 'send_event') {
      if (failuresLeft > 0) { failuresLeft -= 1; return json({ error: { type: 'internal', message: 'boom' } }, 500); }
      return json({ event_id: 'E1' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const greeter = core.createAutoGreeter({
    fetch, localStorage: local, sessionStorage: session, now: () => time, random: () => 0, tabId,
    sleep: async (ms) => { time += ms; }, setTimer: (fn, ms) => { timers.push({ fn, ms }); },
  });
  return { greeter, calls, local, timers, advance: (ms) => { time += ms; }, sends: () => calls.filter((c) => c.action === 'send_event') };
}

const detail = (events = [], customer = { id: 'cust-1', type: 'customer', name: 'Ali', statistics: { visits_count: 3 } }, { agentOpened = false } = {}) =>
  () => ({ users: [customer, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true,
    events: agentOpened ? events : [{ type: 'message', author_id: 'cust-1', text: 'hello' }, ...events] } });

test('does nothing while disabled', async () => {
  const h = harness({ settings: { enabled: false, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.calls.length, 0);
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
    assert.equal(h.sends().length, 0);
    assert.equal(h.calls.filter((c) => c.action === 'get_chat').length, 1, 'it is not checked again');
    assert.equal(h.greeter.readLog().filter((e) => /opened by an agent/.test(e.msg)).length, 1);
  }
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

test('a new chat waits for the Send Delay counted from when the chat started', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 0 }, chats: () => [summary({ createdAt: NOW })], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.sends().length, 0, 'a saved delay of 0 does not make it instant');
  assert.equal(h.greeter.nextDueIn(), 3000, 'it knows exactly when to wake up');
  h.advance(2000); await h.greeter.tick();
  assert.equal(h.sends().length, 0);
  assert.equal(h.greeter.nextDueIn(), 1000);
  h.advance(1000); await h.greeter.tick();
  assert.equal(h.sends().length, 1);
  assert.equal(h.greeter.nextDueIn(), 0, 'nothing left waiting');
});

test('a waiting greeting is prepared just before its delay ends and sent exactly when it ends', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 }, chats: () => [summary({ createdAt: NOW })], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.timers.length, 1, 'one preparation is scheduled');
  assert.equal(h.timers[0].ms, 3000 - core.PREPARE_LEAD_MS);
  await h.greeter.tick();
  assert.equal(h.timers.length, 1, 'a later poll does not schedule it again');
  h.advance(h.timers[0].ms);
  assert.equal(await h.timers[0].fn(), 'greeted');
  const read = h.calls.find((c) => c.action === 'get_chat');
  assert.ok(read.at < NOW + 3000, 'the chat is read before the delay ends');
  assert.equal(h.sends().length, 1);
  assert.equal(h.sends()[0].at, NOW + 3000, 'the send goes out at the moment the delay ends, not after another round of checks');
  await h.greeter.tick();
  assert.equal(h.sends().length, 1, 'the next poll does not send again');
});

test('the prepared greeting is dropped if I reply myself, or switch auto greeting off, during the delay', async () => {
  let replied = false;
  const mine = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 }, chats: () => [summary({ createdAt: NOW })],
    chatDetail: () => detail(replied ? [{ type: 'message', author_id: ME }] : [])() });
  await mine.greeter.tick();
  replied = true;
  mine.advance(mine.timers[0].ms);
  assert.equal(await mine.timers[0].fn(), 'answered');
  assert.equal(mine.sends().length, 0);

  const off = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 }, chats: () => [summary({ createdAt: NOW })], chatDetail: detail() });
  await off.greeter.tick();
  off.greeter.saveSettings({ enabled: false }, 'lc1');
  off.advance(off.timers[0].ms);
  assert.equal(await off.timers[0].fn(), 'disabled');
  assert.equal(off.sends().length, 0);
});

test('a poll that lands while a prepared greeting is waiting to send does not send a second one', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 }, chats: () => [summary({ createdAt: NOW })], chatDetail: detail() });
  await h.greeter.tick();
  h.advance(3000);
  const [prepared, polled] = await Promise.all([h.timers[0].fn(), h.greeter.tick()]);
  assert.equal(prepared, 'greeted');
  assert.ok([...polled].every((result) => result === 'in-flight'), 'the poll never greets it itself');
  assert.equal(h.sends().length, 1);
});

test('time lost to a widget reload counts toward the delay: a chat already older than the delay is greeted at once', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 }, chats: () => [summary({ createdAt: NOW - 4000 })], chatDetail: detail() });
  assert.deepEqual([...await h.greeter.tick()], ['greeted']);
});

test('a transferred chat counts the delay from the transfer time, so a slow widget reload does not add to it', async () => {
  const old = NOW - 2 * 3600_000;
  // Transferred 12 s ago, the widget only sees it now: the 3 s delay has long passed, greet at once.
  const late = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 },
    chats: () => [summary({ createdAt: old, transferredAt: NOW - 12_000, lastMessageBy: 'elena@example.test' })], chatDetail: detail() });
  assert.deepEqual([...await late.greeter.tick()], ['greeted']);
  // Transferred 1 s ago: 2 s of the delay are left.
  const soon = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 },
    chats: () => [summary({ createdAt: old, transferredAt: NOW - 1000, lastMessageBy: 'elena@example.test' })], chatDetail: detail() });
  await soon.greeter.tick();
  assert.equal(soon.sends().length, 0);
  assert.equal(soon.greeter.nextDueIn(), 2000);
  soon.advance(2000); await soon.greeter.tick();
  assert.equal(soon.sends().length, 1);
});

test('without a transfer time, a chat in an old conversation waits the delay from when the widget first sees it', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi', delayMs: 3000 },
    chats: () => [summary({ createdAt: NOW - 2 * 3600_000, lastMessageBy: 'ursula@example.test' })], chatDetail: detail() });
  await h.greeter.tick();
  assert.equal(h.sends().length, 0);
  h.advance(3000); await h.greeter.tick();
  assert.equal(h.sends().length, 1);
});

test('retries a failed send, and the custom_id check stops a duplicate if the first one landed', async () => {
  let delivered = false;
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], sendFails: 1,
    chatDetail: () => detail(delivered ? [{ type: 'message', author_id: ME, custom_id: 'frt-T1' }] : [])() });
  assert.deepEqual([...await h.greeter.tick()], ['failed']);
  delivered = true;
  assert.deepEqual([...await h.greeter.tick()], ['answered']);
  assert.equal(h.sends().length, 1);
});

test('gives up on a chat after three failed sends', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail(), sendFails: 99 });
  for (let i = 0; i < 5; i += 1) await h.greeter.tick();
  assert.equal(h.sends().length, 3);
});

test('without a LiveChat token it only logs once and calls nothing', async () => {
  const h = harness({ settings: { enabled: true, messageNew: 'Hi' }, chats: () => [summary()], chatDetail: detail() });
  const session = memoryStorage({ 'rc-livechat-account': 'lc1' });
  const greeter = core.createAutoGreeter({ fetch: async () => { throw new Error('should not fetch'); }, localStorage: h.local, sessionStorage: session, now: () => NOW });
  await greeter.tick(); await greeter.tick();
  assert.equal(greeter.readLog().filter((e) => /not connected/.test(e.msg)).length, 1);
});
