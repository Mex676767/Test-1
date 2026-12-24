// Auto greeting settings live on the server: nothing about them stays in the browser (agents use incognito). Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../auto-greet.js', import.meta.url), 'utf8');
const context = vm.createContext({ __AUTO_GREET_NO_BOOT: true });
vm.runInContext(source, context);
const core = context.AutoGreetCore;
const ME = 'me@example.test';
const NOW = Date.parse('2026-12-24T08:00:00Z');
const SAVED = { enabled: true, messageNew: 'Hi new', messageReturning: 'Welcome back', replyTransferred: 'T', replyReassigned: 'R' };
const plain = (value) => JSON.parse(JSON.stringify(value));

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (k) => (values.has(k) ? values.get(k) : null), setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
}

function page({ withChat = false, server = { record: null, down: false }, connected = true, local = storage(), refuseActive = false, limited = () => false, channel } = {}) {
  let time = NOW;
  const calls = [];
  const session = storage();
  const connect = (token = 'tok') => {
    session.setItem('ca-livechat-selected-account', 'lc1');
    session.setItem('ca-livechat-agent-token:lc1', token);
    session.setItem('ca-livechat-agent-token-expiry:lc1', String(NOW + 8 * 3600_000));
  };
  if (connected) connect();
  const json = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data), json: async () => data });
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const action = url.split('/').pop();
    calls.push({ action, body });
    if (action === 'auto-greet-settings') {
      if (server.down) return json({ ok: false, error: 'server down' }, 503);
      if (body.op === 'put') server.record = { settings: body.settings, at: (server.record?.at || 0) + 10 };
      return json({ ok: true, login: 'uuid-1', stored: Boolean(server.record), settings: server.record?.settings || {}, at: server.record?.at || 0 });
    }
    if (action === 'livechat-agent-identity') return json({ ok: true, login: 'uuid-1', email: ME });
    if (action !== 'livechat-agent-identity' && limited(action)) return json({ error: { type: 'too_many_requests', message: 'Too many requests' } }, 400);
    if (action === 'get_chat') return json({ users: [{ id: 'cust', type: 'customer' }, { id: ME, type: 'agent' }], thread: { id: 'T1', active: true, events: [{ type: 'message', author_id: 'cust', text: 'hi' }] } });
    if (action === 'send_event') return json({ event_id: 'E1' });
    if (action === 'list_chats' && withChat) return json({ chats_summary: [{ id: 'C1', users: [{ id: 'cust', type: 'customer' }, { id: ME, type: 'agent', present: true }], last_thread_summary: { id: 'T1', active: true, created_at: new Date(NOW).toISOString() } }] });
    if (action === 'list_chats') return refuseActive && 'active' in (body.filters || {}) ? json({ error: { type: 'validation', message: 'bad filter' } }, 400) : json({ chats_summary: [] });
    throw new Error(action);
  };
  const greeter = core.createAutoGreeter({ fetch, localStorage: local, sessionStorage: session, now: () => time, random: () => 0, setTimer: () => { }, sleep: async () => { }, channel });
  return { greeter, calls, local, session, server, connect, advance: (ms) => { time += ms; }, asked: (op) => calls.filter((c) => c.body.op === op).length };
}

test('a new incognito window: "not connected" first, and the saved greetings by themselves once LiveChat is connected', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 } }, connected: false });
  await p.greeter.tick();
  assert.equal(p.greeter.settingsState(), 'no-login');
  const refused = await p.greeter.saveSettings({ messageNew: 'typed too early' });
  assert.deepEqual(plain(refused), { ok: false, error: 'Connect LiveChat first.' }, 'nothing is saved to a place it cannot be found again');
  let told = 0;
  p.greeter.onSettings(() => { told += 1; });
  p.connect();
  await p.greeter.tick();
  assert.equal(p.greeter.settingsState(), 'ready');
  assert.ok(told > 0, 'the button and the open panel are repainted');
  const got = p.greeter.getSettings();
  for (const [key, value] of Object.entries(SAVED)) assert.equal(got[key], value);
});

test('saving goes to the server and leaves no copy of the settings in the browser', async () => {
  const p = page();
  await p.greeter.tick();
  assert.deepEqual(plain(await p.greeter.saveSettings({ messageNew: 'Hello boss' })), { ok: true });
  assert.deepEqual(plain(await p.greeter.saveSettings({ enabled: true })), { ok: true });
  assert.equal(p.server.record.settings.messageNew, 'Hello boss');
  assert.equal(p.server.record.settings.enabled, true);
  assert.ok(![...p.local.values.entries(), ...p.session.values.entries()].flat().some((text) => /Hello boss|autogreet-settings/.test(text)));
  const other = page({ server: p.server });
  await other.greeter.tick();
  assert.equal(other.greeter.getSettings().messageNew, 'Hello boss');
});

test('two saves in a row both arrive', async () => {
  const p = page();
  await p.greeter.tick();
  await Promise.all([p.greeter.saveSettings({ messageNew: 'one' }), p.greeter.saveSettings({ messageReturning: 'two' })]);
  assert.deepEqual([p.server.record.settings.messageNew, p.server.record.settings.messageReturning], ['one', 'two']);
});

test('a save the server did not take is reported and taken back; switching off holds on this page anyway', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 } } });
  await p.greeter.tick();
  p.server.down = true;
  assert.deepEqual(plain(await p.greeter.saveSettings({ messageNew: 'lost' })), { ok: false, error: 'server down' });
  assert.equal(p.greeter.getSettings().messageNew, 'Hi new');
  assert.equal((await p.greeter.saveSettings({ enabled: false })).ok, false);
  assert.equal(p.greeter.getSettings().enabled, false);
});

test('greetings kept in the browser before this change are carried to the server once, then removed', async () => {
  const local = storage({ 'ca-autogreet-settings:lc1': JSON.stringify(SAVED), 'ca-autogreet-settings:default': JSON.stringify({ messageNew: 'typed before connecting' }) });
  const p = page({ local });
  await p.greeter.tick();
  await p.greeter.saveSettings({});
  assert.equal(p.server.record.settings.messageNew, 'Hi new');
  assert.equal(p.greeter.getSettings().enabled, true);
  assert.ok(![...local.values.keys()].some((key) => key.startsWith('ca-autogreet-settings')));

  const older = storage({ 'ca-autogreet-settings:lc1': JSON.stringify({ messageNew: 'old text' }) });
  const q = page({ local: older, server: { record: { settings: SAVED, at: 5 } } });
  await q.greeter.tick();
  assert.equal(q.greeter.getSettings().messageNew, 'Hi new', 'what the server has always wins');
  assert.equal(q.asked('put'), 0);
});

test('the server not answering: said in the log, tried again after 1, 2, 4 s, nothing greeted with blank settings', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 }, down: true } });
  await p.greeter.tick(); await p.greeter.tick();
  assert.deepEqual([p.asked('get'), p.greeter.settingsState()], [1, 'error']);
  assert.match(p.greeter.readLog()[0].msg, /Could not load your greetings \(server down\)/);
  p.server.down = false;
  p.advance(1000); await p.greeter.tick();
  assert.equal(p.greeter.settingsState(), 'ready');
});

test('a change made on another computer arrives within 5 minutes, and a failed refresh keeps what is there', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 } } });
  await p.greeter.tick();
  p.server.record = { settings: { ...SAVED, enabled: false }, at: 50 };
  p.advance(5 * 60_000); await p.greeter.tick(); await p.greeter.refreshSettings();
  assert.equal(p.greeter.getSettings().enabled, false);
  p.server.down = true;
  await p.greeter.refreshSettings();
  assert.equal(p.greeter.settingsState(), 'ready');
  p.server.down = false; p.server.record = { settings: SAVED, at: 20 };
  await p.greeter.refreshSettings();
  assert.equal(p.greeter.getSettings().enabled, false, 'an older answer never undoes a newer one');
});

test('another agent connecting in the same window never uses the previous agent\'s greetings', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 } } });
  await p.greeter.tick();
  p.connect('tok-other');
  assert.equal(p.greeter.settingsState(), 'loading');
  p.server.record = { settings: { ...SAVED, messageNew: 'other agent' }, at: 2 };
  await p.greeter.tick();
  assert.equal(p.greeter.getSettings().messageNew, 'other agent');
});

test('switching off in one tab counts in the other tabs at once', async () => {
  const server = { record: { settings: SAVED, at: 5 } };
  const a = { postMessage: (data) => b.onmessage({ data: plain(data) }) };
  const b = {};
  const one = page({ server, channel: a });
  const two = page({ server, channel: b });
  await one.greeter.tick(); await two.greeter.tick();
  await one.greeter.saveSettings({ enabled: false });
  assert.equal(two.greeter.getSettings().enabled, false);
});

test('only open chats are asked for; should LiveChat ever refuse that filter, all chats are listed instead', async () => {
  const p = page({ server: { record: { settings: SAVED, at: 5 } } });
  await p.greeter.tick();
  assert.equal(p.calls.find((c) => c.action === 'list_chats').body.filters.active, true);
  const q = page({ server: { record: { settings: SAVED, at: 5 } }, refuseActive: true });
  await q.greeter.tick(); q.advance(1000); await q.greeter.tick();
  assert.deepEqual(q.calls.filter((c) => c.action === 'list_chats').map((c) => 'active' in c.body.filters), [true, false, false]);
});

// LiveChat's docs name the error (too_many_requests) but give no status number for it.
test('the request limit is recognised by its name, whatever status comes with it: a pause, no chat given up, the open-chats filter kept', async () => {
  let limitedAction = 'list_chats';
  const p = page({ withChat: true, server: { record: { settings: SAVED, at: 5 } }, limited: (action) => action === limitedAction });
  const count = (action) => p.calls.filter((c) => c.action === action).length;
  await p.greeter.tick();
  assert.equal(count('list_chats'), 1, 'not asked again at once without the filter');
  assert.match(p.greeter.readLog()[0].msg, /limiting requests/);
  limitedAction = 'get_chat';
  for (let i = 0; i < 5; i += 1) { p.advance(10_000); await p.greeter.tick(); }
  assert.equal(count('send_event'), 0);
  limitedAction = '';
  p.advance(10_000); await p.greeter.tick();
  assert.equal(count('send_event'), 1, 'refused five times for the limit, and still greeted');
  assert.ok(p.calls.filter((c) => c.action === 'list_chats').every((c) => c.body.filters.active === true));
});
