import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { loginCode } from './login-code.mjs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];

function loginFlag(embedded, search) {
  const expr = app.match(/const AGENT_LOGIN_LIVE = ([^\n]+);/)[1];
  return vm.runInContext(expr, vm.createContext({ IS_EMBEDDED_APP: embedded, location: { search }, URLSearchParams }));
}

test('the LiveChat login is ON for everyone; adding agentLogin=0 to the address turns it off without a deploy', () => {
  assert.equal(loginFlag(true, '?account=lc1'), true, 'the real widget');
  assert.equal(loginFlag(true, ''), true);
  assert.equal(loginFlag(false, ''), true, 'the preview');
  assert.equal(loginFlag(false, '?agentLogin=1'), true);
  assert.equal(loginFlag(true, '?account=lc1&agentLogin=0'), false, 'the emergency off switch');
  assert.equal(loginFlag(false, '?agentLogin=0'), false);
});

test('the department views are on in the installed widget (the 2026-10-19 rollout) as well as the admin preview; the old manual choice stays off', () => {
  assert.match(app, /const DEPARTMENT_TABS_LIVE = true;/);
  assert.match(app, /const AUTO_TICKET_LIVE = false;/);
  assert.match(app, /const DEPARTMENT_SEPARATION_ENABLED = true;/);
  assert.match(app, /const AUTOMATIC_DEPARTMENT_DETECTION = false;/);
});

test('with the login on, an older self-chosen name is not trusted and the boot waits for the login', () => {
  assert.match(app, /let selectedAgent = AGENT_LOGIN_LIVE \? "" : \(localStorage\.getItem\(AGENT_KEY\) \|\| ""\);/);
  const boot = app.slice(app.indexOf('const optionsReady = refreshDropdownOptions();'));
  const login = boot.indexOf('if (AGENT_LOGIN_LIVE) await requireAgentLogin();');
  assert.ok(login > -1);
  assert.ok(login < boot.indexOf('openSettingsPanel();'), 'before the manual name panel could open');
});

test('once the name comes from the login, Settings shows it read-only and the Save button cannot change it', () => {
  const panel = app.slice(app.indexOf('function openSettingsPanel'), app.indexOf('function renderDiagnosticsLog'));
  assert.match(panel, /id="agentLockedName"[^>]*>\$\{agentLocked \? escapeHtml\(selectedAgent\) : "Signing in with LiveChat…"\}/);
  assert.match(panel, /if \(AGENT_LOGIN_LIVE\) \{ overlay\.remove\(\); return; \}/);
});

function harness({ configured = '', stored = {}, serverReplies, department = '', qa = false }) {
  const session = new Map(Object.entries(stored));
  const calls = { posted: [], panels: [], bound: [], picked: [], dropped: [], detected: [], cs: [], qa: [], qaChecked: [], waits: [], logs: [] };
  const handlers = {};
  const context = vm.createContext({
    JSON, Date, Promise, Boolean, URL, location: { origin: 'https://app.test' }, CONFIGURED_LIVECHAT_ACCOUNT: configured,
    sessionStorage: { getItem: (k) => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    escapeHtml: (s) => String(s ?? ''),
    updateAgentBadge() {},
    // The quiet tries wait without the test waiting.
    setTimeout: (callback, ms) => { calls.waits.push(ms); setImmediate(callback); }, logDiagnostic: (text) => calls.logs.push(text),
    fetch: async (url, options) => {
      if (url === '/livechat-oauth-config') {
        return { json: async () => ({ clients: [{ key: 'lc1', clientId: 'c1' }, { key: 'lc2', clientId: 'c2' }], redirectUri: 'https://app.test/blast/oauth.html' }) };
      }
      const body = JSON.parse(options.body);
      calls.posted.push(body);
      const reply = serverReplies.shift();
      if (reply instanceof Error) throw reply;
      return { json: async () => reply };
    },
    agentLoginPanel: (html) => {
      calls.panels.push(html);
      return { querySelector: (sel) => ({ addEventListener: (ev, fnc) => { handlers[sel] = fnc; }, disabled: false, className: '', textContent: '' }) };
    },
    applyBoundAgent: (name, key) => calls.bound.push([name, key]),
    detectDepartment: async (key, token) => { calls.detected.push([key, token]); return department; },
    applyCustomerServiceAgent: (key) => calls.cs.push(key),
    detectQaRole: async (key, token) => { calls.qaChecked.push([key, token, calls.posted.length]); return typeof qa === 'function' ? qa(key) : qa; },
    applyQaAgent: (key) => calls.qa.push(key),
    qaView: false, leaderView: false, syncMainTabs() { calls.tabs = (calls.tabs || 0) + 1; },
    pickAgentName: async (key, token, available) => { calls.picked.push([key, token, available]); },
    connectLiveChatLogin: async () => ({ accountKey: 'lc1', token: 'fresh', expiresAt: Date.now() + 3600_000 }),
  });
  vm.runInContext(['const LIVECHAT_LOGIN_BACKUP = "x";', loginCode, fn('liveChatAgentTokens'), fn('saveLiveChatLogin'), fn('forgetLiveChatLogin'), fn('dropLiveChatToken'), fn('postAgentLogin'), fn('requireAgentLogin')].join('\n'), context);
  return { context, calls, handlers, session, run: () => vm.runInContext('requireAgentLogin()', context) };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const future = String(Date.now() + 3600_000);

test('a login the server already knows gets its name straight away, with no panel', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: true, bound: true, name: '96 Teh' }] });
  await h.run();
  assert.deepEqual(h.calls.bound, [['96 Teh', 'lc1']]);
  assert.deepEqual(h.calls.posted, [{ accountKey: 'lc1', agentToken: 'tok' }]);
  assert.equal(h.calls.panels.length, 0);
});

test('a new login goes to the one-time name choice with the names the server offered', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc2': 'tok2', 'ca-livechat-agent-token-expiry:lc2': future }, serverReplies: [{ ok: true, bound: false, available: ['96 Mexha'] }] });
  await h.run();
  assert.deepEqual(h.calls.picked, [['lc2', 'tok2', ['96 Mexha']]]);
  assert.deepEqual(h.calls.bound, []);
});

test('a widget installed in one LiveChat account ignores a login stored for the other', async () => {
  const h = harness({ configured: 'lc2', stored: { 'ca-livechat-agent-token:lc1': 'wrong', 'ca-livechat-agent-token-expiry:lc1': future, 'ca-livechat-agent-token:lc2': 'right', 'ca-livechat-agent-token-expiry:lc2': future }, serverReplies: [{ ok: true, bound: true, name: 'A' }] });
  await h.run();
  assert.deepEqual(h.calls.posted.map((p) => [p.accountKey, p.agentToken]), [['lc2', 'right']]);
});

test('reconnecting a lookup stays in its requested workspace even when another workspace has a stored login', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'other', 'ca-livechat-agent-token-expiry:lc1': future, 'ca-livechat-agent-token:lc2': 'right', 'ca-livechat-agent-token-expiry:lc2': future }, serverReplies: [{ ok: true, bound: true, name: 'A' }] });
  await h.context.requireAgentLogin('lc2');
  assert.deepEqual(h.calls.posted.map((p) => [p.accountKey, p.agentToken]), [['lc2', 'right']]);
});

test('an expired login is dropped, the agent is asked to connect again, and the new login is used', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'old', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: false, loginExpired: true, error: 'LiveChat login expired' }, { ok: true, bound: true, name: '96 Edwin' }] });
  const done = h.run();
  await tick(); await tick();
  assert.equal(h.session.has('ca-livechat-agent-token:lc1'), false, 'the stale token is gone');
  assert.match(h.calls.panels.at(-1), /Connect LiveChat/);
  assert.match(h.calls.panels.at(-1), /LiveChat login expired/);
  await h.handlers['#agentLoginConnect']();
  await done;
  assert.deepEqual(h.calls.posted.map((p) => p.agentToken), ['old', 'fresh']);
  assert.deepEqual(h.calls.bound, [['96 Edwin', 'lc1']]);
});

const settled = async (done) => { for (let i = 0; i < 200 && !done(); i++) await tick(); };
const busyReply = { ok: false, temporary: true, error: 'LiveChat could not check your login just now. Try again in a moment.' };

test('a hiccup during the login check is tried again quietly: the agent never sees a sign-in screen', async () => {
  for (const hiccup of [new Error('offline'), busyReply, { ok: false, error: 'Lark is busy' }]) {
    const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [hiccup, { ok: true, bound: true, name: 'X' }] });
    await h.run();
    assert.deepEqual(h.calls.bound, [['X', 'lc1']]);
    assert.equal(h.calls.panels.length, 0);
    assert.deepEqual(h.calls.waits, [3000]);
    assert.equal(h.session.get('ca-livechat-agent-token:lc1'), 'tok');
    assert.equal(h.calls.logs.length, 1, 'the reason is in Diagnostics');
  }
});

test('the quiet tries stop: three, with longer waits each time, and none once 45 s have passed', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: Array(4).fill(busyReply) });
  h.run();
  await settled(() => h.calls.panels.length);
  assert.deepEqual(h.calls.waits, [3000, 8000, 20000]);
  assert.equal(h.calls.posted.length, 4);
  const start = Date.now(); let asked = 0;
  const slow = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': String(start + 3600_000) }, serverReplies: [busyReply] });
  slow.context.Date = { now: () => (asked ? start + 46_000 : start) };
  slow.context.detectDepartment = async () => { asked += 1; return ''; };
  slow.run();
  await settled(() => slow.calls.panels.length);
  assert.deepEqual(slow.calls.waits, [], 'a server that hangs does not keep the agent waiting for minutes');
});

test('a refused login and a login table that is not set up are not hiccups: the panel comes at once', async () => {
  for (const reply of [{ ok: false, loginExpired: true, error: 'expired' }, { ok: false, notConfigured: true, error: 'not set up' }]) {
    const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [reply] });
    h.run();
    await settled(() => h.calls.panels.length);
    assert.deepEqual(h.calls.waits, []);
    assert.equal(h.calls.posted.length, 1);
  }
});

test('an unreachable server offers Try again without throwing the stored login away', async () => {
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [...Array(5).fill(new Error('offline')), { ok: true, bound: true, name: 'X' }] });
  const done = h.run();
  await settled(() => h.calls.panels.length);
  assert.match(h.calls.panels.at(-1), /Try again/);
  assert.match(h.calls.panels.at(-1), /Couldn't check your login/);
  assert.match(h.calls.panels.at(-1), /still saved/);
  assert.doesNotMatch(h.calls.panels.at(-1), /Sign in with/, 'it does not look like a sign-out');
  await h.handlers['#agentLoginConnect']();
  await settled(() => h.calls.panels.length > 1);
  assert.equal(h.calls.posted.length, 5, 'one try per click');
  assert.equal(h.session.get('ca-livechat-agent-token:lc1'), 'tok');
  await h.handlers['#agentLoginConnect']();
  await done;
  assert.deepEqual(h.calls.bound, [['X', 'lc1']]);
});

test('while the sign-in waits, the badge says so instead of "No agent set"; once a name is known it shows the name', () => {
  const badge = { textContent: '', className: '' };
  const context = vm.createContext({ document: { getElementById: () => badge }, selectedAgent: '' });
  vm.runInContext(['let agentSigningIn = false;', fn('updateAgentBadge')].join(String.fromCharCode(10)), context);
  vm.runInContext('updateAgentBadge()', context);
  assert.match(badge.textContent, /No agent set/);
  assert.match(badge.className, /unset/);
  vm.runInContext('agentSigningIn = true; updateAgentBadge()', context);
  assert.match(badge.textContent, /Signing in with LiveChat/);
  assert.doesNotMatch(badge.className, /unset/);
  vm.runInContext("selectedAgent = '96 Mexha'; updateAgentBadge()", context);
  assert.match(badge.textContent, /96 Mexha/);
  assert.match(badge.className, /set/);
});

test('the sign-in request gives up after 25 s, and the waiting state starts and ends in the right places', () => {
  assert.match(fn('postAgentLogin'), /AbortSignal\.timeout\(25_000\)/);
  assert.match(fn('requireAgentLogin'), /agentSigningIn = true;\s*\n\s*updateAgentBadge\(\);/);
  assert.match(fn('applyBoundAgent'), /agentSigningIn = false;/);
  assert.match(fn('agentLoginPanel'), /agentSigningIn = false;/);
});

test('with the LiveChat login on, Settings never offers the name list, not even before the sign-in finishes', () => {
  const panel = app.slice(app.indexOf('function openSettingsPanel'), app.indexOf('function renderDiagnosticsLog'));
  assert.match(panel, /\$\{AGENT_LOGIN_LIVE\s*\n\s*\? `<div class="input settings-text" id="agentLockedName"/);
  assert.match(panel, /Signing in with LiveChat…/);
  assert.match(panel, /if \(AGENT_LOGIN_LIVE\) \{ overlay\.remove\(\); return; \}/);
});

function signOutHarness({ confirmed = true } = {}) {
  const calls = { ended: [], forgotten: [], removed: [], logs: [], login: 0, rendered: 0 };
  const context = vm.createContext({
    AGENT_KEY: 'rc-agent-name', selectedAgent: '96 Mexha', agentLocked: true, staleRecords: [1], activeChats: [],
    confirm: () => confirmed,
    endLiveChatRenewal: (key) => { assert.ok(!calls.forgotten.includes(key), 'ended while its key is still there'); calls.ended.push(key); },
    forgetLiveChatLogin: (key) => calls.forgotten.push(key),
    localStorage: { removeItem: (k) => calls.removed.push(k) },
    document: { getElementById: () => ({ remove() { calls.settingsClosed = true; } }) },
    updateAgentBadge() { calls.badge = true; }, renderNeedsAttentionPanel() { calls.rendered += 1; }, renderChats() { calls.rendered += 1; },
    logDiagnostic: (t) => calls.logs.push(t), requireAgentLogin: async () => { calls.login += 1; },
    qaView: false, leaderView: false, IS_EMBEDDED_APP: true, syncMainTabs() { calls.tabs = (calls.tabs || 0) + 1; },
  });
  vm.runInContext(['let unrecordedChats = [1, 2]; let unrecordedLoaded = true;', fn('signOutLiveChat')].join(String.fromCharCode(10)), context);
  return { calls, context, run: () => vm.runInContext('signOutLiveChat()', context), read: (code) => vm.runInContext(code, context) };
}

test('sign out forgets the login and the name, clears the lists, and brings the sign-in panel back', async () => {
  const h = signOutHarness();
  await h.run();
  assert.deepEqual(h.calls.ended, ['lc1', 'lc2'], 'a login that renews itself is ended on the server too');
  assert.deepEqual(h.calls.forgotten, ['lc1', 'lc2']);
  assert.deepEqual(h.calls.removed, ['rc-agent-name']);
  assert.equal(h.read('selectedAgent'), '');
  assert.equal(h.read('agentLocked'), false);
  assert.equal(h.read('unrecordedChats.length'), 0);
  assert.equal(h.read('staleRecords.length'), 0);
  assert.equal(h.calls.settingsClosed, true);
  assert.equal(h.calls.login, 1, 'the sign-in panel is asked for again');
  assert.ok(h.calls.rendered >= 2 && h.calls.badge);
  assert.match(h.calls.logs[0], /Signed out of LiveChat/);
});

test('declining the confirmation changes nothing', async () => {
  const h = signOutHarness({ confirmed: false });
  await h.run();
  assert.deepEqual(h.calls.forgotten, []);
  assert.equal(h.read('selectedAgent'), '96 Mexha');
  assert.equal(h.calls.login, 0);
});

test('Settings offers Sign out only once the name came from the login, and the button is wired', () => {
  const panel = app.slice(app.indexOf('function openSettingsPanel'), app.indexOf('function renderDiagnosticsLog'));
  assert.match(panel, /\$\{agentLocked \? `<button type="button" class="secondary-btn settings-signout" id="settingsSignOut">Sign out of LiveChat<\/button>` : ""\}/);
  assert.match(panel, /getElementById\("settingsSignOut"\)\?\.addEventListener\("click", \(\) => \{ signOutLiveChat\(\); \}\);/);
});

test('a Customer Service agent skips the agent-name step: no login request, no panel, straight to Tickets and Knowledge', async () => {
  const h = harness({ department: 'cs', stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [] });
  await h.run();
  assert.deepEqual(h.calls.detected, [['lc1', 'tok']]);
  assert.deepEqual(h.calls.cs, ['lc1']);
  assert.deepEqual(h.calls.posted, []);
  assert.deepEqual(h.calls.bound, []);
  assert.equal(h.calls.panels.length, 0);
});

test('a Retention agent, or one whose department could not be found, goes through the agent name as before', async () => {
  for (const department of ['rtn', '']) {
    const h = harness({ department, stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: true, bound: true, name: '96 Teh' }] });
    await h.run();
    assert.deepEqual(h.calls.detected, [['lc1', 'tok']]);
    assert.deepEqual(h.calls.cs, []);
    assert.deepEqual(h.calls.bound, [['96 Teh', 'lc1']]);
  }
});

test('a login marked QA with a name keeps it for the chats they cover; without one they may choose or skip (no panel of their own)', async () => {
  const bound = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: true, bound: true, name: '96 Teh' }], qa: true });
  await bound.run();
  assert.deepEqual(bound.calls.bound, [['96 Teh', 'lc1']]);
  assert.deepEqual(bound.calls.qa, ['lc1']);
  assert.deepEqual(bound.calls.picked, []);
  const h = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: true, bound: false, available: ['96 Mexha'] }], qa: true });
  await h.run();
  assert.deepEqual(h.calls.picked, [['lc1', 'tok', ['96 Mexha']]], 'a QA person without a name is offered the free names');
  assert.deepEqual(h.calls.qa, ['lc1'], 'and reaches the QA view once they chose or skipped');
  assert.deepEqual(h.calls.qaChecked, [['lc1', 'tok', 0]], 'asked before the login answer came back');
});

test('an ordinary agent is unaffected by the QA check, even when it fails to answer', async () => {
  const known = harness({ stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [{ ok: true, bound: true, name: '96 Teh' }], qa: false });
  await known.run();
  assert.deepEqual(known.calls.bound, [['96 Teh', 'lc1']]);
  assert.deepEqual(known.calls.qa, []);
  const fresh = harness({ stored: { 'ca-livechat-agent-token:lc2': 'tok2', 'ca-livechat-agent-token-expiry:lc2': future }, serverReplies: [{ ok: true, bound: false, available: ['96 Mexha'] }], qa: false });
  await fresh.run();
  assert.deepEqual(fresh.calls.picked.map((p) => p[0]), ['lc2']);
});

test('the QA check itself never throws or blocks: no answer, a refusal or a switched-off view all mean "not QA"', async () => {
  const code = [app.match(/const QA_VIEW_LIVE = [^\n]+;/)[0], fn('detectQaRole')].join(String.fromCharCode(10));
  const run = async (fetchImpl, search = '', embedded = true) => {
    const context = vm.createContext({ URLSearchParams, location: { search }, AbortSignal, JSON, Boolean, fetch: fetchImpl, IS_EMBEDDED_APP: embedded });
    vm.runInContext(code, context);
    return vm.runInContext("detectQaRole('lc1', 'tok')", context);
  };
  const seen = [];
  assert.equal(await run(async (url, options) => { seen.push([url, JSON.parse(options.body)]); return { json: async () => ({ ok: true, qa: true }) }; }), true);
  assert.deepEqual(seen, [['/qa-role', { accountKey: 'lc1', agentToken: 'tok' }]]);
  assert.equal(await run(async () => ({ json: async () => ({ ok: true, qa: false }) })), false);
  assert.equal(await run(async () => ({ json: async () => ({ ok: false, loginExpired: true }) })), false);
  assert.equal(await run(async () => { throw new Error('offline'); }), false);
  assert.equal(await run(async () => ({ json: async () => { throw new Error('not json'); } })), false);
  let asked = 0;
  assert.equal(await run(async () => { asked += 1; return { json: async () => ({ ok: true, qa: true }) }; }, '?qaView=0'), false, 'the off switch');
  assert.equal(asked, 0, 'and it does not even ask');
  assert.equal(await run(async () => { asked += 1; return { json: async () => ({ ok: true, qa: true }) }; }, '', false), false, 'the admin preview is never turned into the QA view by a login');
  assert.equal(asked, 0, 'and it does not even ask');
});

test('Leader: signs in as an ordinary agent with their own name and tabs, and gets the QA tab beside them', async () => {
  const reply = { ok: true, bound: true, name: '96 Lead' };
  const h = harness({ qa: 'leader', stored: { 'ca-livechat-agent-token:lc1': 'tok', 'ca-livechat-agent-token-expiry:lc1': future }, serverReplies: [reply] });
  await h.run();
  assert.deepEqual([h.calls.bound, h.calls.qa, h.context.leaderView, h.context.qaView, h.calls.tabs], [[['96 Lead', 'lc1']], [], true, false, 1]);
  const out = signOutHarness();
  out.context.leaderView = true;
  await out.run();
  assert.equal(out.read('leaderView'), false, 'signing out takes the QA tab away');
  const code = [app.match(/const QA_VIEW_LIVE = [^\n]+;/)[0], fn('detectQaRole')].join('\n');
  const ask = (data) => vm.runInNewContext(`${code}\ndetectQaRole('lc1', 'tok')`, { URLSearchParams, location: { search: '' }, AbortSignal, JSON, Boolean, IS_EMBEDDED_APP: true, fetch: async () => ({ json: async () => data }) });
  assert.equal(await ask({ ok: true, qa: false, leader: true }), 'leader');
  assert.equal(await ask({ ok: true, qa: true, leader: true }), 'leader', 'marked both: their chats must be logged');
  assert.equal(await ask({ ok: false, leader: true }), false);
});

test('signing out of a QA view puts the tabs back for the next sign-in', async () => {
  const h = signOutHarness();
  h.context.qaView = true;
  await h.run();
  assert.equal(h.read('qaView'), false);
  assert.equal(h.calls.tabs, 1, 'the tabs are redrawn without the QA view');
});

const CLIENTS = [{ key: 'lc1', clientId: 'c1' }, { key: 'lc2', clientId: 'c2' }];
const REDIRECT = 'https://app.test/blast/oauth.html';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loginWorld({ last = '', blockAfter = Infinity } = {}) {
  const opened = [];
  const popups = [];
  const listeners = [];
  const progress = [];
  const store = new Map(last ? [['rc-last-livechat-account', last]] : []);
  let n = 0;
  // A simulated clock: how busy the computer is does not matter, and no timer is left running.
  let now = 0; let timers = [];
  const timer = (every) => (run, ms) => { const item = { run, at: now + ms, every: every ? ms : 0 }; timers.push(item); return item; };
  const stop = (item) => { timers = timers.filter((other) => other !== item); };
  const pass = (ms) => { const end = now + ms; for (;;) { const next = timers.filter((item) => item.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break; now = next.at; if (next.every) next.at += next.every; else stop(next); next.run(); } now = end; };
  const context = vm.createContext({
    URL, URLSearchParams, Promise, Error, Number, Boolean, Array, setInterval: timer(true), clearInterval: stop, setTimeout: timer(false),
    LOGIN_POPUP_POLL_MS: 5, LOGIN_POPUP_GRACE_MS: 15, location: { origin: 'https://app.test' },
    crypto: { randomUUID: () => `state-${++n}` },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    window: {
      addEventListener: (type, handler) => listeners.push(handler),
      removeEventListener: (type, handler) => { const i = listeners.indexOf(handler); if (i >= 0) listeners.splice(i, 1); },
      open: (url) => { if (opened.length >= blockAfter) return null; const popup = { closed: false }; opened.push(String(url)); popups.push(popup); return popup; },
    },
  });
  vm.runInContext(['const LAST_LIVECHAT_ACCOUNT_KEY = "rc-last-livechat-account";', fn('rememberLiveChatAccount'), fn('accountsLastUsedFirst'), fn('connectLiveChatLogin')].join('\n'), context);
  const clientOf = (url) => new URL(url).searchParams.get('client_id');
  const stateOf = (url) => new URL(url).searchParams.get('state');
  const reply = (index, type = 'SUCCESS', extra = {}) => listeners.slice().forEach((handler) => handler({ origin: 'https://app.test', data: { source: 'ca-livechat-oauth', state: stateOf(opened[index]), type, token: 'tok', expiresAt: 123, ...extra } }));
  const connect = (proof = null) => vm.runInContext('connectLiveChatLogin', context)(CLIENTS, REDIRECT, (text) => progress.push(text), proof);
  return { opened, popups, store, progress, clientOf, reply, connect, listeners, pass };
}

test('LiveChat login: account 1 first by default; the account that signs in is remembered and tried first next time', async () => {
  const w = loginWorld();
  const login = w.connect();
  assert.equal(w.clientOf(w.opened[0]), 'c1');
  w.reply(0);
  const result = await login;
  assert.equal(result.accountKey, 'lc1');
  assert.equal(w.store.get('rc-last-livechat-account'), 'lc1');
  assert.equal(w.listeners.length, 0, 'the listener is removed');
  const second = loginWorld({ last: 'lc2' });
  const secondLogin = second.connect();
  assert.equal(second.clientOf(second.opened[0]), 'c2', 'the remembered account goes first');
  second.reply(0);
  await secondLogin;
});

test('LiveChat login: account 1 shows its error page and the window is closed -> account 2 opens by itself and its login is used', async () => {
  const w = loginWorld();
  const login = w.connect();
  w.popups[0].closed = true;
  w.pass(80);
  assert.equal(w.opened.length, 2);
  assert.equal(w.clientOf(w.opened[1]), 'c2');
  assert.match(w.progress.at(-1), /other LiveChat workspace/);
  w.reply(1);
  const result = await login;
  assert.equal(result.accountKey, 'lc2');
  assert.equal(w.store.get('rc-last-livechat-account'), 'lc2');
});

test('LiveChat login: a refusal sent back to the page also moves on to the other account; a late answer from the first window is ignored', async () => {
  const w = loginWorld();
  const login = w.connect();
  w.reply(0, 'ERROR', { error: 'access_denied' });
  assert.equal(w.opened.length, 2);
  w.reply(0);
  w.reply(1);
  assert.equal((await login).accountKey, 'lc2');
});

test('LiveChat login: both windows closed without a login says so; an answer arriving just after the window closes still counts', async () => {
  const w = loginWorld();
  const failed = w.connect();
  w.popups[0].closed = true;
  w.pass(80);
  w.popups[1].closed = true;
  w.pass(80);
  await assert.rejects(failed, /window was closed before the login finished/);
  const late = loginWorld();
  const login = late.connect();
  late.popups[0].closed = true;
  late.pass(8);
  late.reply(0);
  assert.equal((await login).accountKey, 'lc1');
  late.pass(40);
  assert.equal(late.opened.length, 1, 'no second window was opened');
});

test('LiveChat login: a browser that blocks the next window gets a clear message, and the next click starts with that account', async () => {
  const w = loginWorld({ blockAfter: 1 });
  const failed = w.connect();
  w.popups[0].closed = true;
  w.pass(80);
  await assert.rejects(failed, /blocked the next LiveChat window\. Click Connect LiveChat to continue/);
  assert.equal(w.store.get('rc-last-livechat-account'), 'lc2');
  const retry = loginWorld({ last: 'lc2' });
  const retryLogin = retry.connect();
  assert.equal(retry.clientOf(retry.opened[0]), 'c2');
  retry.reply(0);
  await retryLogin;
});

test('LiveChat login: when LiveChat only shows its own error page, closing the windows always ends at the normal login', async () => {
  const kind = (url) => { const q = new URL(url).searchParams; return [q.get('client_id'), q.get('response_type'), q.get('code_challenge_method')]; };
  const proof = { verifier: 'v', challenge: 'c', refused: false, closedFor: [] };
  // The browser blocks every window that does not come straight from a click, so each click opens one.
  const seen = []; let last = '';
  for (let click = 0; click < 4; click += 1) {
    const w = loginWorld({ blockAfter: 1, ...(last ? { last } : {}) });
    const login = w.connect(proof); login.catch(() => {});
    seen.push(kind(w.opened[0]));
    assert.match(w.progress[0], /If it shows an error, close that window/);
    w.popups[0].closed = true; w.pass(80);
    await assert.rejects(login);
    last = w.store.get('rc-last-livechat-account');
  }
  assert.deepEqual(seen.slice(0, 2), [['c1', 'code', 'S256'], ['c2', 'code', 'S256']], 'each account is first asked for a login that renews itself');
  assert.deepEqual(seen.slice(2).map((item) => item[1]), ['token', 'token'], 'then the normal way');
});
