// Auto greeting: an identity without an email, a reload in the middle of a send, a nudge while the live connection is
// on, and the customer's first message arriving while the chat is being read. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../auto-greet.js', import.meta.url), 'utf8');
const context = { __AUTO_GREET_NO_BOOT: true, Date, JSON, Math, Number, String, Set, Map, Promise, Object, Array, Error };
context.globalThis = context;
vm.runInContext(source, vm.createContext(context));
const core = context.AutoGreetCore;

const ME = 'agent.one@example.test';
const NOW = Date.parse('2026-12-19T08:00:00Z');
const SETTINGS = { enabled: true, messageNew: 'Hi' };

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (k) => (values.has(k) ? values.get(k) : null), setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
}

const summary = () => ({
  id: 'C1',
  users: [{ id: 'cust-1', type: 'customer' }, { id: ME, type: 'agent', present: true }],
  last_thread_summary: { id: 'T1', created_at: new Date(NOW - 5000).toISOString(), active: true },
});
const chatWith = (events) => ({ users: [{ id: 'cust-1', type: 'customer', statistics: { chats_count: 1 } }, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true, events } });
const customerMessage = { type: 'message', author_id: 'cust-1', text: 'hello' };

function harness({ identity = () => ({ ok: true, login: 'uuid-1', email: ME, organizationId: 'org-1' }), chatDetail = () => chatWith([customerMessage]), local = memoryStorage(), tabId = 'tab-A' } = {}) {
  let time = NOW;
  const sockets = [];
  class FakeSocket {
    constructor() { this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { }
    login() { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ action: 'login', type: 'response', success: true, payload: {} }) }); }
    push(action, payload) { this.onmessage?.({ data: JSON.stringify({ action, type: 'push', payload }) }); }
  }
  const calls = [];
  const session = memoryStorage({
    'rc-livechat-account': 'lc1',
    'ca-livechat-agent-token:lc1': 'agent-token',
    'ca-livechat-agent-token-expiry:lc1': String(NOW + 3600_000),
  });
  const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data });
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    if (url === '/livechat-agent-identity') { calls.push({ action: 'identity' }); return json(identity()); }
    if (url === '/auto-greet-settings') return json({ ok: true, login: 'uuid-1', stored: true, settings: SETTINGS, at: 1 });
    const action = String(url).split('/').pop();
    calls.push({ action, body });
    if (action === 'list_chats') return json({ chats_summary: [summary()] });
    if (action === 'get_chat') { const data = chatDetail(sockets); return data?.status ? { ok: false, status: data.status, text: async () => JSON.stringify({ error: { message: 'unauthorized' } }) } : json(data); }
    if (action === 'send_event') return json({ event_id: 'E1' });
    throw new Error(`unexpected ${url}`);
  };
  const greeter = core.createAutoGreeter({
    fetch, localStorage: local, sessionStorage: session, now: () => time, random: () => 0, tabId, WebSocket: FakeSocket,
    sleep: async (ms) => { time += ms; }, setTimer: () => { },
  });
  const count = (action) => calls.filter((c) => c.action === action).length;
  return { greeter, local, sockets, count, advance: (ms) => { time += ms; } };
}

test('an identity without the email is not kept: nothing is listed, it is asked again after 30 s, and then chats are greeted', async () => {
  let email = '';
  const h = harness({ identity: () => ({ ok: true, login: 'uuid-1', email, organizationId: 'org-1' }) });
  await h.greeter.tick();
  await h.greeter.tick();
  assert.deepEqual([h.count('identity'), h.count('list_chats'), h.count('send_event')], [1, 0, 0]);
  assert.match(h.greeter.readLog()[0].msg, /did not give your email/);
  email = ME;
  h.advance(30_001);
  await h.greeter.tick();
  assert.deepEqual([h.count('identity'), h.count('send_event')], [2, 1]);
});

test('a greeting sent by a page of this browser that was reloaded mid-send is not taken for another computer', async () => {
  const ids = new Set(['uuid-1', ME]);
  const greeted = () => chatWith([customerMessage, { type: 'message', author_id: ME, custom_id: core.greetIdFor('T1', ids) }]);
  const reloaded = harness({ chatDetail: greeted, local: memoryStorage({ 'ca-autogreet-claim:T1': JSON.stringify({ owner: 'tab-gone', at: NOW - 9000 }) }) });
  await reloaded.greeter.tick();
  assert.equal(reloaded.count('send_event'), 0);
  assert.equal(reloaded.local.getItem('ca-autogreet-yield'), null, 'no 1.8 s extra wait for the next two hours');

  const otherComputer = harness({ chatDetail: greeted });
  await otherComputer.greeter.tick();
  assert.equal(otherComputer.count('send_event'), 0);
  assert.notEqual(otherComputer.local.getItem('ca-autogreet-yield'), null, 'a greeting no page of this browser sent still makes this one wait');
});

test('while the live connection is on, a nudge checks the chat list at once, at most once a second', async () => {
  const h = harness({ chatDetail: () => chatWith([customerMessage, { type: 'message', author_id: ME, text: 'mine' }]) });
  await h.greeter.tick();
  h.sockets[0].login();
  await h.greeter.tick();
  const before = h.count('list_chats');
  h.advance(2000);
  await h.greeter.tick();
  assert.equal(h.count('list_chats'), before, 'live: the list is only a backup, every 15 s');
  await h.greeter.nudge();
  assert.equal(h.count('list_chats'), before + 1);
  await h.greeter.nudge();
  assert.equal(h.count('list_chats'), before + 1, 'a second nudge in the same second does not list again');
  h.advance(1000);
  await h.greeter.nudge();
  assert.equal(h.count('list_chats'), before + 2);
});

test("the customer's first message arriving while the chat is being read is read again at once and greeted", async () => {
  let reads = -1;
  const h = harness({
    chatDetail: (sockets) => {
      // Until the new chat is pushed, the one in the chat list is a chat this agent already answered.
      if (reads < 0) return chatWith([customerMessage, { type: 'message', author_id: ME, text: 'mine' }]);
      reads += 1;
      if (reads > 1) return chatWith([customerMessage]);
      sockets[0].push('incoming_event', { chat_id: 'C2', thread_id: 'T2', event: { type: 'message', author_id: 'cust-1' } });
      return chatWith([]);
    },
  });
  await h.greeter.tick();
  h.sockets[0].login();
  await h.greeter.tick();
  const listsBefore = h.count('list_chats');
  assert.equal(h.count('send_event'), 0);
  reads = 0;
  h.sockets[0].push('incoming_chat', { chat: { id: 'C2', users: [{ id: ME, type: 'agent', present: true }], thread: { id: 'T2' } } });
  await h.greeter.pushesDone();
  assert.equal(h.count('send_event'), 1);
  assert.equal(reads, 3, 'the first read, the read straight after it, and the usual one before sending');
  assert.equal(h.count('list_chats'), listsBefore, 'no chat-list check was needed in between');
});

test('an expired LiveChat login does not write a chat off: it is greeted once LiveChat answers again', async () => {
  let expired = true;
  const h = harness({ chatDetail: () => (expired ? { status: 401 } : chatWith([customerMessage])) });
  for (let i = 0; i < 6; i += 1) { await h.greeter.tick(); h.advance(5001); }
  assert.equal(h.count('send_event'), 0);
  assert.equal(h.greeter.readLog().filter((item) => /login expired/i.test(item.msg)).length, 1, 'said once, not at every try');
  expired = false;
  await h.greeter.tick();
  assert.equal(h.count('send_event'), 1, 'more than three refusals earlier, and still greeted');
});

test('a failed identity check is tried again after 2 s, not 30 s', async () => {
  let ok = false;
  const h = harness({ identity: () => (ok ? { ok: true, login: 'uuid-1', email: ME, organizationId: 'org-1' } : { ok: false, temporary: true, error: 'busy' }) });
  await h.greeter.tick();
  ok = true;
  h.advance(1999);
  await h.greeter.tick();
  assert.equal(h.count('identity'), 1);
  h.advance(2);
  await h.greeter.tick();
  assert.deepEqual([h.count('identity'), h.count('send_event')], [2, 1]);
});
