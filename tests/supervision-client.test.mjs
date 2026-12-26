import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = name => app.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`))[0];

test('a supervised card cannot write via automatic recording, link saves, Unknown, claims, name edits, notes or birthdays', async () => {
  const s = { lookupReadOnly: true, caRecordId: 'recPrevious', chatUrl: 'https://my.livechatinc.com/chats/C/T', username: 'player', brand: 'JOM', agentWrote: true };
  const c = vm.createContext({ state: { c1: s }, fetch: () => { throw new Error('Unexpected write'); } });
  const names = ['submitRecordOnce', 'resyncLoggedRecord', 'saveLinkToRecord', 'reportUnknownTick', 'reportClaim', 'setUnknown', 'removeStaleRecordsForChat', 'savePlayerName', 'checkBirthdayAmount', 'removeBirthdayPicture', 'addCaseFlow', 'agentActed', 'agentTouchedChat', 'consoleNoteBlocker'];
  vm.runInContext(names.map(fn).join('\n'), c);
  for (const name of names.slice(0, 11)) await c[name]('c1');
  assert.equal(s.caRecordId, 'recPrevious');
  assert.equal(c.agentActed(s), false);
  assert.equal(c.agentTouchedChat(s), false);
  assert.match(c.consoleNoteBlocker(s), /Read-only/);
  assert.equal(c.consoleNoteBlocker(s, false), '', 'supervisors may still read existing notes');
});

test('the lookup sends the signed-in account token and preserves the read-only server result', async () => {
  let posted;
  const c = vm.createContext({ previewMode: false, currentLiveChatAccount: 'lc2', liveChatAgentTokens: () => ({ lc2: 'test-token' }),
    fetch: async (url, options) => { posted = JSON.parse(options.body); return { text: async () => JSON.stringify({ ok: true, readOnly: true, readOnlyReason: 'Reconnect LiveChat', loginRequired: true, row: {} }) }; } });
  vm.runInContext(fn('fetchBonusRow'), c);
  const result = await c.fetchBonusRow('player', 'JOM', 'https://my.livechatinc.com/chats/C/T', false, 'Guide', null);
  assert.deepEqual(posted.chatAccess, { accountKey: 'lc2', agentToken: 'test-token' });
  assert.equal(result.readOnly, true);
  assert.equal(result.readOnlyReason, 'Reconnect LiveChat');
  assert.equal(result.loginRequired, true);
});

const lookupReconnect = 'let lookupReconnectTask = null;\n' + fn('checkLiveChatLogin') + '\n' + fn('reconnectLookupLogin');
const says = (body) => async () => ({ json: async () => body });

test('Reconnect LiveChat never throws away a login that LiveChat still accepts, or could not check', async () => {
  for (const [answer, message] of [
    [says({ ok: true, login: 'uuid', email: 'me@x.com' }), /LiveChat connected/],
    [says({ ok: true, login: 'uuid', email: '', emailBusy: true }), /still signed in/],
    [says({ ok: false, temporary: true, error: 'busy' }), /still signed in/],
    [async () => { throw new Error('offline'); }, /still signed in/],
  ]) {
    const s = { lookupReadOnly: true, lookupLoginRequired: true };
    const never = () => { throw new Error('the login must be left alone'); };
    const asked = [];
    const c = vm.createContext({ state: { c1: s }, previewMode: false, currentLiveChatAccount: 'lc1', activeChats: [], fetch: async (url, options) => { asked.push([url, JSON.parse(options.body)]); return answer(); },
      renewLiveChatLogin: never, forgetLiveChatLogin: never, requireAgentLogin: never, liveChatAgentTokens: () => ({ lc1: 'good' }), saveState() {}, renderChats() {} });
    vm.runInContext(lookupReconnect, c);
    await c.reconnectLookupLogin('c1');
    assert.deepEqual(asked, [['/livechat-agent-identity', { accountKey: 'lc1', agentToken: 'good' }]]);
    assert.equal(s.lookupReadOnly, true, 'the chat still has to be checked by another lookup');
    assert.equal(s.lookupLoginRequired, false);
    assert.match(s.lookupReadOnlyReason, message);
  }
});

test('a login that LiveChat refuses, or that cannot tell who the agent is, still goes to a new sign-in', async () => {
  for (const body of [{ ok: false, loginExpired: true }, { ok: true, login: 'uuid', email: '' }]) {
    const forgotten = [], connected = [];
    const c = vm.createContext({ state: { c1: { lookupReadOnly: true, lookupLoginRequired: true } }, previewMode: false, currentLiveChatAccount: 'lc1', activeChats: [], fetch: says(body),
      renewLiveChatLogin: async () => false, forgetLiveChatLogin: (key) => forgotten.push(key), requireAgentLogin: async (key) => { connected.push(key); }, liveChatAgentTokens: () => ({ lc1: 'old' }), saveState() {}, renderChats() {} });
    vm.runInContext(lookupReconnect, c);
    await c.reconnectLookupLogin('c1');
    assert.deepEqual([forgotten, connected], [['lc1'], ['lc1']]);
  }
});

test('reconnection uses the same workspace, shares one login attempt, and requires another role check before enabling edits', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const forgotten = [], connected = [], renewed = [];
  const s = { lookupReadOnly: true, lookupLoginRequired: true };
  const c = vm.createContext({ state: { c1: s }, previewMode: false, currentLiveChatAccount: 'lc2', activeChats: [], fetch: says({ ok: false, loginExpired: true }),
    renewLiveChatLogin: async (key, options) => { renewed.push([key, options.refused]); return false; },
    forgetLiveChatLogin: key => forgotten.push(key), requireAgentLogin: key => { connected.push(key); return pending; },
    liveChatAgentTokens: () => ({ lc2: 'new-token' }), saveState() {}, renderChats() {} });
  vm.runInContext(lookupReconnect, c);
  const first = c.reconnectLookupLogin('c1');
  const second = c.reconnectLookupLogin('c1');
  await new Promise(setImmediate);
  assert.deepEqual(renewed, [['lc2', true]], 'renewing without the agent is tried first');
  assert.deepEqual(forgotten, ['lc2']);
  assert.deepEqual(connected, ['lc2']);
  finish(); await Promise.all([first, second]);
  assert.equal(s.lookupReadOnly, true);
  assert.equal(s.lookupLoginRequired, false);
  assert.match(s.lookupReadOnlyReason, /Look up again/);
});

test('supervision, preview and a chat replaced during reconnect cannot be unlocked by reconnecting', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const s = { lookupReadOnly: true, lookupLoginRequired: true };
  let logins = 0;
  const c = vm.createContext({ state: { c1: s }, previewMode: true, currentLiveChatAccount: 'lc1', fetch: says({ ok: false, loginExpired: true }),
    renewLiveChatLogin: async () => false, forgetLiveChatLogin() {}, requireAgentLogin: () => { logins++; return pending; }, liveChatAgentTokens: () => ({ lc1: 'new' }),
    saveState: () => { throw new Error('Unexpected state change'); } });
  vm.runInContext(lookupReconnect, c);
  await c.reconnectLookupLogin('c1');
  assert.equal(logins, 0);
  c.previewMode = false; s.lookupLoginRequired = false;
  await c.reconnectLookupLogin('c1');
  assert.equal(logins, 0);
  s.lookupLoginRequired = true;
  const task = c.reconnectLookupLogin('c1');
  c.state.c1 = { lookupReadOnly: true };
  finish(); await task;
  assert.equal(c.state.c1.lookupReadOnly, true);
});

test('the SDK chat ID supplies a usable link immediately, before the first status poll', () => {
  const c = vm.createContext({});
  vm.runInContext(fn('chatFromProfile'), c);
  assert.equal(c.chatFromProfile({ chat: { id: 'THREAD', chat_id: 'CHAT' } }).link, 'https://my.livechatinc.com/chats/CHAT/THREAD');
});
