import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { UNSAVED_CODE } from './unsaved-code.mjs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fn = (name) => app.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];

function widget({ previewMode = false, selectedAgent = '96 Alice', state = {}, failing = false } = {}) {
  const posts = [];
  const context = vm.createContext({
    previewMode, selectedAgent, state, String, JSON, currentLiveChatAccount: 'lc1', unknownTickQueue: new Map(), setTimeout: (run) => setTimeout(run, 0),
    fetch: (url, options) => { posts.push({ url, body: JSON.parse(options.body) }); return failing ? Promise.reject(new Error('offline')) : Promise.resolve({ json: async () => ({ ok: true }) }); },
  });
  vm.runInContext(fn('reportUnknownTick'), context);
  return { posts, report: (...args) => vm.runInContext(`reportUnknownTick(${args.map((a) => JSON.stringify(a)).join(',')})`, context) };
}

test('ticking Unknown tells the server the thread and chat from the card\'s link, the agent, and whether it was automatic', async () => {
  const w = widget({ state: { CHAT1: { chatUrl: 'https://my.livechatinc.com/chats/CHAT1/THREAD1' } } });
  w.report('CHAT1', true, false);
  w.report('CHAT1', false, false);
  w.report('CHAT1', true, true);
  assert.equal(w.posts.length, 1, 'one chat\'s ticks go out one after another');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(w.posts.map((p) => p.url), ['/unknown-tick', '/unknown-tick', '/unknown-tick']);
  assert.deepEqual(w.posts[0].body, { caseChatId: 'CHAT1', accountKey: 'lc1', agentName: '96 Alice', ticked: true, source: 'manual', threadId: 'THREAD1', chatId: 'CHAT1' });
  assert.equal(w.posts[1].body.ticked, false);
  assert.equal(w.posts[2].body.source, 'auto');
});

test('an archived card is known by its thread id; a card with no link yet is sent by its own id only', () => {
  const archived = widget({ state: { T7: { chatUrl: 'https://my.livechatinc.com/archives/T7' } } });
  archived.report('T7', true, false);
  assert.deepEqual([archived.posts[0].body.threadId, archived.posts[0].body.chatId], ['T7', 'T7']);
  const noLink = widget({ state: { NEWCHAT: { chatUrl: '' } } });
  noLink.report('NEWCHAT', true, false);
  assert.deepEqual([noLink.posts[0].body.threadId, noLink.posts[0].body.chatId], ['', 'NEWCHAT']);
});

test('nothing is sent from the admin preview, without an agent name, or for a chat the widget does not know; a failed send changes nothing', async () => {
  const chat = { C: { chatUrl: '' } };
  const preview = widget({ previewMode: true, state: chat });
  const noAgent = widget({ selectedAgent: '', state: chat });
  const unknown = widget({ state: {} });
  preview.report('C', true, false); noAgent.report('C', true, false); unknown.report('C', true, false);
  assert.equal(preview.posts.length + noAgent.posts.length + unknown.posts.length, 0);
  const offline = widget({ failing: true, state: chat });
  assert.doesNotThrow(() => offline.report('C', true, false));
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test('every way a chat becomes Unknown or stops being Unknown reports it: the tick, the auto-tick, a forced lookup and a failed forced lookup', () => {
  const setUnknown = fn('setUnknown');
  assert.match(setUnknown, /if \(!value\) \{ reportUnknownTick\(chatId, false, silent\); saveState\(\); return; \}/);
  assert.match(setUnknown, /reportUnknownTick\(chatId, true, silent, extra\)/);
  assert.match(app, /setUnknown\(chatId, true, \{ silent: true, reason: "Non-VVIP" \}\);/, 'a confirmed Non-VVIP lookup auto-ticks Unknown again');
  assert.match(app, /if \(forcing\) \{ s\.isUnknown = false; reportUnknownTick\(chatId, false, true\); \}/);
  assert.doesNotMatch(app, /if \(forcing\) \{ s\.isUnknown = true; reportUnknownTick\(chatId, true, true\); \}/);
});

function claimWidget({ previewMode = false, selectedAgent = '96 Alice', state = {} } = {}) {
  const posts = [];
  const context = vm.createContext({ previewMode, selectedAgent, state, String, JSON, currentLiveChatAccount: 'lc1', setStatus() {}, fetch: (url, options) => { posts.push({ url, body: JSON.parse(options.body) }); return Promise.resolve({ json: async () => ({ ok: true }) }); } });
  vm.runInContext(fn('reportClaim'), context);
  return { posts, report: (...args) => vm.runInContext('reportClaim(' + args.map((a) => JSON.stringify(a)).join(',') + ')', context) };
}

test('a claim tells the server the agent, the thread and chat ids, and the bonus with its source, inquiry and amount; an unclaim says remove', () => {
  const w = claimWidget({ state: { CHAT1: { chatUrl: 'https://my.livechatinc.com/chats/CHAT1/THREAD1' } } });
  const claim = { program: 'topPnl', label: 'Top 10 P&L', source: 'Pass RM18', inquiry: 'TOP P&L', amount: '18' };
  w.report('CHAT1', claim);
  w.report('CHAT1', null);
  assert.deepEqual(w.posts.map((p) => p.url), ['/claim-log', '/claim-log']);
  assert.ok(w.posts[0].body.eventTime > 0);
  assert.deepEqual(w.posts[0].body, { caseChatId: 'CHAT1', accountKey: 'lc1', eventTime: w.posts[0].body.eventTime, agentName: '96 Alice', threadId: 'THREAD1', chatId: 'CHAT1', claim });
  assert.ok(w.posts[1].body.eventTime > w.posts[0].body.eventTime);
  assert.deepEqual(w.posts[1].body, { caseChatId: 'CHAT1', accountKey: 'lc1', eventTime: w.posts[1].body.eventTime, agentName: '96 Alice', threadId: 'THREAD1', chatId: 'CHAT1', remove: true });
});

test('Grace Period activated is sent with its exact time and without a claim; undoing the activation says so', () => {
  const w = claimWidget({ state: { CHAT1: { chatUrl: 'https://my.livechatinc.com/chats/CHAT1/THREAD1', caRecordId: 'recCase0001' }, NEW: { chatUrl: '' } } });
  w.report('CHAT1', null, { activated: true }); w.report('CHAT1', null, { activation: true }); w.report('NEW', null, { activated: true });
  assert.equal(w.posts.length, 2, 'no case row yet: nothing to keep a date for');
  const [on, off] = w.posts.map(({ body }) => body);
  assert.deepEqual([on.activated, 'remove' in on, 'claim' in on, on.caRecordId, on.eventTime > 0], [true, false, false, 'recCase0001', true]);
  assert.deepEqual([off.remove, off.activation, 'activated' in off], [true, true, false]);
  assert.match(app, /s\.status = "Activated";\s*\n\s*reportClaim\(chatId, null, \{ activated: true \}\);/);
  assert.match(app, /const wasClaimed = !!s\.claimedPrograms\.gracePeriod;\s*\n\s*s\.gracePeriodActivated = true;\s*\n\s*reportClaim\(chatId, null, \{ activated: true \}\)/);
});

test('claims are never sent from the admin preview, without an agent name, or for a chat the widget does not know', () => {
  const chat = { C: { chatUrl: '' } };
  const a = claimWidget({ previewMode: true, state: chat });
  const b = claimWidget({ selectedAgent: '', state: chat });
  const c = claimWidget({ state: {} });
  a.report('C', { program: 'x' }); b.report('C', { program: 'x' }); c.report('C', { program: 'x' });
  assert.equal(a.posts.length + b.posts.length + c.posts.length, 0);
  const noLink = claimWidget({ state: chat });
  noLink.report('C', { program: 'x' });
  assert.deepEqual([noLink.posts[0].body.threadId, noLink.posts[0].body.chatId], ['', 'C']);
});

test('every way a bonus is claimed or unclaimed reports it: the normal claim, the Grace Period claim and the unclaim', () => {
  assert.match(app, /reportClaim\(chatId, \{ program: "gracePeriod", label: "Grace Period", source: display, inquiry: "Grace Period", amount, \.\.\.\(atlApprovedBy \? \{ atlApprovedBy \} : \{\}\) \}\);/);
  assert.match(app, /s\.status = "Given";\s*\n\s*reportClaim\(chatId, \{\s*\n\s*program: programKey, label: claimedSource\?\.label \|\| programKey,/);
  assert.match(app, /s\.unclaimInFlight = false;\s*\n\s*reportClaim\(chatId, null, wasGraceActivationOnly \? \{ activation: true \} : \{\}\);/);
  // The amount is worked out once, before the ATL step (above RM300), and that same amount is reported.
  assert.match(app, /const claimAmount = riskClaim\?\.valid \? riskClaim\.formattedClaim : programHasAmount\(programKey\) \? extractAmountNumber\(claimedSource\?\.display\) : ""/);
  assert.match(app, /amount: claimAmount, /);
});

// Runs the real setUnknown + reportUnknownTick + leftover helpers against a fake /unknown-tick answer.
function unknownHarness({ staleRecords = [], chatUrl = 'https://my.livechatinc.com/chats/CHAT/THREAD', claimed = {}, caRecordId = null, caOwner = '96 Mexha', reply = { ok: true }, selectedAgent = '96 Mexha', previewMode = false, unrecorded = [] } = {}) {
  const calls = { fetched: [], remembered: [], forgotten: [], rendered: 0, status: [], resolved: [] };
  const context = vm.createContext({
    state: { THREAD: { chatUrl, claimedPrograms: claimed, caRecordId, caOwner, username: 'player1', brand: 'PP' } },
    staleRecords, selectedAgent, previewMode, unrecordedChats: unrecorded, currentLiveChatAccount: 'lc1', unknownTickQueue: new Map(), Promise, setTimeout: (run) => setTimeout(run, 0),
    rememberDeletedRecord: (id) => calls.remembered.push(id),
    forgetDeletedRecord: (id) => calls.forgotten.push(id),
    renderNeedsAttentionPanel: () => { calls.rendered += 1; },
    resolveUnrecorded: (id, status) => calls.resolved.push([id, status]),
    setStatus: (text, kind) => calls.status.push([text, kind]),
    saveState() {}, logDiagnostic() {}, Set, String, Object, Error, JSON,
    fetch: async (url, options) => { calls.fetched.push([url, JSON.parse(options.body)]); return { json: async () => (typeof reply === 'function' ? reply(JSON.parse(options.body)) : reply) }; },
  });
  vm.runInContext(['setUnknown', 'reportUnknownTick', 'removeStaleRecordsForChat', 'settleStaleRecords', 'ownsCaseRecord'].map(fn).join('\n') + '\n' + UNSAVED_CODE, context);
  return { context, calls, s: () => vm.runInContext('state.THREAD', context), run: (value = true, opts = {}) => { vm.runInContext(`setUnknown('THREAD', ${value}, ${JSON.stringify(opts)})`, context); return new Promise((resolve) => setTimeout(resolve, 20)); } };
}

test('a lost answer is repeated once, so the exclusion is still written; the repeat stops when the box was unticked meanwhile', async () => {
  let n = 0;
  const h = unknownHarness({ caRecordId: 'rec-own', reply: () => { n += 1; if (n === 1) throw new Error('offline'); return { ok: true, deleted: 'rec-own', excluded: true }; } });
  await h.run();
  assert.equal(h.calls.fetched.length, 2);
  assert.equal(h.s().caRecordId, null, 'the row counts as removed after the repeat');
  const unticked = unknownHarness({ caRecordId: 'rec-own', reply: (body) => { if (body.ticked) { unticked.s().isUnknown = false; throw new Error('offline'); } return { ok: true }; } });
  await unticked.run();
  assert.deepEqual(unticked.calls.fetched.map(([, body]) => body.ticked), [true]);
});

test('ticking Unknown sends the case row and this chat\'s leftover rows to /unknown-tick; a confirmed removal clears the card', async () => {
  const h = unknownHarness({ caRecordId: 'rec-own', staleRecords: [{ recordId: 'rec-1', threadId: 'THREAD' }, { recordId: 'rec-2', threadId: 'OTHER' }], reply: { ok: true, deleted: 'rec-own', staleDeleted: ['rec-1'], excluded: true }, unrecorded: [{ threadId: 'THREAD' }] });
  await h.run(true, { silent: true, reason: 'Non-VVIP' });
  const [url, body] = h.calls.fetched[0];
  assert.equal(url, '/unknown-tick');
  assert.deepEqual({ recordId: body.recordId, staleRecordIds: body.staleRecordIds, reason: body.reason, ticked: body.ticked, source: body.source, brand: body.brand, accountKey: body.accountKey }, { recordId: 'rec-own', staleRecordIds: ['rec-1'], reason: 'Non-VVIP', ticked: true, source: 'auto', brand: 'PP', accountKey: 'lc1' });
  assert.equal(body.claimed, undefined);
  assert.equal(h.s().caRecordId, null);
  assert.deepEqual(h.calls.remembered, ['rec-1', 'rec-own']);
  assert.deepEqual(vm.runInContext('staleRecords.map((r) => r.recordId)', h.context), ['rec-2'], 'the leftover leaves Needs Attention');
  assert.deepEqual(h.calls.forgotten, []);
  assert.deepEqual(h.calls.resolved, [['THREAD', 'Ignored']], 'an unrecorded-list entry for the chat is written off');
});

test('a tick by hand says "No ID" only when the customer gave no username, and "Non-VVIP" when a lookup said so', () => {
  const reason = vm.runInNewContext(`${fn('unknownReason')}; unknownReason`);
  for (const [state, expected] of [
    [{ username: '', usernameDraft: '' }, 'No ID'], [{ username: ' ' }, 'No ID'],
    [{ username: 'old1', lastUsernameValue: 'old1' }, 'No ID'],
    [{ username: 'old1', lastUsernameValue: 'old1', matchedRow: {} }, ''],
    [{ username: 'p1', generalSupportIdentity: { username: 'P1' }, matchedRow: {} }, 'Non-VVIP'],
    [{ username: 'p1', forcedVipFor: 'p1', matchedRow: {} }, 'Non-VVIP'],
    [{ username: 'p1', matchedRow: {} }, ''], [{ username: '', usernameDraft: 'typed' }, ''],
    [{ username: 'p1', usernameDraft: 'p2', generalSupportIdentity: { username: 'p1' }, matchedRow: {} }, ''],
  ]) assert.equal(reason(state), expected, JSON.stringify(state));
  assert.match(app, /setUnknown\(unknownCheck\.dataset\.chat, unknownCheck\.checked, \{ reason: uState \? unknownReason\(uState\) : "" \}\)/);
});

test('the leftover row is also found by the link of a chat opened from the archive', async () => {
  const h = unknownHarness({ staleRecords: [{ recordId: 'rec-9', threadId: 'ARCH' }], chatUrl: 'https://my.livechatinc.com/archives/ARCH', reply: { ok: true, staleDeleted: ['rec-9'] } });
  await h.run();
  assert.deepEqual(h.calls.fetched[0][1].staleRecordIds, ['rec-9']);
  assert.equal(h.calls.fetched[0][1].reason, undefined, 'no reason known: none is sent');
});

test('a claimed chat keeps its row (the server is told it is claimed); a refused removal is taken back and can be retried', async () => {
  const claimed = unknownHarness({ caRecordId: 'rec-own', claimed: { topPnl: true }, staleRecords: [{ recordId: 'rec-1', threadId: 'THREAD' }], reply: { ok: true, kept: 'claimed' } });
  await claimed.run();
  assert.equal(claimed.s().caRecordId, 'rec-own');
  assert.deepEqual([claimed.calls.fetched[0][1].claimed, claimed.calls.fetched[0][1].recordId, claimed.calls.fetched[0][1].staleRecordIds], [true, 'rec-own', []]);
  assert.deepEqual(claimed.calls.remembered, []);
  const refused = unknownHarness({ caRecordId: 'rec-own', staleRecords: [{ recordId: 'rec-1', threadId: 'THREAD' }], reply: { ok: true, kept: 'error', staleDeleted: [] } });
  await refused.run();
  assert.equal(refused.s().caRecordId, 'rec-own', 'the card keeps its record');
  assert.deepEqual(refused.calls.forgotten.sort(), ['rec-1', 'rec-own']);
  assert.equal(vm.runInContext('staleRecords.length', refused.context), 1, 'and the leftover stays listed');
  const offline = unknownHarness({ caRecordId: 'rec-own', reply: () => { throw new Error('offline'); } });
  await offline.run();
  assert.equal(offline.s().caRecordId, 'rec-own');
});

test('another agent\'s row is not removed locally or claimed as ours; the preview and a missing agent send nothing', async () => {
  const other = unknownHarness({ caRecordId: 'rec-b', caOwner: '96 Bob', reply: { ok: true, kept: 'otherAgent' } });
  await other.run();
  assert.equal(other.calls.fetched[0][1].recordId, 'rec-b');
  assert.deepEqual(other.calls.remembered, []);
  for (const options of [{ previewMode: true }, { selectedAgent: '' }]) {
    const h = unknownHarness({ caRecordId: 'rec-own', staleRecords: [{ recordId: 'rec-1', threadId: 'THREAD' }], ...options });
    await h.run();
    assert.equal(h.calls.fetched.length, 0, JSON.stringify(options));
  }
});

test('un-ticking only reports the untick (the server clears the exclusion); nothing is removed', async () => {
  const h = unknownHarness({ caRecordId: null, staleRecords: [{ recordId: 'rec-1', threadId: 'THREAD' }] });
  await h.run(false);
  assert.deepEqual(h.calls.fetched.map(([, body]) => [body.ticked, body.staleRecordIds]), [[false, undefined]]);
  assert.deepEqual(h.calls.remembered, []);
});

test('every lookup tells the server whether a confirmed Non-VVIP keeps its row: a normal lookup does not, a forced one and an extra case do', async () => {
  const bodies = [];
  const context = vm.createContext({ previewMode: false, currentLiveChatAccount: 'lc1', liveChatAgentTokens: () => ({}), JSON, String, Error, Promise, waitBeforeLookupRetry: async () => {}, normalizeInquiryOptions: (x) => x,
    fetch: async (url, options) => { bodies.push(JSON.parse(options.body)); return { ok: true, status: 200, json: async () => ({ ok: true, found: false }), text: async () => '{"ok":true,"found":false}' }; } });
  vm.runInContext(app.match(/async function fetchBonusRow\([^)]*\) \{[\s\S]*?\n\}/)[0], context);
  await context.fetchBonusRow('p', 'PP', 'link', false, 'A', null, undefined);
  await context.fetchBonusRow('p', 'PP', 'link', false, 'A', null, undefined, true);
  assert.deepEqual(bodies.map((body) => body.forceVip), [false, true]);
  const addCase = app.match(/async function addCaseFlow\([^)]*\) \{[\s\S]*?\n\}/)[0];
  assert.match(addCase, /selectedAgent, null,\s*undefined, true\s*\);/);
});
