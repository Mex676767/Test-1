import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const grab = (name) => {
  const match = app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `found ${name} in app.js`);
  return match[0];
};
const source = ['reloadDepositValid', 'halloweenActionable', 'halloweenInput', 'halloweenPreviewClaimText', 'halloweenPreviewUndoText', 'claimHalloween'].map(grab).join('\n');
// The ATL step for amounts above RM300 has its own tests (atl-approval.test.mjs); these claims are below it.
const noAtlNeeded = async () => '';

// A Day 2 card for a Tier 3 player (RM18), ready to claim without sharing.
function widget({ verdict, preview = false }) {
  const calls = { posts: [], tickets: [], status: [], submitted: 0 };
  const button = { disabled: false, textContent: '' };
  const card = { querySelector: (selector) => (selector === '.hw-claim' ? button : { innerHTML: '' }) };
  const s = {
    username: 'zzali', brand: 'EZ', chatUrl: 'https://chat/1', claimedPrograms: {}, escalation: {}, inquiry: [],
    halloweenShared: false, halloweenMethod: '', halloweenPostLink: '', reloadDeposits: { halloween: '300' },
    matchedRow: { halloween: { day: 2, state: 'day2', brand: 'EZ', fullBrand: 'EZ96', tier: 'Tier 3', redPacket: 18, shareExtra: 28 } },
  };
  const context = vm.createContext({
    state: { A: s }, previewMode: preview, BONUS_SHOWCASE_PREVIEW: false, selectedAgent: 'Aina', activeChats: [{ chatId: 'A', link: 'https://chat/1' }], atlApprovalFor: noAtlNeeded,
    HALLOWEEN_INQUIRY_PREFIX: 'Halloween Day ', inquiryOptions: ['Halloween Day 2'],
    setStatus: (text, kind) => calls.status.push({ text, kind }),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.posts.push(body);
      return { json: async () => (body.preview ? verdict : { ok: true, day: 2, amount: verdict.amount }) };
    },
    raiseClaimTicket: async (_chatId, program, amount) => { calls.tickets.push({ program, amount }); return true; },
    chatListEl: { querySelector: () => card }, claimWriteInFlight: new Set(),
    logCaseOrigin: () => {}, reportClaim: () => {}, renderTickets: () => '', renderAutoFields: () => '', refreshInquiryChips: () => {},
    renderInquiryDropdown: () => '', refreshStatusChip: () => {}, renderStatusDropdown: () => '',
    submitRecord: async () => { calls.submitted++; }, addHalloweenActionNote: async () => {},
  });
  vm.runInContext(source, context);
  return { run: () => context.claimHalloween('A', button, card), calls, s, context };
}

test('the ticket is raised for the amount the server confirmed, after the rules were checked', async () => {
  const w = widget({ verdict: { ok: true, day: 2, amount: 18 } });
  await w.run();
  assert.equal(w.calls.posts[0].preview, true, 'first a check that writes nothing');
  assert.deepEqual(w.calls.tickets, [{ program: 'halloween', amount: 18 }]);
  assert.equal(w.calls.posts[1].preview, false, 'then the real claim');
  assert.equal(w.s.claimedPrograms.halloween, true);
  assert.equal(w.calls.submitted, 1);
});

test('shipped disabled ticket gate keeps the real Halloween claim and preview flow working', async () => {
  for (const preview of [false, true]) {
    const w = widget({ verdict: { ok: true, day: 2, amount: 18 }, preview });
    vm.runInContext([
      app.match(/const AUTO_TICKET_LIVE = (?:true|false);/)[0],
      app.match(/const ESCALATION_TICKET_ENABLED = (?:true|false);/)[0],
      app.match(/const AUTO_TICKET_PROGRAMS = \{[\s\S]*?\n\};/)[0],
      grab('autoTicketEnabled'), grab('raiseClaimTicket'),
    ].join('\n'), w.context);
    await w.run();
    assert.deepEqual(w.calls.tickets, []);
    assert.equal(w.s.claimedPrograms.halloween, true);
    assert.equal(w.s.releasedBonusAmount, '18');
    assert.equal(w.calls.submitted, preview ? 0 : 1);
    assert.deepEqual(w.calls.posts.map(p => p.preview), preview ? [true] : [true, false]);
    if (preview) assert.doesNotMatch(w.calls.status.at(-1).text, /ticket/i);
  }
});

test('a reload bonus: Day 2 cannot be claimed until the deposit amount is entered', async () => {
  const w = widget({ verdict: { ok: true, day: 2, amount: 18 } });
  w.s.reloadDeposits = {};
  await w.run();
  assert.equal(w.calls.posts.length, 0, 'nothing sent');
  assert.equal(w.s.claimedPrograms.halloween, undefined);
  assert.match(w.calls.status.at(-1).text, /deposit amount/);
});

test('if the server now says a different amount (tier or day changed), no ticket is raised and nothing is claimed', async () => {
  const w = widget({ verdict: { ok: true, day: 2, amount: 28 } });
  await w.run();
  assert.deepEqual(w.calls.tickets, []);
  assert.equal(w.calls.posts.length, 1, 'only the check ran');
  assert.equal(w.s.claimedPrograms.halloween, undefined);
  assert.match(w.calls.status.at(-1).text, /now RM28, not RM18.*Look up the player again/);
});

test('a claim the server would refuse never raises a ticket', async () => {
  const w = widget({ verdict: { ok: false, error: 'Day 2 was already claimed for this player.' } });
  await w.run();
  assert.deepEqual(w.calls.tickets, []);
  assert.equal(w.calls.posts.length, 1);
  assert.match(w.calls.status.at(-1).text, /already claimed.*Nothing was claimed/);
});

test('admin preview opens the ticket step like the other bonuses and only sends a check', async () => {
  const w = widget({ verdict: { ok: true, day: 2, amount: 18 }, preview: true });
  await w.run();
  assert.deepEqual(w.calls.tickets, [{ program: 'halloween', amount: 18 }], 'the proof popup is part of the flow in preview too (it creates nothing there)');
  assert.ok(w.calls.posts.every((post) => post.preview === true));
  assert.equal(w.calls.submitted, 0);
  assert.match(w.calls.status.at(-1).text, /^Preview: Halloween Day 2 claim of RM18 checked against Lark\. In a live chat this would save the Halloween table row/);
  assert.match(w.calls.status.at(-1).text, /Nothing was saved\.$/);
  assert.doesNotMatch(w.calls.status.at(-1).text, /Action log note/, 'Day 2 adds no Action log note');
});

test('the admin preview texts say what a live claim and undo would do, per day', () => {
  const text = (code) => vm.runInContext(code, widget({ verdict: { ok: true, amount: 1 } }).context);
  assert.match(text('halloweenPreviewClaimText(1, 120)'), /claim of RM120.*Customer Approaching row \(Halloween Day 1, Given, RM120\), and add an Action log note\. Nothing was saved\.$/);
  assert.doesNotMatch(text('halloweenPreviewClaimText(3, 56)'), /Action log/);
  assert.match(text('halloweenPreviewUndoText(1)'), /Customer Approaching row, and remove the Day 1 Action log note\. Nothing was changed\.$/);
  assert.match(text('halloweenPreviewUndoText(2)'), /Customer Approaching row\. Nothing was changed\.$/);
});

function voidWidget({ reply, preview = false, ref = 'TK2610260001' } = {}) {
  const calls = { posts: [], status: [] };
  const s = { claimTickets: ref ? { halloween: ref, topPnl: 'TK2610260099' } : {} };
  const context = vm.createContext({
    state: { A: s }, previewMode: preview,
    autoTicketEnabled: () => true, // Dormant legacy behavior, explicitly enabled only in this fixture.
    ticketFields: [{ key: 'status', label: 'Status', options: [{ value: 'OPEN', label: 'Open' }, { value: 'X_VOID_TICKET', label: 'X. VOID TICKET' }] }],
    fetchTicketConfig: async () => {}, TICKET_FIELD_SPECS: [{ stateKey: 'status', keys: ['status'], labels: ['Status'] }],
    ticketFieldFor: (spec) => (spec?.stateKey === 'status' ? context.ticketFields[0] : undefined),
    ticketFieldOptions: (field) => field?.options || [],
    ticketAuthor: () => ({ accountKey: 'lc1' }), saveState: () => {},
    setStatus: (text, kind) => calls.status.push({ text, kind }),
    fetch: async (url, init) => { calls.posts.push({ url, body: JSON.parse(init.body) }); return { json: async () => reply }; },
  });
  vm.runInContext(grab('voidClaimTickets'), context);
  return { run: () => context.voidClaimTickets('A', 'Halloween'), calls, s, context };
}

test('undoing a claim sets every ticket raised for the case to the void status', async () => {
  const w = voidWidget({ reply: { ok: true } });
  await w.run();
  assert.equal(w.calls.posts.length, 2);
  assert.ok(w.calls.posts.every((post) => post.url === '/ticket-update'));
  assert.ok(w.calls.posts.every((post) => JSON.stringify(post.body.fields) === JSON.stringify({ status: 'X_VOID_TICKET' })));
  assert.deepEqual(w.calls.posts.map((post) => post.body.ref), ['TK2610260001', 'TK2610260099']);
  assert.deepEqual(JSON.parse(JSON.stringify(w.s.claimTickets)), {}, 'a new claim will raise new tickets');
  assert.match(w.calls.status.at(-1).text, /^Halloween claim undone\. Ticket TK2610260001, TK2610260099 are now X\. VOID TICKET\./);
});

test('a claim with a single ticket (Telegram RM28, VS96 Feedback, Top P&L...) is voided on undo too', async () => {
  const w = voidWidget({ reply: { ok: true } });
  w.s.claimTickets = { telegram28: 'TK2610260050' };
  await w.context.voidClaimTickets('A', 'Telegram RM28');
  assert.equal(w.calls.posts.length, 1);
  assert.equal(w.calls.posts[0].body.ref, 'TK2610260050');
  assert.match(w.calls.status.at(-1).text, /^Telegram RM28 claim undone\. Ticket TK2610260050 is now X\. VOID TICKET\./);
});

test('if the ticket cannot be voided, the undo stands and the agent is told to void it by hand', async () => {
  const w = voidWidget({ reply: { ok: false, error: 'You cannot change this ticket.' } });
  await w.run();
  assert.equal(w.calls.status.at(-1).kind, 'error');
  assert.match(w.calls.status.at(-1).text, /could not be voided \(You cannot change this ticket\.\)\. Void it by hand\./);
  assert.equal(w.s.claimTickets.halloween, 'TK2610260001');
  assert.equal(w.calls.posts.length, 1, 'it stops at the first ticket that fails');
});

function removeNoteWidget({ answer, undoneDay = 1, preview = false, blocker = '' }) {
  const calls = { posted: [], painted: 0 };
  const ui = { notes: ['old'] };
  const s = { halloweenUndoneDay: undoneDay };
  const context = vm.createContext({
    state: { A: s }, previewMode: preview, consoleNoteBlocker: () => blocker,
    postConsoleNote: async (_s, extra) => { calls.posted.push(extra); return answer; },
    noteUi: () => ui, paintNoteSection: () => { calls.painted++; },
  });
  vm.runInContext(grab('removeHalloweenActionNote'), context);
  return { run: () => context.removeHalloweenActionNote('A'), calls, ui, s };
}

test('undoing Day 1 asks the console to remove the Halloween Day 1 Action log line', async () => {
  const w = removeNoteWidget({ answer: { ok: true, removed: true } });
  assert.equal(await w.run(), ' The Action log note was removed.');
  assert.deepEqual(JSON.parse(JSON.stringify(w.calls.posted)), [{ remove: true, startsWith: 'Halloween Day 1:', type: 'action' }]);
  assert.equal(w.ui.notes, null, 'the shown note list is refreshed');
  assert.equal(w.s.halloweenUndoneDay, 0, 'asked once per undo');
  assert.equal(await removeNoteWidget({ answer: { ok: true, removed: false } }).run(), ' There was no Action log note to remove.');
});

test('a note that cannot be removed only warns the agent to remove it by hand', async () => {
  const text = await removeNoteWidget({ answer: { ok: false, error: 'The console did not answer.' } }).run();
  assert.match(text, /could not be removed \(The console did not answer\.\)\. Remove it by hand\./);
});

test('no note is removed for Day 2 or Day 3, in admin preview, or when notes are not possible', async () => {
  for (const options of [{ undoneDay: 2 }, { undoneDay: 3 }, { undoneDay: 0 }, { preview: true }, { blocker: 'Unknown player' }]) {
    const w = removeNoteWidget({ answer: { ok: true, removed: true }, ...options });
    assert.equal(await w.run(), '', JSON.stringify(options));
    assert.equal(w.calls.posted.length, 0, JSON.stringify(options));
  }
});

test('the removal result is added to the undo message, with or without a ticket to void', async () => {
  const withTicket = voidWidget({ reply: { ok: true } });
  await withTicket.context.voidClaimTickets('A', 'Halloween', ' The Action log note was removed.');
  assert.match(withTicket.calls.status.at(-1).text, /now X\. VOID TICKET\. The Action log note was removed\./);
  const noTicket = voidWidget({ reply: { ok: true }, ref: '' });
  await noTicket.context.voidClaimTickets('A', 'Halloween', ' The Action log note could not be removed (x). Remove it by hand.');
  assert.equal(noTicket.calls.posts.length, 0);
  assert.equal(noTicket.calls.status.at(-1).kind, 'error');
  assert.match(noTicket.calls.status.at(-1).text, /^Halloween claim undone\. The Action log note could not be removed/);
});

test('nothing is voided when no ticket was raised (Halloween raises none in admin preview)', async () => {
  const none = voidWidget({ reply: { ok: true }, ref: '' });
  await none.run();
  assert.equal(none.calls.posts.length, 0);
});

test('admin preview sample card: a Day 1 top-up is simulated end to end, nothing reaches the server', async () => {
  const w = widget({ verdict: { ok: false, error: 'the server must not be asked' }, preview: true });
  w.context.BONUS_SHOWCASE_PREVIEW = true;
  w.context.inquiryOptions = ['Halloween Day 1'];
  w.s.halloweenDeposit = '300';
  w.s.matchedRow.halloween = {
    day: 1, state: 'topup', brand: 'EZ', fullBrand: 'EZ96', tier: 'Tier V', redPacket: 28, shareExtra: 28, choice: 'TRICK', track: 'Below RM300', day1Deposit: 50, day1Bonus: 18,
    table: [{ min: 500, trick: 200, treat: 150 }, { min: 300, trick: 120, treat: 90 }, { min: 100, trick: 40, treat: 30 }, { min: 50, trick: 18, treat: 15 }],
  };
  await w.run();
  assert.deepEqual(w.calls.posts, [], 'a made-up sample player is never sent to the server');
  assert.deepEqual(w.calls.tickets, [{ program: 'halloween', amount: 102 }], 'the proof popup shows the top-up amount');
  assert.deepEqual(JSON.parse(JSON.stringify(w.s.halloweenClaim)), { day: 1, amount: 102, topup: true });
  assert.equal(w.calls.submitted, 0);
  assert.match(w.calls.status.at(-1).text, /^Preview: Halloween Day 1 top-up claim of RM102 on the sample card\..*new Day 1 totals and a Day 1 Top-ups line.*Nothing was saved\.$/);
  assert.match(w.context.halloweenPreviewUndoText(1, true), /back to its totals before the top-up \(the first Day 1 claim stays\)/);
});

test('a full Customer Approaching table is explained, not reported as "look up the username"', async () => {
  const source = grab('submitRecordOnce');
  assert.match(source, /if \(!s\.caRecordId && s\.caseTableFull\) \{/, 'the full-table case is checked before the generic missing-fields message');
  assert.ok(source.indexOf('s.caseTableFull') < source.indexOf('missing.push("look up the username")'));
  assert.match(source, /The Customer Approaching table is full, so this chat cannot be recorded\. Tell your admin to start a new table\./);
});
