import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];

test('sweep retry delay doubles from 8 s and caps at 5 minutes', () => {
  const context = vm.createContext({ PENDING_SWEEP_MS: 8000, SWEEP_BACKOFF_CAP_MS: 300000 });
  vm.runInContext(fn('nextSweepDelay'), context);
  const delays = [1, 2, 3, 4, 5, 6, 7, 8, 12].map((n) => vm.runInContext(`nextSweepDelay(${n})`, context));
  assert.deepEqual(delays, [8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000, 300000]);
});

function tab(storage, clock, tabId, extra = {}) {
  const context = vm.createContext({
    PENDING_SWEEP_MS: 8000, SWEEP_TAB_ID: tabId, currentLiveChatAccount: 'lc1', selectedAgent: 'Agent A',
    Date: { now: () => clock.now }, JSON, localStorage: storage, ...extra,
  });
  vm.runInContext(fn('holdsSweepLease'), context);
  return () => vm.runInContext('holdsSweepLease()', context);
}
const makeStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m }; };

test('only one tab holds the sweep lease; another takes over after it expires', () => {
  const storage = makeStorage(), clock = { now: 1_000_000 };
  const tabA = tab(storage, clock, 'A'), tabB = tab(storage, clock, 'B');
  assert.equal(tabA(), true);
  assert.equal(tabB(), false, 'second tab skips while the first is alive');
  clock.now += 8000;
  assert.equal(tabA(), true, 'the holder renews every sweep');
  assert.equal(tabB(), false);
  clock.now += 8000 * 3 + 1;
  assert.equal(tabB(), true, 'the other tab takes over once the lease lapses');
  assert.equal(tabA(), false);
});

test('leases are per LiveChat account, so LC1 and LC2 tabs each get a sweeper', () => {
  const storage = makeStorage(), clock = { now: 5_000_000 };
  const lc1 = tab(storage, clock, 'A', { currentLiveChatAccount: 'lc1' });
  const lc2 = tab(storage, clock, 'B', { currentLiveChatAccount: 'lc2' });
  assert.equal(lc1(), true);
  assert.equal(lc2(), true);
});

test('with unusable storage the sweep still runs (previous behaviour) instead of silently stopping', () => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(tab(broken, { now: 1 }, 'A')(), true);
});

function sweepHarness({ succeedOnAttempt = Infinity } = {}) {
  const clock = { now: 10_000_000 };
  const st = {};
  const submits = [];
  const context = vm.createContext({
    PENDING_SWEEP_MS: 8000, SWEEP_BACKOFF_CAP_MS: 300000, Date: { now: () => clock.now }, JSON, AGENT_LOGIN_LIVE: false,
    activeChats: [], state: st, isLoggingPaused: () => false, currentLiveChatAccount: 'lc1', selectedAgent: 'Agent A',
    document: { hidden: false },
    loadPersistedState: () => ({ c1: { chatOpen: false, logged: !!st.c1?.logged, liveChatAccount: 'lc1', caOwner: 'Agent A', caRecordId: 'rec1', inquiry: [], status: '' } }),
    markStateSynced() {}, renderNeedsAttentionPanel() {}, checkChatStatus: async () => {},
    holdsSweepLease: () => true,
    submitRecord: async (chatId) => {
      submits.push(clock.now);
      if (submits.length >= succeedOnAttempt) st[chatId].logged = true;
      else st[chatId].autoRecordError = 'Lark is throttling';
    },
  });
  vm.runInContext([fn('nextSweepDelay'), fn('sweepSignature'), fn('agentActed'), fn('agentTouchedChat'), 'function logCaseOrigin() {}', fn('sweepPendingChats')].join('\n'), context);
  return { clock, st, submits, context, sweep: () => vm.runInContext('sweepPendingChats()', context) };
}

test('a closed-but-unrecorded chat backs off instead of writing to Lark every 8 s forever', async () => {
  const h = sweepHarness();
  for (let tick = 0; tick < 75; tick++) { await h.sweep(); h.clock.now += 8000; }
  assert.ok(h.submits.length >= 6 && h.submits.length <= 12, `expected ~9 attempts in 10 min, saw ${h.submits.length}`);
  const gaps = h.submits.slice(1).map((t, i) => t - h.submits[i]);
  assert.ok(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]), `gaps never shrink: ${gaps}`);
  assert.ok(gaps.at(-1) <= 300000 + 8000, 'capped near 5 minutes');
});

test('a supervised chat is never submitted by the background sweep after it closes', async () => {
  const h = sweepHarness();
  h.st.c1 = { lookupReadOnly: true, chatOpen: false, username: 'player', caRecordId: 'recPrevious' };
  for (let tick = 0; tick < 10; tick++) { await h.sweep(); h.clock.now += 8000; }
  assert.equal(h.submits.length, 0);
  assert.equal(h.st.c1.caRecordId, 'recPrevious');
});

test('editing the card (new signature) retries immediately instead of waiting out the backoff', async () => {
  const h = sweepHarness();
  await h.sweep(); h.clock.now += 8000;
  await h.sweep(); h.clock.now += 8000;
  const before = h.submits.length;
  await h.sweep();
  assert.equal(h.submits.length, before);
  h.st.c1.inquiry = ['Deposit']; h.st.c1.status = 'Solved';
  await h.sweep();
  assert.equal(h.submits.length, before + 1, 'retried at once');
});

test('a chat the agent never worked is not retried, and a flag left by an older version is cleared', async () => {
  const h = sweepHarness();
  h.context.loadPersistedState = () => ({ c1: { chatOpen: false, logged: false, liveChatAccount: 'lc1', username: 'nizamawsb', inquiry: [], status: '', autoRecordError: 'missing: look up the username' } });
  for (let tick = 0; tick < 5; tick++) { await h.sweep(); h.clock.now += 8000; }
  assert.equal(h.submits.length, 0, 'never submitted');
  assert.equal(h.st.c1.autoRecordError, '', 'old flag cleared');
});

test('a successful record clears the backoff and stops retrying', async () => {
  const h = sweepHarness({ succeedOnAttempt: 3 });
  for (let tick = 0; tick < 40; tick++) { await h.sweep(); h.clock.now += 8000; }
  assert.equal(h.submits.length, 3);
  assert.equal(h.st.c1.sweepRetry, undefined);
});

test('the focused chat is skipped while the widget is visible, but swept while it is hidden', async () => {
  const h = sweepHarness();
  h.context.activeChats = [{ chatId: 'c1' }];
  await h.sweep();
  assert.equal(h.submits.length, 0, 'visible: its own tight poll covers it');
  h.context.document.hidden = true;
  await h.sweep();
  assert.equal(h.submits.length, 1, 'hidden: the sweep covers it so background auto-record keeps working');
});

test('an open chat that is not on screen is asked about every second sweep, not on each one', async () => {
  const h = sweepHarness();
  const asked = [];
  vm.runInContext('const SWEEP_STATUS_MS = 15000; const sweepCheckedAt = new Map();', h.context);
  h.context.loadPersistedState = () => ({ c1: { chatOpen: true, liveChatAccount: 'lc1' }, c2: { chatOpen: true, liveChatAccount: 'lc1' } });
  h.context.checkChatStatus = async (chatId) => { asked.push(chatId); };
  for (let tick = 0; tick < 8; tick++) { await h.sweep(); h.clock.now += 8000; }
  assert.deepEqual(asked, ['c1', 'c2', 'c1', 'c2', 'c1', 'c2', 'c1', 'c2'], '4 checks each in 64 s');
});

test('when LiveChat is limiting requests, every chat check waits 10 s, and nothing is taken for closed', async () => {
  const clock = { now: 1_000_000 };
  let calls = 0; let answer = { ok: true, isActive: null, isTelegram: null, limited: true, error: 'LiveChat is limiting requests just now.' };
  const st = { c1: { chatOpen: true, chatUrl: 'https://my.livechatinc.com/chats/C1/T1' }, c2: { chatOpen: true, chatUrl: 'https://my.livechatinc.com/chats/C2/T2' } };
  const context = vm.createContext({ state: st, JSON, Date: { now: () => clock.now }, currentLiveChatAccount: 'lc1', activeChats: [],
    firstCheckLoggedFor: new Set(), errorLoggedFor: new Set(), rawStatusDebugLoggedFor: new Set(), closeStatusEvidenceByChat: new Map(),
    setCurrentLiveChatAccount() {}, saveLinkToRecord() {}, checkLastUsername() {}, renderChats() {}, logDiagnostic() {}, renderNeedsAttentionPanel() {},
    submitRecord: async () => { throw new Error('must not record'); },
    fetch: async () => { calls += 1; return { json: async () => answer }; } });
  vm.runInContext('const CHAT_STATUS_POLL_MS = 5000, CLOSE_STATUS_CONFIRMATIONS = 2, CHAT_STATUS_LIMITED_PAUSE_MS = 10000; let chatStatusPausedUntil = 0;\n' + fn('checkChatStatus'), context);
  const check = (id) => vm.runInContext(`checkChatStatus('${id}')`, context);
  await check('c1'); await check('c2'); clock.now += 9_999; await check('c1');
  assert.equal(calls, 1);
  assert.equal(st.c1.chatOpen, true);
  answer = { ok: true, isActive: true, isTelegram: null };
  clock.now += 1; await check('c1'); await check('c2');
  assert.equal(calls, 3, 'and then carries on');
});

test('the chat-status tick is skipped while the widget is hidden and runs once when it becomes visible', () => {
  const checks = [];
  let interval;
  const st = { c1: { chatOpen: true, logged: false } };
  const context = vm.createContext({
    state: st, document: { hidden: true }, CHAT_STATUS_POLL_MS: 5000, chatStatusPollTimer: null,
    checkChatStatus: (id) => checks.push(id), setInterval: (f) => { interval = f; return 1; }, clearInterval() {},
  });
  vm.runInContext(['let chatStatusPollTick = null;', fn('stopChatStatusPolling'), fn('startChatStatusPolling')].join('\n'), context);
  vm.runInContext("startChatStatusPolling('c1')", context);
  interval(); interval();
  assert.equal(checks.length, 0, 'no calls while hidden');
  context.document.hidden = false;
  vm.runInContext('chatStatusPollTick()', context);
  assert.equal(checks.length, 1, 'one immediate check on becoming visible');
  interval();
  assert.equal(checks.length, 2, 'normal ticks resume');
});

test('fetchBonusRow passes caseRowError through, so the widget shows results plus a warning', async () => {
  const body = { ok: true, row: { vipBooster: 'Eligible' }, otherBrands: [], lookupWarnings: [], caRecordId: null, justCreated: false,
    caseRowError: 'Case row not saved — press Look Up again (the results below are still valid).' };
  const context = vm.createContext({
    previewMode: false, JSON, Promise, waitBeforeLookupRetry: async () => {}, currentLiveChatAccount: 'lc1', liveChatAgentTokens: () => ({ lc1: 'test-token' }),
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }),
  });
  vm.runInContext(fn('fetchBonusRow'), context);
  const result = await vm.runInContext("fetchBonusRow('p1','PP','https://my.livechatinc.com/chats/A/B',false,'Agent A',null,undefined)", context);
  assert.equal(result.row.vipBooster, 'Eligible');
  assert.equal(result.caRecordId, null);
  assert.match(result.caseRowError, /Look Up again/);
  assert.match(app, /if \(caseRowError\) \{\s*lookupSay\(/);
});

function linkSaveHarness({ fail }) {
  const clock = { now: 20_000_000 };
  const s = { caRecordId: 'rec1', chatUrl: 'https://my.livechatinc.com/chats/A/B', caLinkSaved: false, logged: false };
  const calls = [], logs = [];
  const context = vm.createContext({
    PENDING_SWEEP_MS: 8000, SWEEP_BACKOFF_CAP_MS: 300000, Date: { now: () => clock.now }, JSON, AGENT_LOGIN_LIVE: false, Math, Set,
    state: { c1: s }, linkSaveInFlight: new Set(), selectedAgent: 'Agent A', currentLiveChatAccount: 'lc1', ownsCaseRecord: () => true,
    logDiagnostic: (m) => logs.push(m),
    fetch: async () => { calls.push(clock.now); return { json: async () => (fail() ? { ok: false, error: 'throttled' } : { ok: true }) }; },
  });
  vm.runInContext([fn('nextSweepDelay'), fn('saveLinkToRecord')].join('\n'), context);
  return { clock, s, calls, logs, tick: () => vm.runInContext("saveLinkToRecord('c1')", context) };
}

test('a failing link save is retried with exponential backoff, not on every 2 s tick', async () => {
  const h = linkSaveHarness({ fail: () => true });
  for (let t = 0; t < 150; t++) { await h.tick(); h.clock.now += 2000; }
  assert.ok(h.calls.length >= 5 && h.calls.length <= 9, `expected ~7 attempts in 5 min, saw ${h.calls.length}`);
  assert.equal(h.logs.length, h.calls.length, 'one diagnostic per attempt, not one per tick');
  const gaps = h.calls.slice(1).map((c, i) => c - h.calls[i]);
  assert.ok(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]), `gaps never shrink: ${gaps}`);
});

test('a successful link save clears the backoff and stops calling', async () => {
  let failing = true;
  const h = linkSaveHarness({ fail: () => failing });
  await h.tick(); h.clock.now += 8000; failing = false;
  await h.tick();
  assert.equal(h.s.caLinkSaved, true);
  assert.equal(h.s.linkSaveRetry, undefined);
  const calls = h.calls.length;
  await h.tick(); await h.tick();
  assert.equal(h.calls.length, calls, 'saved: no further calls');
});

test('a different record or link retries immediately despite a pending backoff', async () => {
  const h = linkSaveHarness({ fail: () => true });
  await h.tick();
  await h.tick();
  assert.equal(h.calls.length, 1, 'still backing off for the same record+link');
  h.s.chatUrl = 'https://my.livechatinc.com/chats/A/NEWTHREAD';
  await h.tick();
  assert.equal(h.calls.length, 2, 'new link: tried right away');
  h.s.caRecordId = 'rec2';
  await h.tick();
  assert.equal(h.calls.length, 3, 'new record: tried right away');
});

function saveHarness() {
  const clock = { now: 30_000_000 };
  const store = new Map();
  const counts = { get: 0, set: 0 };
  const localStorage = {
    getItem: (k) => { counts.get++; return store.has(k) ? store.get(k) : null; },
    setItem: (k, v) => { counts.set++; store.set(k, String(v)); },
  };
  const state = { c1: { username: 'a', brand: 'PP', inquiry: [], logged: false }, c2: { username: 'b', brand: 'MY', inquiry: [], logged: false } };
  const context = vm.createContext({
    state, localStorage, JSON, Date: { now: () => clock.now }, Object, STATE_STORAGE_KEY: 'rc-chat-state', STATE_MAX_AGE_MS: 7 * 86400000,
    lastSyncedJson: new Map(), knownBrandFor: new Map(), renderNeedsAttentionPanel() {},
  });
  vm.runInContext([fn('stateSnapshot'), fn('persistableState'), fn('markStateSynced'), fn('keepBrand'), fn('hasLocalStateChanges'), fn('saveState')].join('\n')
    .replace(/^/, 'let storageDirty = true; let lastFullStateSyncAt = 0; const FULL_STATE_SYNC_MS = 60000;\n'), context);
  return { clock, store, counts, state, context, save: () => vm.runInContext('saveState()', context) };
}

test('saveState touches localStorage only when something changed, another tab wrote, or a minute passed', () => {
  const h = saveHarness();
  h.save();
  assert.equal(h.counts.set, 1);
  const stored = JSON.parse(h.store.get('rc-chat-state'));
  assert.deepEqual(Object.keys(stored).sort(), ['c1', 'c2']);

  const getsAfterSync = h.counts.get, setsAfterSync = h.counts.set;
  for (let i = 0; i < 20; i++) { h.clock.now += 3000; h.save(); }
  const idleReads = h.counts.get - getsAfterSync;
  assert.ok(idleReads <= 2, `idle calls must not read storage every time (read ${idleReads}x in 60 s)`);
  assert.equal(h.counts.set, setsAfterSync, 'nothing changed: nothing written');

  h.state.c1.username = 'edited';
  const before = h.counts.set;
  h.save();
  assert.equal(h.counts.set, before + 1);
  assert.equal(JSON.parse(h.store.get('rc-chat-state')).c1.username, 'edited');
});

test('a storage event from another tab forces the next save to read and adopt its newer copy', () => {
  const h = saveHarness();
  h.save();
  const raw = JSON.parse(h.store.get('rc-chat-state'));
  raw.c2 = { ...raw.c2, username: 'changed-by-other-tab', _savedAt: h.clock.now + 1 };
  h.store.set('rc-chat-state', JSON.stringify(raw));
  h.clock.now += 3000;
  h.save();
  assert.equal(h.state.c2.username, 'b', 'without the storage event the idle tab does not read (cheap path)');
  vm.runInContext('storageDirty = true', h.context);
  h.save();
  assert.equal(h.state.c2.username, 'changed-by-other-tab', 'adopted once the event says another tab wrote');
});

test('the 60 s safety net still reads storage even if no storage event arrived', () => {
  const h = saveHarness();
  h.save();
  const raw = JSON.parse(h.store.get('rc-chat-state'));
  raw.c2 = { ...raw.c2, username: 'missed-event', _savedAt: h.clock.now + 1 };
  h.store.set('rc-chat-state', JSON.stringify(raw));
  h.clock.now += 61_000;
  h.save();
  assert.equal(h.state.c2.username, 'missed-event');
});

test('the storage listener marks storage dirty before saving', () => {
  assert.match(app, /if \(e\.key !== STATE_STORAGE_KEY\) return;\s*storageDirty = true;[^\n]*\s*saveState\(\);/);
});

test('active local case changes cannot extend its absolute 90-day retention', () => {
  const h = saveHarness();
  h.save();
  h.clock.now += 90 * 86400000;
  h.state.c1.inquiry = ['Unknown'];
  h.save();
  assert.equal(h.state.c1, undefined);
  assert.equal(JSON.parse(h.store.get('rc-chat-state')).c1, undefined);
});

test('loading removes expired local entries without removing fresh entries savedAt', () => {
  const h = saveHarness();
  const fresh = { username: 'fake', _savedAt: h.clock.now };
  h.store.set('rc-chat-state', JSON.stringify({ fresh, old: { _savedAt: 1 } }));
  h.clock.now += 7 * 86400000 - 1;
  vm.runInContext(fn('loadPersistedState'), h.context);
  const loaded = vm.runInContext('loadPersistedState()', h.context);
  assert.ok(loaded.fresh); assert.equal(loaded.old, undefined);
  assert.equal(JSON.parse(h.store.get('rc-chat-state')).fresh._savedAt, fresh._savedAt);
});

function refreshGuard(over = {}) {
  const NL = String.fromCharCode(10);
  const start = app.indexOf('window.deploymentRefreshBlocker = () => {');
  const block = app.slice(start, app.indexOf(NL, app.indexOf('window.canRefreshForDeployment = ', start)));
  const keys = over.sessionKeys || [];
  const context = vm.createContext({
    window: {}, blastRunInProgress: false, state: {}, recordSubmitInFlight: new Map(), linkSaveInFlight: new Set(),
    ticketCreateInFlight: new Set(), claimWriteInFlight: new Set(), ticketAttachmentsByChat: new Map(),
    sessionStorage: { length: keys.length, key: (i) => keys[i] }, document: { activeElement: null }, activeChats: [{ chatId: 'c1' }],
    Object, String, ...over.context,
  });
  vm.runInContext(block, context);
  return { ok: () => context.window.canRefreshForDeployment(), context };
}

test('automatic update reload: allowed only when nothing is in flight, queued, unsent, or being typed', () => {
  assert.equal(refreshGuard().ok(), true, 'idle widget');
  assert.equal(refreshGuard({ context: { blastRunInProgress: true } }).ok(), false, 'Blast running');
  assert.equal(refreshGuard({ context: { state: { c1: { lookupInFlight: true } } } }).ok(), false, 'lookup in flight');
  assert.equal(refreshGuard({ context: { state: { c1: { unclaimInFlight: true } } } }).ok(), false, 'unclaim in flight');
  assert.equal(refreshGuard({ sessionKeys: ['ca-livechat-engagement:queue:lc1'] }).ok(), false, 'Blast queue saved for recovery');
  assert.equal(refreshGuard({ sessionKeys: ['ca-livechat-engagement:queue-images:lc1', 'other'] }).ok(), true, 'an image store alone is not a queue');
  assert.equal(refreshGuard({ context: { document: { activeElement: { tagName: 'INPUT' } } } }).ok(), false, 'cursor in a field');
  assert.equal(refreshGuard({ context: { document: { activeElement: { tagName: 'BUTTON' } } } }).ok(), true, 'a focused button is fine');
});

test('automatic update reload waits for Lark writes still in progress and for an unsent typed username', () => {
  assert.equal(refreshGuard({ context: { recordSubmitInFlight: new Map([['c1', Promise.resolve()]]) } }).ok(), false, 'recording a chat');
  assert.equal(refreshGuard({ context: { linkSaveInFlight: new Set(['c1']) } }).ok(), false, 'saving a chat link');
  assert.equal(refreshGuard({ context: { state: { c1: { logged: false, usernameDraft: 'player99' } } } }).ok(), false, 'typed, not yet looked up');
  assert.equal(refreshGuard({ context: { state: { c1: { logged: true, usernameDraft: 'old' } } } }).ok(), true, 'a recorded chat does not block');
  assert.equal(refreshGuard({ context: { state: { c1: { logged: false, usernameDraft: '   ' } } } }).ok(), true, 'blank draft');
});

test('the app saves its state right before an update reload', () => {
  const NL = String.fromCharCode(10);
  const start = app.indexOf('window.prepareForDeploymentRefresh = () => {');
  const block = app.slice(start, app.indexOf(NL, start));
  let saved = 0;
  const context = vm.createContext({ window: {}, saveState: () => { saved += 1; } });
  vm.runInContext(block, context);
  context.window.prepareForDeploymentRefresh();
  assert.equal(saved, 1);
  context.saveState = () => { throw new Error('storage blocked'); };
  assert.doesNotThrow(() => context.window.prepareForDeploymentRefresh(), 'a save hiccup never blocks the reload');
});

test('update is also refused while a ticket is being created, a claim is being written, attachments are unsent, or a ticket form has typed input', () => {
  assert.equal(refreshGuard({ context: { ticketCreateInFlight: new Set(['c1']) } }).ok(), false, 'ticket create in flight');
  assert.equal(refreshGuard({ context: { claimWriteInFlight: new Set(['c1']) } }).ok(), false, 'bonus claim in flight');
  assert.equal(refreshGuard({ context: { ticketAttachmentsByChat: new Map([['c1', [{ name: 'receipt.png' }]]]) } }).ok(), false, 'files chosen but not sent (memory only)');
  assert.equal(refreshGuard({ context: { ticketAttachmentsByChat: new Map([['c1', []]]) } }).ok(), true, 'an emptied attachment list is fine');
  for (const field of ['queries', 'transactionId', 'paymentGateway', 'remarks']) {
    assert.equal(refreshGuard({ context: { state: { c1: { escalationSubmitted: false, escalation: { [field]: 'typed text' } } } } }).ok(), false, 'unsent ticket form: ' + field);
  }
  assert.equal(refreshGuard({ context: { state: { c1: { escalationSubmitted: true, escalation: { queries: 'Deposit' } } } } }).ok(), true, 'a raised ticket does not block');
  assert.equal(refreshGuard({ context: { state: { c1: { escalationSubmitted: false, escalation: { memberUserId: 'auto', brand: 'PP', amount: '18', queries: '   ' } } } } }).ok(), true, 'auto-filled fields and blanks do not block');
});

test('the in-flight sets are added before the request and removed in a finally (so a failure cannot leave a stuck blocker)', () => {
  assert.match(app, /ticketCreateInFlight\.add\(chatId\);\s*try \{/);
  assert.match(app, /\} finally \{\s*ticketCreateInFlight\.delete\(chatId\);\s*\}/);
  assert.match(app, /claimWriteInFlight\.add\(chatId\);\s*try \{/);
  assert.match(app, /\} finally \{\s*claimWriteInFlight\.delete\(chatId\);\s*\}/);
});

function refreshButton(over = {}) {
  const NL = String.fromCharCode(10);
  const fnStart = app.indexOf('function handleRefreshClick() {');
  const handler = app.slice(fnStart, app.indexOf(NL + '}', fnStart) + 2);
  const guardStart = app.indexOf('window.deploymentRefreshBlocker = () => {');
  const guard = app.slice(guardStart, app.indexOf(NL, app.indexOf('window.canRefreshForDeployment = ', guardStart)));
  const log = { toasts: [], reloads: 0, prepared: 0, dropdown: [], renders: 0 };
  const win = { deploymentUpdatePending: () => !!over.pending, prepareForDeploymentRefresh: () => { log.prepared += 1; },
    reloadForDeploymentUpdate: () => { log.reloads += 1; return over.reloadResult || 'reloaded'; } };
  const context = vm.createContext({
    window: win, blastRunInProgress: false, state: {}, recordSubmitInFlight: new Map(), linkSaveInFlight: new Set(),
    ticketCreateInFlight: new Set(), claimWriteInFlight: new Set(), ticketAttachmentsByChat: new Map(),
    sessionStorage: { length: 0, key: () => null }, document: { activeElement: { tagName: 'BUTTON' } }, Object, String,
    showChatToast: (message, kind) => log.toasts.push([message, kind]),
    refreshDropdownOptions: (o) => log.dropdown.push(o),
    fetchUnrecordedChats: () => { log.unrecordedReads = (log.unrecordedReads || 0) + 1; },
    liveWidget: null, setStatus() {}, renderChats() { log.renders += 1; }, activeChats: [], applyProfile() {},
    ...over.context,
  });
  vm.runInContext(guard + NL + handler, context);
  return { log, context, click: () => vm.runInContext('handleRefreshClick()', context) };
}

test('refresh button with an update pending and the widget safe: saves state, reloads ONCE, and does nothing else', () => {
  const b = refreshButton({ pending: true });
  b.click();
  assert.equal(b.log.prepared, 1, 'state saved first');
  assert.equal(b.log.reloads, 1);
  assert.equal(b.log.dropdown.length, 0, 'the normal refresh is skipped: the page is reloading anyway');
  assert.equal(b.log.toasts.length, 0);
});

test('refresh button with an update pending but BUSY (each blocker): no reload, nothing saved, and a toast saying what to finish', () => {
  const blockers = {
    'the lookup for player7 is still running': { state: { c2: { lookupInFlight: true, username: 'player7' } } },
    'a bonus claim is still being saved': { state: { c1: { unclaimInFlight: true } } },
    'a case is still being saved to Lark': { recordSubmitInFlight: new Map([['c1', Promise.resolve()]]) },
    'case is still being saved': { linkSaveInFlight: new Set(['c1']) },
    'a ticket is still being created': { ticketCreateInFlight: new Set(['c1']) },
    'bonus claim is still': { claimWriteInFlight: new Set(['c1']) },
    'the ticket form of player8 has a file that was not sent': { state: { c2: { username: 'player8' } }, ticketAttachmentsByChat: new Map([['c2', [{ name: 'a.png' }]]]) },
    'New ticket form is half filled in': { activeChats: [{ chatId: 'c1' }], state: { c1: { escalationSubmitted: false, escalation: { remarks: 'half typed' } } } },
    'you typed the username "player1"': { activeChats: [{ chatId: 'c1' }], state: { c1: { logged: false, usernameDraft: 'player1' } } },
    'a Blast is still running': { blastRunInProgress: true },
    'you are still typing in a field': { document: { activeElement: { tagName: 'TEXTAREA' } } },
  };
  for (const [name, context] of Object.entries(blockers)) {
    const b = refreshButton({ pending: true, context });
    b.click();
    assert.equal(b.log.reloads, 0, name + ': no reload');
    assert.equal(b.log.prepared, 0, name + ': nothing saved or reloaded');
    assert.equal(b.log.unrecordedReads || 0, 0, name + ': an update only reloads, no extra read');
    assert.equal(b.log.toasts.length, 1);
    const [text, kind] = b.log.toasts[0];
    assert.equal(kind, 'warn');
    assert.ok(text.startsWith("Can't update yet: ") && text.includes(name) && text.endsWith(' Then click ⟳ again.'), `${name}: says exactly what to finish, not ${text}`);
  }
});

test('text left in a chat that is not on screen does not block the update: it is saved with the chat and comes back (28 December 2026)', () => {
  const left = { c1: { logged: false, usernameDraft: 'player1' }, c2: { logged: false, escalationSubmitted: false, escalation: { queries: 'wd_delay', remarks: 'half typed' } } };
  for (const activeChats of [[], [{ chatId: 'c9' }]]) {
    const b = refreshButton({ pending: true, context: { activeChats, state: left } });
    b.click();
    assert.deepEqual([b.log.prepared, b.log.reloads, b.log.toasts.length], [1, 1, 0], 'saved first, then reloaded');
  }
  const persist = vm.createContext({});
  vm.runInContext(fn('persistableState'), persist);
  const saved = JSON.parse(JSON.stringify([persist.persistableState(left.c1, 1), persist.persistableState(left.c2, 1)]));
  assert.equal(saved[0].usernameDraft, 'player1');
  assert.deepEqual(saved[1].escalation, left.c2.escalation);
});

test('refresh button whose update was already tried for this release in this tab explains instead of looping', () => {
  const b = refreshButton({ pending: true, reloadResult: 'already-tried' });
  b.click();
  assert.equal(b.log.toasts.length, 1);
  assert.match(b.log.toasts[0][0], /already tried/i);
});

test('refresh button with NO update pending behaves exactly as before (re-reads dropdowns, re-syncs, never reloads)', () => {
  const b = refreshButton({ pending: false });
  b.click();
  assert.equal(JSON.stringify(b.log.dropdown), JSON.stringify([{ fresh: true }]));
  assert.equal(b.log.reloads, 0);
  assert.equal(b.log.prepared, 0);
  assert.equal(b.log.toasts.length, 0);
  assert.equal(b.log.renders, 1, 'the preview-mode branch re-rendered the chats');
  assert.equal(b.log.unrecordedReads, 1, 'the unrecorded-chats list is read again');
  const busy = refreshButton({ pending: false, context: { state: { c1: { lookupInFlight: true } } } });
  busy.click();
  assert.equal(busy.log.toasts.length, 0);
  assert.equal(JSON.stringify(busy.log.dropdown), JSON.stringify([{ fresh: true }]));
});

test('the refresh listener is the named handler', () => {
  assert.match(app, /document\.getElementById\("refreshBtn"\)\.addEventListener\("click", handleRefreshClick\);/);
});

test('saved state never carries lookupInFlight/unclaimInFlight, and loading drops them', () => {
  const storage = makeStorage();
  const context = vm.createContext({
    STATE_STORAGE_KEY: 'rc-chat-state', STATE_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000, JSON, Date, localStorage: storage,
  });
  vm.runInContext(fn('stateSnapshot') + fn('persistableState') + fn('loadPersistedState'), context);

  const live = { username: '1763326', lookupInFlight: true, unclaimInFlight: true };
  const saved = vm.runInContext('persistableState', context)(live, Date.now());
  assert.equal('lookupInFlight' in saved, false);
  assert.equal('unclaimInFlight' in saved, false);
  assert.equal(saved.username, '1763326');
  assert.equal(live.lookupInFlight, true, 'the live state keeps its flag');

  storage.setItem('rc-chat-state', JSON.stringify({ c1: { username: 'x', lookupInFlight: true, unclaimInFlight: true, _savedAt: Date.now() } }));
  const loaded = vm.runInContext('loadPersistedState()', context);
  assert.equal(loaded.c1.username, 'x');
  assert.equal(loaded.c1.lookupInFlight, undefined, 'a reloaded widget has no lookup running');
  assert.equal(loaded.c1.unclaimInFlight, undefined);

  const snap = vm.runInContext('stateSnapshot', context);
  assert.equal(snap({ a: 1, lookupInFlight: true }), snap({ a: 1 }));
});
