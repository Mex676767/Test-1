import test from 'node:test';
import assert from 'node:assert/strict';
import { planEntries, windows, summarize, run, createClient, pool, stepWithRetry, histogram, toCsv } from '../scripts/crosscheck-unrecorded.mjs';

const chat = (threadId, writers, extra = {}) => ({ chatId: 'C-' + threadId, threadId, date: 5, customer: 'Zimito', writers, ...extra });

test('a chat is judged per writer: recorded chats and rows already written are skipped, twins are not made', () => {
  const chats = [chat('T1', ['a@x', 'b@x']), chat('T2', ['a@x']), chat('T3', ['a@x', 'A@X'])];
  const entries = planEntries(chats, new Set(['T2']), new Set(['T1|b@x']), 'lc1');
  assert.deepEqual(entries.map((e) => `${e.threadId}|${e.email}`), ['T1|a@x', 'T3|a@x']);
  assert.deepEqual(entries[0], { threadId: 'T1', chatId: 'C-T1', account: 'lc1', email: 'a@x', date: 5, customer: 'Zimito', agentMessages: null, customerMessages: null });
});

test('the period is cut into equal windows and the last one ends exactly at the end', () => {
  assert.deepEqual(windows(0, 25, 10), [[0, 10], [10, 20], [20, 25]]);
  assert.deepEqual(windows(0, 10, 10), [[0, 10]]);
  assert.deepEqual(windows(5, 5, 10), []);
});

test('the summary counts rows per agent email, busiest first', () => {
  assert.deepEqual(summarize([{ email: 'a@x' }, { email: 'b@x' }, { email: 'a@x' }]), [['a@x', 2], ['b@x', 1]]);
});

function fakeSite({ exclusions = [], ticks = [], recorded = [], existing = [], archives = {}, notConfigured = [], pendingByAccount = {}, aloneReply = {}, knownAgents = [], outreachByAccount = {} }) {
  const calls = [];
  const step = async (body) => {
    calls.push(body.step + (body.account ? ':' + body.account : ''));
    if (body.step === 'recorded') return body.pageToken ? { ok: true, threads: ['T9'], next: '', rows: 1 } : { ok: true, threads: recorded, next: 'p2', rows: 2 };
    if (body.step === 'existing') return { ok: true, keys: existing, next: '' };
    if (body.step === 'agents') return { ok: true, agents: knownAgents };
    if (body.step === 'exclusions') return { ok: true, exclusions, next: '' };
    if (body.step === 'ticks') return { ok: true, configured: true, ticks, next: '', since: 1 };
    if (body.step === 'archives') {
      if (notConfigured.includes(body.account)) return { ok: false, error: `LiveChat account ${body.account} is not configured.` };
      const pages = archives[body.account] || [[]];
      const index = body.pageId ? Number(body.pageId) : 0;
      return { ok: true, outreach: outreachByAccount[body.account] && index === 0 && body.from === 0 ? outreachByAccount[body.account] : 0, chats: pages[index], pending: (pendingByAccount[body.account] || []).filter(() => index === 0 && body.from === 0), next: index + 1 < pages.length ? String(index + 1) : '' };
    }
    if (body.step === 'chat') return aloneReply[body.threadId] || { ok: false, error: 'LiveChat refused' };
    if (body.step === 'write') return { ok: true, created: body.entries.length, failed: [] };
    throw new Error('unexpected ' + body.step);
  };
  return { step, calls };
}
const period = { fromMs: 0, toMs: 20, windowMs: 10 };
const quiet = [];
const log = (line) => quiet.push(line);

test('a dry run reads everything, writes nothing and says what it would write', async () => {
  const site = fakeSite({ recorded: ['T1'], archives: { lc1: [[chat('T1', ['a@x']), chat('T2', ['a@x', 'b@x'])]] } });
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: false, log, accounts: ['lc1'] });
  assert.deepEqual(out.entries.map((e) => `${e.threadId}|${e.email}`), ['T2|a@x', 'T2|b@x']);
  assert.equal(out.created, 0);
  assert.ok(!site.calls.includes('write') && !site.calls.includes('existing'));
  assert.deepEqual(site.calls.filter((c) => c === 'recorded').length, 2, 'both pages of Customer Approaching were read');
  assert.ok(quiet.some((line) => /Dry run/.test(line)));
});

test('--write skips what is already in the table and writes the rest in chunks of 25', async () => {
  const many = Array.from({ length: 30 }, (_, i) => chat('N' + i, ['a@x']));
  const site = fakeSite({ existing: ['N0|a@x'], archives: { lc1: [many] } });
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: true, log, accounts: ['lc1'] });
  assert.equal(out.entries.length, 29);
  assert.equal(out.created, 29);
  assert.equal(site.calls.filter((c) => c === 'write').length, 2, '25 + 4');
});

test('every window and page of the archive is read, the same chat in two windows counts once, and an unconfigured account is skipped', async () => {
  const site = fakeSite({ archives: { lc1: [[chat('A', ['a@x'])], [chat('A', ['a@x']), chat('B', ['a@x'])]] }, notConfigured: ['lc2'] });
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: false, log });
  assert.deepEqual(out.entries.map((e) => e.threadId).sort(), ['A', 'B']);
  assert.equal(site.calls.filter((c) => c === 'archives:lc1').length, 4, '2 windows x 2 pages');
  assert.ok(site.calls.includes('archives:lc2'));
});

test('a refused key stops at once with a clear message; a network blip is retried', async () => {
  const refused = createClient({ base: 'https://site', key: 'k', pauseMs: 0, fetchImpl: async () => ({ status: 401, json: async () => ({ ok: false }) }) });
  await assert.rejects(() => refused({ step: 'recorded' }), /check the key/);
  let attempts = 0;
  const flaky = createClient({ base: 'https://site', key: 'k', pauseMs: 0, retries: 3, fetchImpl: async (url, options) => {
    attempts += 1;
    assert.equal(options.headers['x-scan-key'], 'k');
    if (attempts < 2) throw new Error('network');
    return { status: 200, json: async () => ({ ok: true }) };
  } });
  assert.equal((await flaky({ step: 'recorded' })).ok, true);
  assert.equal(attempts, 2);
});

test('chats that came without their messages are fetched one by one and judged; one LiveChat refuses is reported, not guessed', async () => {
  const site = fakeSite({
    archives: { lc1: [[chat('A', ['a@x'])]] },
    pendingByAccount: { lc1: [{ chatId: 'C-P1', threadId: 'P1' }, { chatId: 'C-P2', threadId: 'P2' }, { chatId: 'C-P3', threadId: 'P3' }] },
    aloneReply: { P1: { ok: true, chat: chat('P1', ['b@x']) }, P2: { ok: true, chat: null } },
  });
  const lines = [];
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: false, log: (l) => lines.push(l), accounts: ['lc1'] });
  assert.deepEqual(out.entries.map((e) => e.threadId).sort(), ['A', 'P1'], 'P2 had no agent message, P3 could not be judged');
  assert.equal(site.calls.filter((c) => c === 'chat:lc1').length, 3);
  const summary = lines.find((l) => l.startsWith('lc1:'));
  assert.match(summary, /3 chats had to be fetched one by one/);
  assert.match(summary, /1 could NOT be judged/);
});

test('a writer known as an agent is judged on their OWN record; an unknown writer on "any row for the chat"', () => {
  const chats = [chat('T1', ['a@x', 'b@x']), chat('T2', ['a@x', 'u@x'])];
  const recorded = new Set(['T1', 'T2']);
  const names = { pairs: new Set(['T1|96 alice', 'T2|96 bob']), byEmail: new Map([['a@x', '96 Alice'], ['b@x', '96 Bob']]) };
  const entries = planEntries(chats, recorded, new Set(), 'lc1', names);
  assert.deepEqual(entries.map((e) => `${e.threadId}|${e.email}`), ['T1|b@x', 'T2|a@x'],
    'Bob did not record T1 and Alice did not record T2, although other rows exist; u@x is unknown so T2 counts as recorded for them');
});

test('the run reads the agent list, uses it, and says how many agents it knows', async () => {
  const site = fakeSite({ recorded: ['T1'], archives: { lc1: [[chat('T1', ['a@x'])]] }, knownAgents: [{ email: 'A@X', name: '96 Alice' }] });
  const lines = [];
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: false, log: (l) => lines.push(l), accounts: ['lc1'] });
  assert.deepEqual(out.entries.map((e) => e.email), ['a@x'], 'T1 has a row, but not one of Alice');
  assert.ok(site.calls.includes('agents'));
  assert.ok(lines.some((l) => /1 agents have their LiveChat email filled in/.test(l)));
});

test('the run says how many outreach-only chats (e.g. Blast) were left out', async () => {
  const site = fakeSite({ archives: { lc1: [[chat('A', ['a@x'])]] }, outreachByAccount: { lc1: 7 } });
  const lines = [];
  await run({ step: site.step, ...period, onlyKnown: false, write: false, log: (l) => lines.push(l), accounts: ['lc1'] });
  assert.match(lines.find((l) => l.startsWith('lc1:')), /7 outreach-only chats \(the customer never wrote, e\.g\. Blast\) were left out/);
});

test('pool runs the work a few at a time, never more than the limit, and rejects on the first failure', async () => {
  let running = 0;
  let peak = 0;
  const seen = [];
  await pool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); seen.push(n); running -= 1; });
  assert.equal(peak, 3);
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]);
  await assert.rejects(() => pool([1, 2], 2, async (n) => { if (n === 2) throw new Error('boom'); }), /boom/);
});

test('a temporary LiveChat refusal is retried; a real error is not', async () => {
  const replies = [{ ok: false, error: 'Too many requests' }, { ok: false, error: 'request timed out' }, { ok: true, chats: [] }];
  let calls = 0;
  assert.equal((await stepWithRetry(async () => { calls += 1; return replies.shift(); }, {}, 4, 0)).ok, true);
  assert.equal(calls, 3);
  let real = 0;
  const out = await stepWithRetry(async () => { real += 1; return { ok: false, error: 'Chat not found' }; }, {}, 4, 0);
  assert.equal(out.ok, false);
  assert.equal(real, 1, 'no retry for an error that will not go away');
  let stuck = 0;
  await stepWithRetry(async () => { stuck += 1; return { ok: false, error: 'Too many requests' }; }, {}, 3, 0);
  assert.equal(stuck, 3, 'gives up after the allowed tries');
});

test('both accounts are read at the same time, with a progress line per finished window', async () => {
  const startedOrder = [];
  let open = 0;
  let peak = 0;
  const site = fakeSite({ archives: { lc1: [[chat('A', ['a@x'])]], lc2: [[chat('B', ['b@x'])]] } });
  const slow = async (body) => {
    if (body.step === 'archives') {
      startedOrder.push(body.account);
      open += 1; peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 10));
      open -= 1;
    }
    return site.step(body);
  };
  const lines = [];
  const out = await run({ step: slow, ...period, onlyKnown: false, write: false, log: (l) => lines.push(l) });
  assert.ok(peak >= 2, 'more than one archive request was in flight at once');
  assert.deepEqual(out.entries.map((e) => e.account), ['lc1', 'lc2'], 'results stay in account order');
  assert.ok(lines.some((l) => /^ {2}\[lc1\] window 2\/2 done, 1 chats so far/.test(l)));
  assert.ok(lines.some((l) => /^ {2}\[lc2\] window 2\/2 done/.test(l)));
  assert.ok(lines.some((l) => l.startsWith('lc1:')) && lines.some((l) => l.startsWith('lc2:')));
});

test('only people who use the widget are listed: customer service, bots and agents not yet in the table are left out and counted', () => {
  const chats = [chat('T1', ['a@x', 'cs@x']), chat('T2', ['hexid', 'cs@x'])];
  const names = { pairs: new Set(), byEmail: new Map([['a@x', '96 Alice']]) };
  const stats = {};
  const entries = planEntries(chats, new Set(), new Set(), 'lc1', names, { stats });
  assert.deepEqual(entries.map((e) => `${e.threadId}|${e.email}`), ['T1|a@x']);
  assert.equal(stats.unknownWriters, 3);
  const everyone = planEntries(chats, new Set(), new Set(), 'lc1', names, { onlyKnown: false });
  assert.equal(everyone.length, 4, 'with --all-writers nobody is left out');
});

test('the run says how many chat/writer pairs were left out, and refuses to run with nobody known (instead of listing everyone)', async () => {
  const withAgent = fakeSite({ archives: { lc1: [[chat('A', ['a@x', 'cs@x'])]] }, knownAgents: [{ email: 'a@x', name: '96 Alice' }] });
  const lines = [];
  const out = await run({ step: withAgent.step, ...period, write: false, log: (l) => lines.push(l), accounts: ['lc1'] });
  assert.deepEqual(out.entries.map((e) => e.email), ['a@x']);
  assert.match(lines.find((l) => l.startsWith('lc1:')), /1 chat\/writer pairs left out: the writer is not in the Agent Logins table/);
  const nobody = fakeSite({ archives: { lc1: [[chat('A', ['a@x'])]] } });
  await assert.rejects(() => run({ step: nobody.step, ...period, write: false, log: () => {}, accounts: ['lc1'] }), /No agent has their LiveChat email/);
  assert.equal((await run({ step: nobody.step, ...period, write: false, onlyKnown: false, log: () => {}, accounts: ['lc1'] })).entries.length, 1);
});

const counted = (threadId, writer, agent, customer) => chat(threadId, [writer], { counts: { [writer]: agent }, customerMessages: customer });

test('chats with fewer messages than the minimum are left out and counted; chats without counts are never filtered', () => {
  const chats = [counted('T1', 'a@x', 1, 1), counted('T2', 'a@x', 3, 1), counted('T3', 'a@x', 4, 0 + 2), chat('T4', ['a@x'])];
  const none = planEntries(chats, new Set(), new Set(), 'lc1', null);
  assert.equal(none.length, 4, 'a minimum of 1 filters nothing');
  const stats = {};
  const some = planEntries(chats, new Set(), new Set(), 'lc1', null, { minAgentMessages: 3, minCustomerMessages: 2, stats });
  assert.deepEqual(some.map((e) => e.threadId), ['T3', 'T4']);
  assert.equal(stats.belowMinimum, 2);
  assert.deepEqual([some[0].agentMessages, some[0].customerMessages], [4, 2]);
});

test('the message histogram buckets entries and skips those without counts', () => {
  const entries = [1, 1, 2, 3, 5, 6, 40].map((n) => ({ agentMessages: n })).concat([{ agentMessages: null }]);
  assert.equal(histogram(entries, 'agentMessages'), '1: 2, 2: 1, 3-5: 2, 6+: 2');
});

test('excluded emails (any letter case) are left out of the list and counted, whatever else is going on', () => {
  const chats = [chat('T1', ['me@x', 'a@x']), chat('T2', ['ME@X'])];
  const stats = {};
  const entries = planEntries(chats, new Set(), new Set(), 'lc1', null, { stats, exclude: new Set(['me@x']) });
  assert.deepEqual(entries.map((e) => `${e.threadId}|${e.email}`), ['T1|a@x']);
  assert.equal(stats.excluded, 2);
});

test('the QA sheet puts the agent with the most chats first, newest chat first, names and links filled in, QA columns empty, and no formulas run', () => {
  const mk = (threadId, email, date, customer = 'Zimito') => ({ threadId, chatId: 'C-' + threadId, account: 'lc1', email, date, customer, agentMessages: 2, customerMessages: 1 });
  const entries = [
    mk('B1', 'b@x', Date.UTC(2026, 9, 3, 20, 0)),
    mk('A1', 'a@x', Date.UTC(2026, 9, 2)), mk('A2', 'a@x', Date.UTC(2026, 9, 4), '=HYPERLINK("http://evil")'), mk('A3', 'a@x', Date.UTC(2026, 9, 3), 'Lim, "Ah" Seng'),
  ];
  const lines = toCsv(entries, new Map([['a@x', '96 Alice']])).replace(/^﻿/, '').trimEnd().split('\r\n');
  assert.equal(lines[0], "Agent,Agent email,Agent's unrecorded chats,Date (MYT),Chat link,Customer,Agent messages,Customer messages,LiveChat account,Unknown tick,Username already on file,QA verdict,QA note");
  assert.deepEqual(lines.slice(1).map((l) => l.split(',')[4].replace('https://my.livechatinc.com/archives/', '')), ['A2', 'A3', 'A1', 'B1'], 'Alice has 3, Bob 1; newest first within an agent');
  assert.equal(lines[1], `96 Alice,a@x,3,2026-10-04 08:00,https://my.livechatinc.com/archives/A2,"'=HYPERLINK(""http://evil"")",2,1,lc1,,,,`);
  assert.equal(lines[2].split(',').slice(0, 2).join(','), '96 Alice,a@x');
  assert.match(lines[2], /"Lim, ""Ah"" Seng"/);
  assert.equal(lines[4], 'b@x'.padStart(4, ',') + ',1,2026-10-04 04:00,https://my.livechatinc.com/archives/B1,Zimito,2,1,lc1,,,,', 'an agent without a known name gets an empty name cell');
});

test('the run leaves excluded emails out of the summary and the sheet, says so, and writes the sheet file', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'qa-sheet-'));
  try {
    const site = fakeSite({ archives: { lc1: [[chat('T1', ['me@x', 'a@x']), chat('T2', ['a@x'])]] }, knownAgents: [{ email: 'a@x', name: '96 Alice' }, { email: 'me@x', name: 'Admin' }] });
    const lines = [];
    const csvPath = join(dir, 'qa.csv');
    const out = await run({ step: site.step, ...period, write: false, exclude: ['ME@x', ' '], csvPath, log: (l) => lines.push(l), accounts: ['lc1'] });
    assert.deepEqual(out.entries.map((e) => e.email), ['a@x', 'a@x']);
    assert.match(lines.find((l) => l.startsWith('lc1:')), /1 chat\/writer pairs left out: excluded emails/);
    assert.ok(!lines.some((l) => /me@x/.test(l)), 'the excluded login is not in the per-agent summary');
    const sheet = await readFile(csvPath, 'utf8');
    assert.ok(!/me@x|Admin/.test(sheet));
    assert.equal(sheet.trimEnd().split('\r\n').length, 3, 'header + Alice\'s two chats');
    assert.ok(lines.some((l) => /QA sheet written/.test(l)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('--show lists the newest chats of one agent with a link, the date and both message counts; the run prints the histograms', async () => {
  const mk = (threadId, date, agent) => chat(threadId, ['a@x'], { date, counts: { 'a@x': agent }, customerMessages: 2, customer: 'Zimito ' + threadId });
  const site = fakeSite({ archives: { lc1: [[mk('OLD', Date.UTC(2026, 9, 2), 1), mk('NEW', Date.UTC(2026, 9, 5, 10, 30), 4)]] }, knownAgents: [{ email: 'a@x', name: '96 Alice' }] });
  const lines = [];
  await run({ step: site.step, ...period, write: false, show: 'A@X', log: (l) => lines.push(l), accounts: ['lc1'] });
  const text = lines.join('\n');
  assert.match(text, /Messages the agent wrote per chat\s+-> 1: 1, 2: 0, 3-5: 1, 6\+: 0/);
  assert.match(text, /Messages the customer wrote per chat -> 1: 0, 2: 2/);
  const shown = lines.filter((l) => l.includes('https://my.livechatinc.com/archives/'));
  assert.equal(shown.length, 2);
  assert.match(shown[0], /archives\/NEW\s+2026-10-05 10:30\s+agent 4 \/ customer 2\s+Zimito NEW/, 'newest first');
});

test('a LiveChat sign-in is sent as its own headers, and a refusal says what the site said (not marked QA, expired) and stops at once', async () => {
  const seen = [];
  const refusing = (status, error, extra = {}) => createClient({ base: '', login: { account: 'lc2', token: 'tok' }, pauseMs: 0, retries: 3, fetchImpl: async (url, options) => {
    seen.push(options.headers);
    return { status, json: async () => ({ ok: false, error, ...extra }) };
  } });
  await assert.rejects(() => refusing(403, 'This LiveChat login is not marked QA in the tracker.')({ step: 'agents' }), (e) => e.status === 403 && /not marked QA/.test(e.message) && e.fatal);
  await assert.rejects(() => refusing(401, 'LiveChat login expired', { loginExpired: true })({ step: 'agents' }), (e) => e.status === 401 && e.loginExpired === true);
  assert.equal(seen.length, 2, 'no retries for a refusal');
  assert.equal(seen[0]['x-livechat-account'], 'lc2');
  assert.equal(seen[0]['x-livechat-token'], 'tok');
  assert.equal(seen[0]['x-scan-key'], undefined, 'the scan key is not sent with a sign-in');
});

test('excluded (Non-VVIP / No ID) and Unknown-ticked chats are never written to the Unrecorded Chats table, whoever ticked', async () => {
  const site = fakeSite({
    archives: { lc1: [[chat('TEX', ['a@x']), chat('TNOLINK', ['a@x']), chat('TTICK', ['b@x']), chat('TOPEN', ['a@x'])]] },
    exclusions: [{ threadId: 'TEX', chatId: null, reason: 'Non-VVIP' }, { threadId: null, chatId: 'C-TNOLINK', reason: 'No ID' }],
    ticks: [{ threadId: 'TTICK', chatId: 'C-TTICK', agent: '96 Someone Else' }],
  });
  const lines = [];
  const out = await run({ step: site.step, ...period, onlyKnown: false, write: true, log: (l) => lines.push(l), accounts: ['lc1'] });
  assert.deepEqual(out.entries.map((e) => e.threadId), ['TOPEN']);
  assert.equal(out.created, 1);
  assert.match(lines.join('\n'), /3 chat\/writer pairs left out: the chat was excluded/);
});

test('the QA scan marks an excluded chat "Excluded", never "left without logging", and the chat check does not say "Nothing logged"', async () => {
  const { classifyEntries, countMarks, describeChatLog, MARK_LABELS } = await import('../qa/scan.js');
  const entries = planEntries([chat('TEX', ['b@x']), chat('TOPEN', ['b@x'])], new Set(), new Set(), 'lc1', null, { exclusions: new Map([['TEX', { reason: 'No ID' }]]) });
  classifyEntries(entries, { ticks: [], configured: true, since: 1 }, new Map([['b@x', '96 Bob']]));
  assert.deepEqual(entries.map((e) => e.mark), ['excluded', 'not-ticked']);
  assert.match(MARK_LABELS.excluded, /Non-VVIP \/ No ID/);
  assert.equal(countMarks(entries).notTicked, 1);
  const info = describeChatLog({ rows: [], ticks: [], claims: [], exclusion: { reason: 'Non-VVIP', agent: '96 Alice' }, tracking: { configured: true, since: 1 } });
  assert.equal(info.verdict, 'excluded');
  assert.match(info.headline, /not VVIP/);
  assert.equal(info.note, '');
  const blankRow = { agent: '96 Alice', username: 'p', brand: 'PP', link: 'x', inquiry: [], status: '' };
  const exclusion = { reason: 'No ID', agent: '96 Alice' };
  assert.equal(describeChatLog({ rows: [blankRow], ticks: [], claims: [], exclusion }).verdict, 'excluded', 'a leftover blank row is not "incomplete"');
  assert.equal(describeChatLog({ rows: [{ ...blankRow, inquiry: ['Unknown'] }], ticks: [], claims: [], exclusion }).verdict, 'incomplete', 'a started case is still checked');
  assert.equal(describeChatLog({ rows: [blankRow], ticks: [], claims: [] }).verdict, 'incomplete');
  const nothing = describeChatLog({ rows: [], ticks: [], claims: [], tracking: { configured: true, since: 1 } });
  assert.equal(nothing.verdict, 'nothing', 'a chat with no exclusion is still flagged');
});
