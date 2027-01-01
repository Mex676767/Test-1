// LiveChat logins that renew themselves, from click to renewal: the widget's code (app.js), the site's endpoint
// (functions/livechat-login.js) and the greeting server (greet-server/src) against a simulated LiveChat and clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { app, fn, constLine, loginCode } from './login-code.mjs';
import { handler } from '../functions/livechat-login.js';
import { handler as configHandler } from '../functions/livechat-oauth-config.js';
import { LoginKeeper } from '../greet-server/src/logins.js';
import { AccountGreeter } from '../greet-server/src/greeter.js';

const HOUR = 3600_000;
const MINUTE = 60_000;
const START = Date.parse('2026-12-25T01:00:00Z');
const SECRET = 'x'.repeat(40);
const SERVER = 'https://greet.test';
const REDIRECT = 'https://app.test/blast/oauth.html';
// Real encryption runs beside the simulated clock, so waiting is for what should happen, not for a number of ticks.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => pause(15);
const until = async (what, ready) => { for (let i = 0; i < 400; i += 1) { if (ready()) return; await pause(5); } throw new Error(`never happened: ${what}`); };
const storage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m }; };

function world(t, { rotate = true, clientSecret = '', giveRefresh = true, switchedOn = true } = {}) {
  let now = START; let n = 0;
  const w = { now: () => now, advance: (ms) => { now += ms; }, asked: [], logs: [], down: false, siteDown: false, revoked: [], refuseCodes: '' };
  // ---- LiveChat's accounts server ----
  const codes = new Map(); const refreshes = new Map(); const access = new Map();
  w.access = access; w.refreshes = refreshes;
  w.newCode = (agent, url) => { const q = new URL(url).searchParams; const code = `code-${n += 1}`; codes.set(code, { agent, challenge: q.get('code_challenge'), client: q.get('client_id'), redirect: q.get('redirect_uri') }); return code; };
  const issue = (agent, client) => { const token = `access-${n += 1}`; access.set(token, { agent, until: now + 8 * HOUR }); const refresh = `refresh-${n += 1}`; refreshes.set(refresh, { agent, client }); return { access_token: token, expires_in: 28800, ...(giveRefresh ? { refresh_token: refresh } : {}) }; };
  w.valid = (token) => (access.get(token)?.until > now ? access.get(token).agent : '');
  const liveChatAccounts = async (url, init) => {
    if (w.down) throw new Error('fetch failed');
    const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (init.method === 'DELETE') { const token = init.headers.Authorization.slice(7); w.revoked.push(token); refreshes.delete(token); return answer(200, {}); }
    const q = new URLSearchParams(init.body); w.asked.push(q.get('grant_type'));
    if (w.refuseCodes || (clientSecret && q.get('client_secret') !== clientSecret)) return answer(401, { error: w.refuseCodes || 'unauthorized_client', error_description: 'secret words' });
    if (q.get('grant_type') === 'authorization_code') {
      const code = codes.get(q.get('code')); codes.delete(q.get('code'));
      const proof = createHash('sha256').update(q.get('code_verifier')).digest('base64url');
      if (!code || code.challenge !== proof || code.client !== q.get('client_id') || code.redirect !== q.get('redirect_uri')) return answer(400, { error: 'invalid_grant' });
      return answer(200, issue(code.agent, code.client));
    }
    const old = refreshes.get(q.get('refresh_token'));
    if (!old || old.client !== q.get('client_id')) return answer(401, { error: 'unauthorized_client' });
    if (rotate) refreshes.delete(q.get('refresh_token'));
    const next = issue(old.agent, old.client);
    if (!rotate) delete next.refresh_token;
    return answer(200, next);
  };
  // ---- the greeting server ----
  w.disk = new Map();
  w.startServer = (secret = SECRET) => {
    const kept = { get: async (k) => w.disk.get(k), put: async (k, v) => { w.disk.set(k, structuredClone(v)); }, delete: async (k) => w.disk.delete(k), setAlarm: async () => { },
      list: async ({ prefix }) => new Map([...w.disk].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])) };
    w.keeper = new LoginKeeper({ storage: kept, secret, now: w.now, fetch: liveChatAccounts, clientSecrets: { lc1: clientSecret } });
    w.greeter = new AccountGreeter({ storage: kept, secret, logins: w.keeper, now: w.now, setTimer: (run, ms) => { if (ms === 0) setImmediate(run); }, fetch: async (url, init) => {
      const ok = w.valid(init.headers.Authorization.slice(7));
      return { ok: Boolean(ok), status: ok ? 200 : 401, text: async () => JSON.stringify(ok ? w.greetAnswer(String(url).split('/').pop(), JSON.parse(init.body), ok) : { error: { type: 'authentication', message: 'bad' } }) };
    } });
  };
  w.greetAnswer = () => ({ chats_summary: [] });
  w.startServer();
  // ---- the site ----
  const env = { LIVECHAT_CLIENT_ID: 'c1', LIVECHAT_CLIENT_ID_2: 'c2', LIVECHAT_REDIRECT_URI: REDIRECT, GREET_SERVER_URL: SERVER, GREET_SECRET: SECRET, ...(switchedOn ? { LIVECHAT_LOGIN_RENEWAL: 'on' } : {}) };
  w.env = env;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const [, what, key] = new URL(url).pathname.split('/');
    assert.equal(new URL(url).origin, SERVER); assert.equal(what, 'login'); assert.equal(init.headers.Authorization, `Bearer ${SECRET}`);
    const body = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true, ...(await w.keeper[body.op]({ ...body, accountKey: key })) }) };
  };
  t.after(() => { globalThis.fetch = original; });
  w.requests = [];
  w.site = async (path, body) => {
    if (w.siteDown) throw new Error('offline');
    if (path === '/livechat-oauth-config') return JSON.parse((await configHandler({ env })).body);
    assert.equal(path, '/livechat-login'); w.requests.push(body.op);
    return JSON.parse((await handler({ httpMethod: 'POST', body: JSON.stringify(body), env })).body);
  };
  // ---- a browser window; its tabs share localStorage ----
  w.shared = storage();
  w.openTab = ({ agent = 'agent-1', shared = w.shared, session = storage() } = {}) => {
    const tab = { session, shared, opened: [], panels: [], bound: [], handlers: {}, closed: 0, block: false, answerPopup: null };
    const listeners = new Set();
    const popup = { closed: false, close() { this.closed = true; tab.closed += 1; } };
    const send = (url, data) => { const state = new URL(url).searchParams.get('state'); for (const listener of [...listeners]) listener({ origin: 'https://app.test', data: { source: 'ca-livechat-oauth', state, ...data } }); };
    tab.answer = (url) => {
      const q = new URL(url).searchParams;
      if (q.get('response_type') === 'code') send(url, { type: 'CODE', code: w.newCode(agent, url) });
      else { const token = `access-${n += 1}`; access.set(token, { agent, until: now + 8 * HOUR }); send(url, { type: 'SUCCESS', token, expiresAt: now + 8 * HOUR }); }
    };
    tab.send = send;
    const context = vm.createContext({
      URL, URLSearchParams, Promise, Error, Number, Boolean, Array, JSON, Set, Uint8Array, TextEncoder, btoa, String, parseInt,
      Date: { now: w.now }, setInterval: () => 1, clearInterval() { }, setTimeout: () => 1, clearTimeout() { }, crypto: globalThis.crypto,
      sessionStorage: session, localStorage: shared, location: { origin: 'https://app.test' }, document: { hidden: false },
      window: { addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f),
        open: (url) => { if (tab.block) return null; popup.closed = false; tab.opened.push(String(url)); setImmediate(() => (tab.answerPopup || tab.answer)(String(url))); return popup; } },
      fetch: async (path, init) => { const text = init?.body; const send_ = async () => { if (path === '/agent-login') { const who = w.valid(JSON.parse(text).agentToken); return who ? { ok: true, bound: true, name: who } : { ok: false, loginExpired: true, error: 'expired' }; } return w.site(path, text && JSON.parse(text)); }; const data = await send_(); return { json: async () => data }; },
      CONFIGURED_LIVECHAT_ACCOUNT: 'lc1', logDiagnostic: (m) => w.logs.push(m), escapeHtml: String, updateAgentBadge() { },
      agentLoginPanel: (html) => { tab.panels.push(html); return { querySelector: (sel) => ({ addEventListener: (_e, f) => { tab.handlers[sel] = f; } }) }; },
      detectDepartment: async () => '', detectQaRole: async () => false, leaderView: false, applyBoundAgent: (name, key) => tab.bound.push([name, key]),
      applyCustomerServiceAgent() { }, applyQaAgent() { }, pickAgentName: async () => { },
    });
    vm.runInContext(['let agentSigningIn = false; const LOGIN_POPUP_POLL_MS = 5; const LOGIN_POPUP_GRACE_MS = 5;', constLine('LAST_LIVECHAT_ACCOUNT_KEY'), constLine('LIVECHAT_LOGIN_BACKUP'), loginCode,
      ...['LIVECHAT_RENEW_BEFORE_MS', 'LIVECHAT_RENEW_RETRY_MS', 'LIVECHAT_RENEW_ENDED_RETRY_MS', 'liveChatRenewTriedAt'].map(constLine), 'let liveChatRenewing = false; let liveChatRenewConfig = null;',
      'async function silentLiveChatLogin() { return null; }',
      ...['saveLiveChatLogin', 'forgetLiveChatLogin', 'restoreLiveChatLogins', 'liveChatAgentTokens', 'liveChatLoginOwner', 'keepLiveChatLoginFresh', 'dropLiveChatToken', 'postAgentLogin', 'rememberLiveChatAccount', 'accountsLastUsedFirst', 'liveChatCodeProof', 'useLiveChatCode', 'connectLiveChatLogin', 'requireAgentLogin'].map(fn)].join('\n'), context);
    vm.runInContext('restoreLiveChatLogins()', context);
    tab.run = (code) => vm.runInContext(code, context);
    tab.token = () => tab.run('liveChatAgentTokens().lc1 || ""');
    tab.panelShown = () => until('the sign-in panel', () => tab.handlers['#agentLoginConnect']);
    tab.signIn = async () => { const done = tab.run('requireAgentLogin("lc1")'); await tab.panelShown(); await tab.handlers['#agentLoginConnect'](); await done; };
    tab.minutes = async (count) => { for (let i = 0; i < count; i += 1) { now += MINUTE; await tab.run('keepLiveChatLoginFresh()'); } };
    return tab;
  };
  return w;
}

test('an agent who connects once stays connected for days, with one renewal per shift-long login', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  assert.deepEqual(tab.bound, [['agent-1', 'lc1']]);
  assert.equal(new URL(tab.opened[0]).searchParams.get('response_type'), 'code');
  assert.equal(tab.closed, 1, 'the login window is closed');
  let gaps = 0;
  for (let i = 0; i < 48 * 4; i += 1) { await tab.minutes(15); if (!w.valid(tab.token())) gaps += 1; }
  assert.equal(gaps, 0, 'never without a working login in 48 hours');
  assert.equal(tab.panels.length, 1, 'asked to connect once');
  const renewals = w.asked.filter((what) => what === 'refresh_token').length;
  assert.ok(renewals >= 6 && renewals <= 7, `${renewals} renewals in 48 h`);
  assert.equal(w.requests.length, renewals + 1, 'nothing is asked in between');
});

test('the browser never gets the part that can renew a login, and the server keeps it encrypted', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); await tab.minutes(8 * 60);
  const browser = JSON.stringify([[...tab.session.map], [...w.shared.map], tab.opened, w.logs]);
  const disk = JSON.stringify([...w.disk]);
  assert.ok(!/refresh-\d/.test(browser));
  assert.ok(!/refresh-\d|access-\d/.test(disk), 'no readable login on the server');
  assert.ok(!disk.includes(JSON.parse(w.shared.getItem('ca-livechat-login-backup:lc1')).renewKey), 'only a fingerprint of the key');
  assert.ok(!tab.opened[0].includes('verifier'));
});

test('the computer sleeps past the end of the login: renewed by itself when it wakes, no sign-in', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  w.advance(20 * HOUR);
  assert.equal(tab.token(), '', 'the login ended during the sleep');
  await tab.run('keepLiveChatLoginFresh()');
  assert.equal(w.valid(tab.token()), 'agent-1');
  assert.equal(tab.panels.length, 1);
});

test('the computer wakes before its network does: tried again within a minute', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  w.advance(20 * HOUR); w.siteDown = true;
  await tab.run('keepLiveChatLoginFresh()');
  assert.equal(tab.token(), '');
  w.siteDown = false; await tab.minutes(1);
  assert.equal(w.valid(tab.token()), 'agent-1');
});

test('a page reload or a new tab after the login ended: signed in again without a click', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  w.advance(12 * HOUR);
  const reloaded = w.openTab({ session: tab.session });
  await reloaded.run('requireAgentLogin("lc1")');
  assert.deepEqual([reloaded.bound, reloaded.panels.length, reloaded.opened.length], [[['agent-1', 'lc1']], 0, 0]);
  w.advance(12 * HOUR);
  const fresh = w.openTab();
  await fresh.run('requireAgentLogin("lc1")');
  assert.deepEqual([fresh.bound, fresh.panels.length], [[['agent-1', 'lc1']], 0]);
});

test('two tabs of one window share the renewal: LiveChat is asked once, both keep working', async (t) => {
  const w = world(t); const one = w.openTab();
  await one.signIn();
  const two = w.openTab();
  assert.equal(two.token(), one.token());
  w.advance(7.5 * HOUR);
  await Promise.all([one.run('keepLiveChatLoginFresh()'), two.run('keepLiveChatLoginFresh()')]);
  assert.equal(w.asked.filter((what) => what === 'refresh_token').length, 1);
  assert.equal(one.token(), two.token());
  w.advance(7.5 * HOUR); await one.run('keepLiveChatLoginFresh()');
  w.advance(20 * MINUTE); await two.run('keepLiveChatLoginFresh()');
  assert.equal(one.token(), two.token(), 'the slower tab gets the login the other one fetched');
  assert.equal(w.asked.filter((what) => what === 'refresh_token').length, 2);
});

test('closing the incognito window loses the key: the agent connects again, as before', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  const next = w.openTab({ shared: storage() });
  await next.signIn();
  assert.equal(next.panels.length, 1);
  assert.equal(w.valid(next.token()), 'agent-1');
});

for (const [name, options] of Object.entries({
  'LiveChat keeps the same refresh token (server-side app) and wants the client secret': { rotate: false, clientSecret: 'app-secret' },
  'LiveChat gives a new refresh token each time (web app)': { rotate: true },
})) test(`both kinds of LiveChat app work: ${name}`, async (t) => {
  const w = world(t, options); const tab = w.openTab();
  await tab.signIn(); await tab.minutes(20 * 60);
  assert.equal(w.valid(tab.token()), 'agent-1'); assert.equal(tab.panels.length, 1);
  assert.equal(w.logs.length, 0);
});

test('LiveChat refuses the new way of signing in: the same window carries on with the normal login, once and for all', async (t) => {
  const w = world(t); w.refuseCodes = 'unauthorized_client'; const tab = w.openTab();
  await tab.signIn();
  assert.deepEqual(tab.opened.map((url) => new URL(url).searchParams.get('response_type')), ['code', 'token']);
  assert.deepEqual([tab.bound, w.valid(tab.token())], [[['agent-1', 'lc1']], 'agent-1']);
  assert.match(w.logs[0], /renewal is not available \(unauthorized_client\)/);
  assert.equal(tab.run('liveChatRenewKey("lc1")'), '');
});

test('the login page itself refuses codes, or the server is unreachable: also the normal login', async (t) => {
  const w = world(t); const tab = w.openTab();
  tab.answerPopup = (url) => (new URL(url).searchParams.get('response_type') === 'code' ? tab.send(url, { type: 'ERROR', reason: 'unsupported_response_type', error: 'x' }) : tab.answer(url));
  await tab.signIn();
  assert.equal(w.valid(tab.token()), 'agent-1');
  w.down = true; const other = w.openTab({ shared: storage() });
  await other.signIn();
  assert.deepEqual([w.valid(other.token()), other.opened.length], ['agent-1', 2]);
});

test('an agent who says no in the LiveChat window is not asked again the other way', async (t) => {
  const w = world(t); const tab = w.openTab();
  tab.answerPopup = (url) => tab.send(url, { type: 'ERROR', reason: 'access_denied', error: 'denied' });
  tab.run('requireAgentLogin("lc1")'); await tab.panelShown();
  await tab.handlers['#agentLoginConnect'](); await settle();
  assert.equal(tab.opened.length, 1);
  assert.equal(tab.token(), '');
});

test('no refresh token from LiveChat: still a normal 8-hour login', async (t) => {
  const w = world(t, { giveRefresh: false }); const tab = w.openTab();
  await tab.signIn();
  assert.equal(w.valid(tab.token()), 'agent-1');
  assert.equal(tab.run('liveChatRenewKey("lc1")'), '');
  assert.equal(w.disk.size, 0);
});

test('switched off: the sign-in is exactly the old one and the server is never asked', async (t) => {
  const w = world(t, { switchedOn: false }); const tab = w.openTab();
  await tab.signIn(); await tab.minutes(7 * 60);
  assert.deepEqual(tab.opened.map((url) => [new URL(url).searchParams.get('response_type'), new URL(url).searchParams.has('code_challenge')]), [['token', false]]);
  assert.deepEqual(w.requests, []);
  const config = await w.site('/livechat-oauth-config');
  assert.equal('renewal' in config, false);
});

test('switched off later: agents who are connected keep their login until it ends, then connect as before', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  delete w.env.LIVECHAT_LOGIN_RENEWAL;
  await tab.minutes(7 * 60);
  assert.equal(w.valid(tab.token()), 'agent-1');
  w.advance(2 * HOUR);
  const later = w.openTab({ session: tab.session });
  await later.signIn();
  assert.deepEqual([later.panels.length, w.valid(later.token())], [1, 'agent-1']);
});

test('LiveChat turns a login down before its time: replaced once without the agent; if that fails they are asked', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); w.advance(HOUR);
  const old = tab.token(); w.access.delete(old);
  const again = w.openTab({ session: tab.session });
  await again.run('requireAgentLogin("lc1")');
  assert.deepEqual([again.bound.length, again.panels.length], [1, 0]);
  assert.notEqual(again.token(), old);
  w.advance(HOUR); w.access.clear(); w.refreshes.clear();
  const ended = w.openTab({ session: tab.session });
  ended.run('requireAgentLogin("lc1")'); await ended.panelShown(); await settle();
  assert.equal(ended.panels.length, 1, 'no endless loop');
  assert.match(ended.panels[0], /Connect LiveChat/);
});

test('LiveChat is down when the login should be renewed: it is tried again, and nothing is lost', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); w.advance(7 * HOUR); w.down = true;
  await tab.minutes(40);
  assert.equal(w.valid(tab.token()), 'agent-1', 'the current login is still used');
  w.down = false; await tab.minutes(6);
  assert.ok(Number(tab.session.getItem('ca-livechat-agent-token-expiry:lc1')) - w.now() > 7 * HOUR);
});

test('a login LiveChat no longer renews is given up after three refusals, and the agent connects again', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); w.refreshes.clear(); w.advance(7.3 * HOUR);
  await tab.minutes(60);
  assert.equal(w.asked.filter((what) => what === 'refresh_token').length, 3);
  assert.equal([...w.disk.keys()].filter((key) => key.startsWith('login:')).length, 0);
  assert.equal(tab.run('liveChatRenewKey("lc1")'), '');
});

test('Blast signs in as someone else in the same window: that login is never replaced by the old one', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  w.access.set('access-blast', { agent: 'agent-2', until: w.now() + 8 * HOUR });
  tab.session.setItem('ca-livechat-agent-token:lc1', 'access-blast');
  tab.session.setItem('ca-livechat-agent-token-expiry:lc1', String(w.now() + 8 * HOUR));
  await tab.minutes(9 * 60);
  assert.equal(w.asked.filter((what) => what === 'refresh_token').length, 0);
});

test('signing out ends the login at LiveChat; signing in by hand during a renewal wins', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn();
  const key = tab.run('liveChatRenewKey("lc1")');
  tab.run('endLiveChatRenewal("lc1"); forgetLiveChatLogin("lc1")'); await until('ended at LiveChat', () => w.revoked.length);
  assert.equal(w.revoked.length, 1);
  assert.deepEqual([tab.token(), w.shared.getItem('ca-livechat-login-backup:lc1')], ['', null]);
  assert.equal((await w.site('/livechat-login', { op: 'renew', accountKey: 'lc1', key })).ended, true);
  const other = w.openTab(); await other.signIn(); w.advance(7.5 * HOUR);
  const renewing = other.run('renewLiveChatLogin("lc1")');
  other.run(`saveLiveChatLogin("lc1", "by-hand", ${w.now() + 8 * HOUR})`);
  await renewing;
  assert.equal(other.token(), 'by-hand');
});

test('Cloudflare restarts the greeting server: logins are still renewed; another secret cannot read them', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); w.startServer(); await tab.minutes(8 * 60);
  assert.equal(w.valid(tab.token()), 'agent-1');
  await sync(w, tab);
  w.startServer('y'.repeat(40));
  assert.equal(await w.greeter.tokenOf('agent-1'), '', 'a greeting waits for the agent to connect instead of failing');
  assert.deepEqual(await w.keeper.renew({ key: tab.run('liveChatRenewKey("lc1")') }), { ended: true });
  assert.equal([...w.disk.keys()].filter((key) => key.startsWith('login:')).length, 0);
});

test('not heard of for three days: ended at LiveChat and forgotten', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); w.advance(73 * HOUR);
  await w.openTab({ shared: storage(), agent: 'agent-2' }).signIn(); await until('ended at LiveChat', () => w.revoked.length);
  assert.equal(w.revoked.length, 1);
  assert.equal([...w.disk.keys()].filter((key) => key.startsWith('login:')).length, 1);
});

// ---- greetings use the same login ----

const SETTINGS = { enabled: true, messageNew: 'NEW', messageReturning: 'BACK' };
const sync = (w, tab) => w.greeter.sync({ login: 'agent-1', ids: ['agent-1', 'me@example.test'], token: tab.token(), settings: SETTINGS, at: 1 });

test('greetings: still sent after the 8 hours while the computer sleeps, for 8 hours after it was last heard of, then not', async (t) => {
  const w = world(t); const tab = w.openTab();
  await tab.signIn(); await sync(w, tab);
  w.advance(4 * HOUR); await sync(w, tab);
  w.advance(5 * HOUR); // the login ended an hour ago
  const token = await w.greeter.tokenOf('agent-1');
  assert.equal(w.valid(token), 'agent-1');
  assert.deepEqual([(await w.greeter.health()).agents, (await w.greeter.health()).renewedLogins], [1, 1]);
  w.advance(4 * HOUR);
  assert.equal(await w.greeter.tokenOf('agent-1'), '');
  assert.equal((await w.greeter.health()).agents, 0);
  await tab.run('keepLiveChatLoginFresh()'); await sync(w, tab);
  assert.equal(w.valid(await w.greeter.tokenOf('agent-1')), 'agent-1', 'back when the computer is');
});

test('greetings: a login refused in the middle of a greeting is renewed and the chat is greeted once', async (t) => {
  const w = world(t); const tab = w.openTab(); const sent = [];
  await tab.signIn(); await sync(w, tab); w.advance(HOUR); await sync(w, tab);
  const chat = { id: 'A', users: [{ id: 'c', type: 'customer', present: true, statistics: { chats_count: 1 } }, { id: 'me@example.test', type: 'agent', present: true }], thread: { id: 'T', active: true, created_at: new Date(w.now()).toISOString(), events: [{ type: 'message', author_id: 'c', text: 'hi' }] } };
  w.greetAnswer = (action, body, agent) => { if (action === 'send_event') sent.push([agent, body.event.text]); return action === 'get_chat' ? chat : { chats_summary: [] }; };
  w.access.delete(tab.token());
  await w.greeter.hook('incoming_chat', { chat });
  const [key] = [...w.greeter.jobs.keys()];
  w.advance(4000); await w.greeter.run(key); await settle(); await w.greeter.run(key); await settle();
  assert.deepEqual(sent, [['agent-1', 'NEW']]);
  assert.notEqual(await w.greeter.tokenOf('agent-1'), tab.token());
  // The widget still has the refused login; the next sync with either one is the same agent, connected.
  await tab.run('renewLiveChatLogin("lc1", { refused: true })');
  assert.equal(await w.greeter.tokenOf('agent-1'), tab.token());
});

test('greetings: a renewed login is not taken for a new sign-in (no extra look through the chats)', async (t) => {
  const w = world(t); const tab = w.openTab(); let lists = 0;
  w.greetAnswer = (action) => { if (action === 'list_chats') lists += 1; return { chats_summary: [] }; };
  await tab.signIn(); await sync(w, tab); await settle();
  assert.equal(lists, 1);
  await tab.minutes(7.5 * 60); await sync(w, tab); await settle();
  assert.equal(lists, 1);
});

// ---- the endpoint and the callback page ----

test('the endpoint refuses what it does not know, and never passes on LiveChat\'s own words', async (t) => {
  const w = world(t);
  const call = async (body, method = 'POST') => { const res = await handler({ httpMethod: method, body: JSON.stringify(body), env: w.env }); return [res.statusCode, JSON.parse(res.body)]; };
  assert.equal((await call({}, 'GET'))[0], 405);
  for (const bad of [null, {}, { accountKey: 'lc9', op: 'renew' }, { accountKey: 'lc1', op: 'steal' }, { accountKey: 'lc1', op: 'renew', key: 'short' }, { accountKey: 'lc1', op: 'connect', code: 'c', verifier: 'short' }]) assert.equal((await call(bad))[0], 400);
  assert.equal((await call({ accountKey: 'lc1', op: 'renew', key: 'a'.repeat(64) }))[1].ended, true);
  const [, wrong] = await call({ accountKey: 'lc1', op: 'connect', code: 'made-up', verifier: 'v'.repeat(43) });
  assert.deepEqual([wrong.ok, wrong.error], [false, 'invalid_grant']);
  const stolen = w.newCode('agent-1', `https://x.test/?code_challenge=someone-elses&client_id=c1&redirect_uri=${encodeURIComponent(REDIRECT)}`);
  assert.equal((await call({ accountKey: 'lc1', op: 'connect', code: stolen, verifier: 'v'.repeat(43) }))[1].ok, false, 'a code is useless without its proof');
  globalThis.fetch = async () => { throw new Error('unreachable'); };
  assert.equal((await call({ accountKey: 'lc1', op: 'renew', key: 'a'.repeat(64) }))[0], 503);
});

test('the callback page passes on a code, a token or an error', () => {
  const script = readFileSync(new URL('../blast/oauth.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
  const open = (search, hash) => { let got; vm.runInNewContext(script, { URLSearchParams, Date, Number, setTimeout() { }, location: { search, hash }, document: { getElementById: () => ({}) }, window: { opener: { postMessage: (data) => { got = data; } }, close() { } } }); return got; };
  assert.deepEqual({ ...open('?code=abc&state=s1', '') }, { source: 'ca-livechat-oauth', type: 'CODE', code: 'abc', state: 's1' });
  const token = open('', '#access_token=t&expires_in=100&state=s2');
  assert.deepEqual([token.type, token.token, token.state], ['SUCCESS', 't', 's2']);
  const error = open('?error=access_denied&error_description=No&state=s3', '');
  assert.deepEqual([error.type, error.reason, error.error, error.state], ['ERROR', 'access_denied', 'No', 's3']);
});

test('the login proof is ready before the button can be clicked, so the browser does not block the window', () => {
  const code = fn('requireAgentLogin');
  assert.ok(code.indexOf('await liveChatCodeProof()') < code.indexOf('agentLoginPanel(`\n') || code.indexOf('await liveChatCodeProof()') < code.indexOf('Sign in with LiveChat'));
  assert.doesNotMatch(fn('connectLiveChatLogin').split('const onMessage')[0], /await /);
  assert.match(app, /if \(!document\.hidden\) keepLiveChatLoginFresh\(\)/);
});
