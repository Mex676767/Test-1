// Pinned tickets kept on the server (shared between LiveChat accounts and browsers), with "this browser only" as a
// setting; and the silent renewal of the LiveChat login. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { loginCode } from './login-code.mjs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = name => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function storage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: key => (items.has(key) ? items.get(key) : null), setItem: (key, value) => items.set(key, String(value)), removeItem: key => items.delete(key) };
}

function pinWorld({ local = storage(), server = { pins: [], at: 0 }, account = 'lc1', agent = '96 Mexha', fail = false } = {}) {
  const calls = [];
  const rendered = [];
  const context = vm.createContext({
    state: { chat: {} }, JSON, Date, Number, String, Object, Array, Boolean, Set, Map, Promise,
    localStorage: local, selectedAgent: agent, currentLiveChatAccount: account, liveChatAgentTokens: () => ({ lc1: 'token-1', lc2: 'token-2' }),
    ticketPinUndo: null, ticketPinUndoTimer: null, setTimeout: () => 0, clearTimeout: () => {},
    renderTicketSlot: id => rendered.push(id), ticketActiveList: () => ({ tickets: [] }),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, ...body });
      if (fail) throw new Error('offline');
      if (body.op === 'put') {
        if (server.at > body.at) return { json: async () => ({ ok: true, stale: true, ...server }) };
        server.pins = body.pins; server.at = body.at;
      }
      return { json: async () => ({ ok: true, pins: server.pins, at: server.at }) };
    },
  });
  vm.runInContext(['ticketPinShared', 'ticketPinKey', 'ticketPinLoad', 'ticketPinSave', 'ticketPinCall', 'ticketPinAdopt', 'ticketPinPush', 'ticketPinSync', 'ticketPinSnapshot', 'ticketPinFind', 'toggleTicketPin', 'undoTicketUnpin'].map(fn).join('\n'), context);
  return { context, calls, rendered, server, local, run: code => vm.runInContext(code, context) };
}

test('a pin is sent to the server as the signed-in agent, and the other LiveChat account of the same agent gets it', async () => {
  const server = { pins: [], at: 0 };
  const local = storage();
  const one = pinWorld({ server, local, account: 'lc1' });
  assert.equal(one.run('toggleTicketPin("chat", "TK-1")'), 'pinned');
  await settle();
  const put = one.calls.find(call => call.op === 'put');
  assert.deepEqual([put.url, put.accountKey, put.agentToken, put.pins.map(pin => pin.ref)], ['/ticket-pins', 'lc1', 'token-1', ['TK-1']]);
  assert.deepEqual(server.pins.map(pin => pin.ref), ['TK-1']);

  // Another browser, signed in to the other LiveChat account as the same agent.
  const two = pinWorld({ server, local: storage(), account: 'lc2' });
  two.run('ticketPinSync()');
  await settle();
  assert.equal(two.calls[0].accountKey, 'lc2');
  assert.deepEqual(JSON.parse(JSON.stringify(two.run('ticketPinLoad().pins.map(pin => pin.ref)'))), ['TK-1']);
  assert.deepEqual(two.rendered, ['chat'], 'the open ticket view is drawn again with the pin');

  // Unpinned there, gone here at the next look.
  assert.equal(two.run('toggleTicketPin("chat", "TK-1")'), 'unpinned');
  await settle();
  one.run('ticketPinSync.at = 0; ticketPinSync()');
  await settle();
  assert.equal(one.run('ticketPinLoad().pins.length'), 0);
});

test('the server is asked at most once a minute, and a pin that could not be sent is sent at the next look', async () => {
  const w = pinWorld({ fail: true });
  w.run('toggleTicketPin("chat", "TK-1")');
  await settle();
  assert.equal(w.server.at, 0, 'the server never got it');
  assert.equal(w.run('ticketPinLoad().pins.length'), 1, 'it is kept in the browser meanwhile');
  const offline = pinWorld({ server: w.server, local: w.local });
  offline.run('ticketPinSync(); ticketPinSync(); ticketPinSync()');
  await settle();
  assert.equal(offline.calls.filter(call => call.op === 'get').length, 1);
  assert.deepEqual(offline.server.pins.map(pin => pin.ref), ['TK-1'], 'sent after all');
});

test("the first time, the pins this browser kept per LiveChat account come along", async () => {
  const local = storage({
    'rc-ticket-pins:lc1': JSON.stringify({ pins: [{ ref: 'TK-A' }, { ref: 'TK-B' }] }),
    'rc-ticket-pins:lc2': JSON.stringify({ pins: [{ ref: 'TK-B' }, { ref: 'TK-C' }] }),
  });
  const w = pinWorld({ local });
  w.run('ticketPinSync()');
  await settle();
  assert.deepEqual(w.server.pins.map(pin => pin.ref), ['TK-A', 'TK-B', 'TK-C']);
  assert.equal(JSON.parse(local.getItem('rc-ticket-pins:lc1')).pins.length, 2, 'the old per-account list is left as it was');
});

test('"this browser only" in Settings: nothing is sent, and each LiveChat account keeps its own list as before', async () => {
  const local = storage({ 'rc-ticket-pins-mode': 'browser' });
  const one = pinWorld({ local, account: 'lc1' });
  one.run('toggleTicketPin("chat", "TK-1"); ticketPinSync()');
  await settle();
  assert.equal(one.calls.length, 0);
  assert.equal(one.run('ticketPinKey()'), 'rc-ticket-pins:lc1');
  const two = pinWorld({ local, account: 'lc2' });
  assert.equal(two.run('ticketPinLoad().pins.length'), 0);
  // Without an agent name (not signed in yet) the browser list is used as well.
  assert.equal(pinWorld({ agent: '' }).run('ticketPinKey()'), 'rc-ticket-pins:lc1');
  assert.match(app, /data-settings-pins-shared/);
  assert.match(app, /localStorage\.setItem\("rc-ticket-pins-mode", box\.checked \? "shared" : "browser"\)/);
});

// ---- silent renewal of the LiveChat login ----

function renewWorld({ answer, owners = { 'old-token': 'agent-1', 'new-token': 'agent-1' }, expiresInMs = 10 * 60_000 } = {}) {
  let now = Date.parse('2026-12-19T10:00:00Z');
  const session = storage({ 'ca-livechat-agent-token:lc1': 'old-token', 'ca-livechat-agent-token-expiry:lc1': String(now + expiresInMs) });
  const local = storage();
  const frames = [];
  const listeners = new Set();
  const fetched = [];
  const window = { addEventListener: (_type, fn) => listeners.add(fn), removeEventListener: (_type, fn) => listeners.delete(fn) };
  const document = {
    body: { appendChild(frame) {
      frames.push(frame);
      const url = new URL(frame.src);
      const reply = answer?.(url);
      if (reply) for (const listener of [...listeners]) listener({ origin: reply.origin || 'https://accounts.livechat.com', source: reply.source || frame.contentWindow, data: reply.data });
    } },
    createElement: () => ({ style: {}, contentWindow: {}, removed: false, setAttribute() {}, remove() { this.removed = true; } }),
  };
  const context = vm.createContext({
    JSON, Number, String, Array, Promise, URL, URLSearchParams, parseInt, window, document, sessionStorage: session, localStorage: local,
    Date: { now: () => now }, crypto: { randomUUID: () => 'state-1' }, location: { origin: 'https://widget.test' },
    setTimeout: (fn) => { context.timeoutFn = fn; return 1; }, clearTimeout: () => {},
    LIVECHAT_RENEW_BEFORE_MS: 45 * 60_000, LIVECHAT_RENEW_RETRY_MS: 5 * 60_000, LIVECHAT_RENEW_TIMEOUT_MS: 8000,
    LIVECHAT_ACCOUNTS_ORIGINS: ['https://accounts.livechat.com', 'https://accounts.livechatinc.com'], LIVECHAT_LOGIN_BACKUP: 'ca-livechat-login-backup',
    liveChatRenewTriedAt: {}, liveChatRenewing: false, liveChatRenewConfig: null,
    fetch: async (url, init) => {
      fetched.push(url);
      if (url === '/livechat-oauth-config') return { json: async () => ({ clients: [{ key: 'lc1', clientId: 'client-1' }], redirectUri: 'https://widget.test/blast/oauth.html' }) };
      const token = JSON.parse(init.body).agentToken;
      return { json: async () => (owners[token] ? { ok: true, login: owners[token] } : { ok: false }) };
    },
  });
  vm.runInContext([loginCode, ...['liveChatAgentTokens', 'silentLiveChatLogin', 'liveChatLoginOwner', 'keepLiveChatLoginFresh'].map(fn)].join('\n'), context);
  return { context, session, local, frames, fetched, listeners, advance: (ms) => { now += ms; }, run: code => vm.runInContext(code, context) };
}
const tokenReply = (extra = {}) => (url) => ({ data: { data: { access_token: 'new-token', expires_in: '28800', state: url.searchParams.get('state'), client_id: 'client-1', ...extra } } });

test('shortly before the login ends, a new one is fetched in a hidden frame and replaces it, for the same agent only', async () => {
  const w = renewWorld({ answer: tokenReply() });
  await w.run('keepLiveChatLoginFresh()');
  const url = new URL(w.frames[0].src);
  assert.equal(url.origin, 'https://accounts.livechat.com');
  assert.deepEqual(Object.fromEntries(url.searchParams), { client_id: 'client-1', redirect_uri: 'https://widget.test/blast/oauth.html', state: 'state-1', response_type: 'token', flow: 'button' });
  assert.equal(w.frames[0].removed, true);
  assert.equal(w.session.getItem('ca-livechat-agent-token:lc1'), 'new-token');
  assert.equal(Number(w.session.getItem('ca-livechat-agent-token-expiry:lc1')), Date.parse('2026-12-19T10:00:00Z') + 28800_000);
  assert.equal(JSON.parse(w.local.getItem('ca-livechat-login-backup:lc1')).token, 'new-token');
  assert.equal(w.session.getItem('ca-livechat-selected-account'), null, 'which account is selected is not touched');
  assert.equal(w.listeners.size, 0);
});

test('a login with plenty of time left is left alone, and a failed try is not repeated for five minutes', async () => {
  const early = renewWorld({ answer: tokenReply(), expiresInMs: 3 * 3600_000 });
  await early.run('keepLiveChatLoginFresh()');
  assert.equal(early.frames.length, 0);

  const refused = renewWorld({ answer: () => ({ data: { error: { identity_exception: 'unauthorized' } } }) });
  await refused.run('keepLiveChatLoginFresh()');
  await refused.run('keepLiveChatLoginFresh()');
  assert.equal(refused.frames.length, 1);
  assert.equal(refused.session.getItem('ca-livechat-agent-token:lc1'), 'old-token');
  refused.advance(5 * 60_000 + 1);
  await refused.run('keepLiveChatLoginFresh()');
  assert.equal(refused.frames.length, 2);
});

test("a token is refused when it is another agent's, has the wrong state or client, or comes from somewhere else", async () => {
  const cases = {
    'another LiveChat agent is signed in to this browser': renewWorld({ answer: tokenReply(), owners: { 'old-token': 'agent-1', 'new-token': 'agent-2' } }),
    'the old login can no longer be checked': renewWorld({ answer: tokenReply(), owners: { 'new-token': 'agent-1' } }),
    'wrong state': renewWorld({ answer: tokenReply({ state: 'someone-elses' }) }),
    'wrong client': renewWorld({ answer: tokenReply({ client_id: 'client-9' }) }),
  };
  for (const [why, w] of Object.entries(cases)) {
    await w.run('keepLiveChatLoginFresh()');
    assert.equal(w.session.getItem('ca-livechat-agent-token:lc1'), 'old-token', why);
  }
  // A message from another origin or another window is not an answer at all: the try ends with its timeout.
  for (const stray of [{ origin: 'https://evil.test' }, { source: {} }]) {
    const w = renewWorld({ answer: (url) => ({ ...tokenReply()(url), ...stray }) });
    const pending = w.run('keepLiveChatLoginFresh()');
    await settle();
    assert.equal(w.session.getItem('ca-livechat-agent-token:lc1'), 'old-token');
    w.context.timeoutFn();
    await pending;
    assert.equal(w.session.getItem('ca-livechat-agent-token:lc1'), 'old-token');
    assert.equal(w.frames[0].removed, true);
  }
});
