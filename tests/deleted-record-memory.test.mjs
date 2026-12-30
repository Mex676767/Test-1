import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { UNSAVED_CODE } from './unsaved-code.mjs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const constLine = (name) => app.match(new RegExp(`const ${name} = [^\\n]*;`))[0];

function storageFake() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}
function helpers(clock = { now: 1_000_000 }) {
  const context = vm.createContext({ JSON, Object, Number, localStorage: storageFake(), Date: { now: () => clock.now } });
  vm.runInContext([constLine('DELETED_RECORDS_KEY'), constLine('DELETED_RECORDS_TTL_MS'),
    fn('readDeletedRecords'), fn('rememberDeletedRecord'), fn('forgetDeletedRecord'), fn('isDeletedRecord')].join('\n'), context);
  const run = (code) => vm.runInContext(code, context);
  return { clock, run, context };
}

test('a record this browser deleted is remembered, can be forgotten, and expires after an hour', () => {
  const h = helpers();
  assert.equal(h.run("isDeletedRecord('rec1')"), false);
  h.run("rememberDeletedRecord('rec1')");
  assert.equal(h.run("isDeletedRecord('rec1')"), true);
  assert.equal(h.run("isDeletedRecord('rec2')"), false);
  h.run("forgetDeletedRecord('rec1')");
  assert.equal(h.run("isDeletedRecord('rec1')"), false, 'a failed delete is taken back');
  h.run("rememberDeletedRecord('rec1')");
  h.clock.now += 59 * 60_000;
  assert.equal(h.run("isDeletedRecord('rec1')"), true);
  h.clock.now += 2 * 60_000;
  assert.equal(h.run("isDeletedRecord('rec1')"), false, 'forgotten after an hour');
  assert.equal(h.run("isDeletedRecord('')"), false);
  h.run("rememberDeletedRecord('')");
});

test('unreadable or blocked storage never breaks anything', () => {
  const context = vm.createContext({ JSON, Object, Number, Date, localStorage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } });
  vm.runInContext([constLine('DELETED_RECORDS_KEY'), constLine('DELETED_RECORDS_TTL_MS'), fn('readDeletedRecords'), fn('rememberDeletedRecord'), fn('forgetDeletedRecord'), fn('isDeletedRecord')].join('\n'), context);
  assert.equal(vm.runInContext("rememberDeletedRecord('r'); forgetDeletedRecord('r'); isDeletedRecord('r')", context), false);
});

function restoreHarness(records, deleted) {
  const st = {};
  const logs = [];
  const h = helpers();
  const context = h.context;
  Object.assign(context, {
    selectedAgent: 'Me', larkRestoreTried: new Set(), state: st, currentLiveChatAccount: 'lc1', previewMode: false, Promise, Boolean, String,
    fetch: async () => ({ json: async () => ({ ok: true, records }) }),
    logDiagnostic: (text) => logs.push(text),
    ensureChatState: (chat) => { st[chat.chatId] = { logs: [], inquiry: [], status: '' }; },
    caseFromLarkRow: (r) => ({ caRecordId: r.recordId, logged: true, inquiry: r.inquiry, status: r.status }),
    saveState() {}, renderChats() {}, renderNeedsAttentionPanel() {}, showChatToast() {}, activeChats: [],
  });
  vm.runInContext(fn('isEmptyRow') + '\n' + fn('restoreCardFromLark'), context);
  for (const id of deleted) h.run(`rememberDeletedRecord('${id}')`);
  return { st, logs, restore: (options = '{}') => vm.runInContext(`restoreCardFromLark('THREAD', ${options})`, context) };
}
const row = (recordId, username) => ({ recordId, username, brand: 'EZ', inquiry: ['WD/DP problem'], status: 'Unsolved', link: '' });

test('a row Lark still returns right after it was deleted does not rebuild a "Logged" card', async () => {
  const h = restoreHarness([row('rec-ghost', '1694992')], ['rec-ghost']);
  assert.equal(await h.restore(), false);
  assert.deepEqual(h.st, {}, 'no card was created from the ghost');
});

test('only the deleted rows are ignored: a real row for the same chat still restores', async () => {
  const h = restoreHarness([row('rec-ghost', 'old'), row('rec-real', 'real-user')], ['rec-ghost']);
  assert.equal(await h.restore(), true);
  assert.equal(h.st.THREAD.caRecordId, 'rec-real');
  assert.equal(h.st.THREAD.username, 'real-user');
});

test('with nothing deleted a restore works exactly as before', async () => {
  const h = restoreHarness([row('rec-1', 'u1')], []);
  assert.equal(await h.restore(), true);
  assert.equal(h.st.THREAD.caRecordId, 'rec-1');
});

test('every place the widget deletes a record remembers it, and the stale list skips remembered rows', () => {
  const unknown = app.slice(app.indexOf('function setUnknown'), app.indexOf('const MERGED_SEARCH_BOXES'));
  assert.doesNotMatch(unknown, /rememberDeletedRecord\(staleRecordId\)/, 'Unknown retains its incomplete case');
  const editCase = app.slice(app.indexOf('async function editCaseFlow'), app.indexOf('function renderTickets'));
  assert.doesNotMatch(editCase, /fetch\("\/lark-delete-record"/, 'switching cases retains the incomplete case');
  const remove = app.slice(app.indexOf('async function removeStaleRecord'), app.indexOf('function ignoreAttention'));
  assert.match(remove, /rememberDeletedRecord\(recordId\)/);
  assert.doesNotMatch(app, /rememberDeletedRecord\(previousRecordId\)/, 'a repeat lookup retains the previous incomplete case');
  const stale = app.slice(app.indexOf('function getStaleLarkRecords'), app.indexOf('async function removeStaleRecord'));
  assert.match(stale, /deletedRecordAgeMs\(r\.recordId\) < DELETED_RECORD_HIDE_MS/);
});

const NEWLINE = String.fromCharCode(10);
function staleList({ stale, local = {}, deletedAgoMs = null, state = {} }) {
  const clock = { now: 10_000_000 };
  const context = vm.createContext({
    JSON, Object, Number, Boolean, Map, Set, Date: { now: () => clock.now }, localStorage: storageFake(),
    IS_EMBEDDED_APP: false, currentLiveChatAccount: '', staleRecords: stale, state,
    loadPersistedState: () => ({ c1: local }), getIncompleteChats: () => [],
  });
  vm.runInContext([constLine('DELETED_RECORDS_KEY'), constLine('DELETED_RECORDS_TTL_MS'), constLine('DELETED_RECORD_HIDE_MS'),
    fn('readDeletedRecords'), fn('rememberDeletedRecord'), fn('deletedRecordAgeMs'), fn('isConfirmedNonVvip'), fn('noLogNeeded'), fn('getStaleLarkRecords'), 'let selectedAgent = "";', UNSAVED_CODE].join(NEWLINE), context);
  if (deletedAgoMs !== null) { clock.now -= deletedAgoMs; vm.runInContext("rememberDeletedRecord('rec1')", context); clock.now += deletedAgoMs; }
  return vm.runInContext("getStaleLarkRecords().map((r) => r.recordId).join(',')", context);
}
const lark = [{ recordId: 'rec1', username: 'u', brand: 'EZ', createdAt: 1 }];

test('an incomplete Lark row shows when this browser knows nothing about it', () => {
  assert.equal(staleList({ stale: lark }), 'rec1');
});

test('an incomplete Lark row shows even when a card here is marked "logged" without inquiry and status (Unknown, ghost restore)', () => {
  assert.equal(staleList({ stale: lark, local: { caRecordId: 'rec1', logged: true, chatOpen: false, inquiry: [], status: '' } }), 'rec1');
  assert.equal(staleList({ stale: lark, local: { caRecordId: 'rec1', logged: false, chatOpen: false } }), 'rec1');
});

test('it stays hidden only for a real reason: completed here a moment ago, written off, or the chat is still open', () => {
  assert.equal(staleList({ stale: lark, local: { caRecordId: 'rec1', logged: true, chatOpen: false, inquiry: ['WD/DP problem'], status: 'Solved' } }), '');
  assert.equal(staleList({ stale: lark, local: { caRecordId: 'rec1', attentionIgnored: true, logged: true, chatOpen: false } }), '');
  assert.equal(staleList({ stale: lark, local: { caRecordId: 'rec1', chatOpen: true } }), '');
});

test('an empty row of an ended chat shows although this browser still thinks the chat is open (28 December 2026: a follow-up opened a newer chat)', () => {
  const ended = [{ ...lark[0], chatEnded: true }];
  const open = { caRecordId: 'rec1', chatOpen: true, inquiry: [], status: '', username: 'u', brand: 'EZ' };
  assert.equal(staleList({ stale: ended, local: open }), 'rec1');
  for (const reason of [{ isUnknown: true }, { attentionIgnored: true }, { notVipResult: true, generalSupportIdentity: { username: 'u', brand: 'EZ' } }, { logged: true, inquiry: ['PG Maintenance'], status: 'Unsolved' }]) {
    assert.equal(staleList({ stale: ended, local: { ...open, ...reason } }), '', JSON.stringify(reason));
  }
});

test('the widget takes "this chat has ended" over a newer open chat of the customer, after the usual two checks', async () => {
  const run = async (answer) => {
    let recorded = 0;
    const clock = { now: 1_000_000 };
    const context = vm.createContext({
      Date: { now: () => clock.now }, JSON, state: { T1: { chatOpen: true, chatUrl: 'https://my.livechatinc.com/chats/C1/T1', liveChatAccount: 'lc1' } }, activeChats: [], chatStatusPausedUntil: 0,
      CHAT_STATUS_POLL_MS: 5000, CLOSE_STATUS_CONFIRMATIONS: 2, firstCheckLoggedFor: new Set(), errorLoggedFor: new Set(), rawStatusDebugLoggedFor: new Set(), closeStatusEvidenceByChat: new Map(),
      fetch: async () => Response.json({ ok: true, isTelegram: null, chatUrl: 'https://my.livechatinc.com/chats/C1/T1', ...answer }),
      setCurrentLiveChatAccount() {}, saveLinkToRecord() {}, checkLastUsername() {}, logDiagnostic() {}, renderChats() {}, stopChatStatusPolling() {}, renderNeedsAttentionPanel() {}, submitRecord: async () => { recorded += 1; },
    });
    vm.runInContext(fn('checkChatStatus'), context);
    const open = [];
    for (let i = 0; i < 2; i += 1) { await context.checkChatStatus('T1'); open.push(context.state.T1.chatOpen); clock.now += 15_000; }
    return [open, recorded];
  };
  assert.deepEqual(await run({ isActive: true, threadEnded: true }), [[true, false], 1]);
  assert.deepEqual(await run({ isActive: true }), [[true, true], 0], 'an open chat stays open');
});

test('Non-VVIP and Unknown chats are not listed; an empty row is, also when its chat is logged under another row', () => {
  const closed = { caRecordId: 'rec1', chatOpen: false, username: 'u', brand: 'EZ' };
  assert.equal(staleList({ stale: lark, local: closed }), 'rec1');
  assert.equal(staleList({ stale: lark, local: { ...closed, isUnknown: true } }), '');
  assert.equal(staleList({ stale: lark, local: { ...closed, notVipResult: true, generalSupportIdentity: { username: 'u', brand: 'EZ' } } }), '');
  const threaded = [{ ...lark[0], threadId: 'T1' }];
  const logged = { logged: true, caRecordId: 'other', inquiry: ['WD/DP problem'], status: 'Unsolved' };
  assert.equal(staleList({ stale: threaded, state: { T1: logged } }), 'rec1', 'listed until it is filled in or removed');
  assert.equal(staleList({ stale: threaded, state: { T2: logged } }), 'rec1', 'another chat');
  assert.equal(staleList({ stale: threaded, state: { T1: { ...logged, status: '' } } }), 'rec1', 'not really logged');
  assert.equal(staleList({ stale: threaded, state: { T1: { isUnknown: true } } }), '');
});

test('a row deleted here is hidden only for the few seconds Lark takes to forget it', () => {
  assert.equal(staleList({ stale: lark, deletedAgoMs: 60_000 }), '', 'a minute ago: Lark may still list it');
  assert.equal(staleList({ stale: lark, deletedAgoMs: 10 * 60_000 }), 'rec1', 'ten minutes ago it is still there, so it is real');
});

const emptyRow = (recordId, extra = {}) => ({ recordId, username: 'u1', brand: 'EZ', inquiry: [], status: '', link: '', ...extra });

test('opening an ended chat brings up the empty row, also when the recorded case was created after it', async () => {
  for (const records of [[emptyRow('rec-empty'), row('rec-done', 'u1')], [row('rec-done', 'u1'), emptyRow('rec-empty')]]) {
    const h = restoreHarness(records, []);
    assert.equal(await h.restore('{ archived: true }'), true);
    assert.equal(h.st.THREAD.caRecordId, 'rec-empty');
    assert.deepEqual([...h.st.THREAD.logs].map((c) => [c.caseNo, c.caRecordId]), [[1, 'rec-done']]);
    assert.equal(h.st.THREAD.caseNo, 2);
  }
  const done = restoreHarness([row('rec-a', 'u1'), emptyRow('rec-no-id', { customerGaveId: 'No' }), row('rec-b', 'u1')], []);
  await done.restore('{ archived: true }');
  assert.equal(done.st.THREAD.caRecordId, 'rec-b', 'a row that is not listed is not brought up');
  const open = restoreHarness([emptyRow('rec-empty'), row('rec-done', 'u1')], []);
  await open.restore();
  assert.equal(open.st.THREAD.caRecordId, 'rec-done', 'a chat still open shows its newest case, as before');
});

function cardHarness({ records = [], card, reply = { ok: true } }) {
  const store = storageFake();
  store.setItem('S', JSON.stringify({ T: card }));
  const st = { T: JSON.parse(JSON.stringify(card)) };
  const calls = { posts: [], status: [] };
  const h = helpers();
  Object.assign(h.context, {
    Date, Map, Set, Math, Error, Boolean, String, state: st, STATE_STORAGE_KEY: 'S', localStorage: store, selectedAgent: 'Me', currentLiveChatAccount: 'lc1', previewMode: false,
    addingCaseFor: new Set(), recordSubmitInFlight: new Map(), activeChats: [], staleRecords: [], confirm: () => false, escapeHtml: String, saveState() {}, renderChats() {}, renderNeedsAttentionPanel() {}, logDiagnostic() {}, fetchStaleRecords() {},
    resetHalloweenInput() {}, claimedProgramsFromSavedCase: () => ({}), setStatus: (text, kind) => calls.status.push([kind, text]),
    fetch: async (url, options) => { calls.posts.push([url, JSON.parse(options.body)]); return { json: async () => (url === '/lark-chat-records' ? { ok: true, records } : reply) }; },
  });
  const block = (name) => app.match(new RegExp('const ' + name + ' = \\[[\\s\\S]*?\\n\\];'))[0];
  vm.runInContext([block('CASE_CONTENT_KEYS'), constLine('CASE_FEEDBACK_KEYS'), block('CASE_KEYS'), constLine('emptyCaseAskedAt'), 'let removalAsked = "";',
    ...['epochToDateInput', 'caseFromLarkRow', 'caseContentJson', 'markCaseRecorded', 'isCaseDirty', 'snapshotCase', 'loadCaseInto', 'isEmptyRow', 'openEmptyCase', 'forgetRemovedRow', 'askRemoval', 'removalButtons', 'removeStaleRecord', 'ownsCaseRecord', 'canDeleteCase', 'deleteCaseFlow', 'caseAmountText', 'caseSummaryText', 'renderCasesBar'].map(fn), UNSAVED_CODE].join(NEWLINE), h.context);
  return { st, calls, store, run: h.run };
}
const recordedCard = { username: 'u1', brand: 'EZ', caseNo: 1, caRecordId: 'rec-done', inquiry: ['PG Maintenance'], status: 'Solved', logged: true, chatOpen: false, claimedPrograms: {}, logs: [] };

test('a chat whose card is already recorded here opens on its empty row as the next case; the recorded case is kept', async () => {
  const h = cardHarness({ card: recordedCard, records: [emptyRow('rec-empty'), row('rec-done', 'u1')] });
  assert.equal(await h.run("openEmptyCase('T', 'T')"), true);
  const s = h.st.T;
  assert.deepEqual([s.caRecordId, s.caseNo, s.logged, s.status, s.inquiry.length], ['rec-empty', 2, false, '', 0]);
  assert.deepEqual([s.logs.length, s.logs[0].caRecordId, s.logs[0].caseNo, s.logs[0].status], [1, 'rec-done', 1, 'Solved']);
  assert.match(s.autoRecordError, /still empty in Lark.*press Remove/);
});

test('nothing is brought up when every row is filled, when Lark still shows a case just recorded here as empty, or while the agent is editing', async () => {
  const filled = cardHarness({ card: recordedCard, records: [row('rec-done', 'u1')] });
  assert.equal(await filled.run("openEmptyCase('T', 'T')"), false);
  const lag = cardHarness({ card: recordedCard, records: [emptyRow('rec-done')] });
  assert.equal(await lag.run("openEmptyCase('T', 'T')"), false);
  const unsaved = cardHarness({ card: { ...recordedCard, loggedSnapshot: '{}' }, records: [emptyRow('rec-empty')] });
  assert.equal(await unsaved.run("openEmptyCase('T', 'T')"), false);
  const unfilled = cardHarness({ card: { ...recordedCard, logged: false, inquiry: [], status: '' }, records: [emptyRow('rec-empty')] });
  assert.equal(await unfilled.run("openEmptyCase('T', 'T')"), false);
  assert.deepEqual([...unsaved.calls.posts, ...unfilled.calls.posts], []);
  for (const h of [filled, lag, unsaved]) assert.equal(h.st.T.caRecordId, 'rec-done');
});

test('Remove asks first, deletes the row, and the card no longer points at it: back to the recorded case, or not recorded', async () => {
  const emptyCard = { ...recordedCard, caseNo: 2, caRecordId: 'rec-empty', inquiry: [], status: '', logged: false, autoRecordError: 'missing', logs: [{ caseNo: 1, caRecordId: 'rec-done', inquiry: ['PG Maintenance'], status: 'Solved', logged: true }] };
  const h = cardHarness({ card: emptyCard });
  await h.run("removeStaleRecord('rec-empty', null)");
  assert.deepEqual(h.calls.posts, [['/lark-stale-records', { agentName: 'Me', deleteRecordId: 'rec-empty' }]]);
  for (const s of [h.st.T, JSON.parse(h.store.getItem('S')).T]) {
    assert.deepEqual([s.caRecordId, s.caseNo, s.logged, s.status, s.logs.length, s.autoRecordError], ['rec-done', 1, true, 'Solved', 0, '']);
  }
  const only = cardHarness({ card: { ...emptyCard, logs: [] } });
  await only.run("removeStaleRecord('rec-empty', null)");
  assert.deepEqual([only.st.T.caRecordId, only.st.T.attentionIgnored], [null, true]);
  const refused = cardHarness({ card: emptyCard, reply: { ok: false, error: 'already been filled in' } });
  await refused.run("removeStaleRecord('rec-empty', null)");
  assert.equal(refused.st.T.caRecordId, 'rec-empty');
  assert.match(refused.calls.status[0][1], /Couldn't remove record: already been filled in/);
  const asked = cardHarness({ card: emptyCard });
  assert.match(asked.run("renderCasesBar('T')"), /data-action="deleteCase"/);
  asked.run("askRemoval('rec-empty')");
  assert.match(asked.run("renderCasesBar('T')"), /Delete from Lark\?[\s\S]*confirmRemoval[\s\S]*data-record="rec-empty"[\s\S]*cancelRemoval/);
  assert.doesNotMatch(asked.run("renderCasesBar('T')"), /data-action="deleteCase"/);
  asked.run("askRemoval('')");
  assert.match(asked.run("renderCasesBar('T')"), /data-action="deleteCase"/);
  assert.deepEqual(asked.calls.posts, [], 'asking and cancelling delete nothing');
  assert.doesNotMatch(app.match(/async function removeStaleRecord[\s\S]*?\n\}/)[0], /confirm\(/, 'the browser confirm window is not used: a silenced one made Remove do nothing');
});

test('a case opened by accident with "Log another" can be deleted: its row goes, the case before it comes back', async () => {
  const before = { caseNo: 1, caRecordId: 'rec-done', inquiry: ['PG Maintenance'], status: 'Solved', logged: true, claimedPrograms: { topPnl: true } };
  const extra = { ...recordedCard, caseNo: 2, caRecordId: 'rec-extra', inquiry: [], status: '', logged: false, chatOpen: true, logs: [before] };
  const h = cardHarness({ card: extra });
  assert.match(h.run("renderCasesBar('T')"), /data-action="deleteCase"/);
  await h.run("deleteCaseFlow('T')");
  assert.deepEqual(h.calls.posts, [['/lark-stale-records', { agentName: 'Me', deleteRecordId: 'rec-extra' }]]);
  const s = h.st.T;
  assert.deepEqual([s.caRecordId, s.caseNo, s.logged, s.status, s.claimedPrograms.topPnl, s.logs.length], ['rec-done', 1, true, 'Solved', true, 0]);
  assert.equal(h.run("addingCaseFor.has('T')"), false);
  const picked = cardHarness({ card: { ...extra, inquiry: ['PG Maintenance'], status: 'Solved' } });
  await picked.run("deleteCaseFlow('T')");
  assert.equal(picked.st.T.caRecordId, 'rec-done', 'also after the agent picked something, while it is not recorded');
  const refused = cardHarness({ card: extra, reply: { ok: false, error: 'already been filled in' } });
  await refused.run("deleteCaseFlow('T')");
  assert.deepEqual([refused.st.T.caRecordId, refused.st.T.logs.length], ['rec-extra', 1], 'a refused delete changes nothing');
});

test('Delete is not offered for the only case, a recorded one, one with a claimed bonus, or another agent\'s', async () => {
  const log = { caseNo: 1, caRecordId: 'rec-done', inquiry: ['PG Maintenance'], status: 'Solved', logged: true };
  const extra = { ...recordedCard, caseNo: 2, caRecordId: 'rec-extra', inquiry: [], status: '', logged: false, logs: [log] };
  for (const change of [{ logs: [] }, { logged: true, inquiry: ['PG Maintenance'], status: 'Solved' }, { claimedPrograms: { topPnl: true } }, { gracePeriodActivated: true }, { caOwner: 'Else' }, { lookupReadOnly: true }]) {
    const h = cardHarness({ card: { ...extra, ...change } });
    assert.doesNotMatch(h.run("renderCasesBar('T')"), /deleteCase/, JSON.stringify(change));
    await h.run("deleteCaseFlow('T')");
    assert.deepEqual(h.calls.posts, []);
  }
});
