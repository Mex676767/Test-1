import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { ATL_APPROVAL_LIMIT } from '../functions/_lib/atl.js';

// The widget's ATL step for every bonus above RM300. Fakes only: no LiveChat, Lark or network.
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const grab = (name) => {
  const match = app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `found ${name} in app.js`);
  return match[0];
};
const LIMIT = app.match(/const ATL_APPROVAL_LIMIT = \d+;/)[0];
const escapeHtml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('one limit: the widget and the server use the same RM300, and the old Birthday-only constant is gone', () => {
  assert.equal(LIMIT, `const ATL_APPROVAL_LIMIT = ${ATL_APPROVAL_LIMIT};`);
  assert.equal(ATL_APPROVAL_LIMIT, 300);
  assert.doesNotMatch(app, /BIRTHDAY_ATL_LIMIT/);
  assert.equal((app.match(/const ATL_APPROVAL_LIMIT = /g) || []).length, 1);
});

// The dialog, on a document small enough to press its buttons.
function dialog(args) {
  const listeners = { overlay: {}, input: {}, document: {} };
  const on = (bag) => (type, fn) => { bag[type] = fn; };
  const input = { value: '', addEventListener: on(listeners.input), focus() {} };
  const yes = { disabled: null };
  const overlay = {
    removed: false, set innerHTML(html) { this.html = html; yes.disabled = /data-birthday-atl="yes" disabled/.test(html); },
    querySelector: (selector) => (selector === '.birthday-atl-input' ? input : yes),
    addEventListener: on(listeners.overlay), remove() { this.removed = true; },
  };
  const document = {
    getElementById: () => null, createElement: () => overlay, body: { appendChild() {} },
    addEventListener: on(listeners.document), removeEventListener() {},
  };
  const context = vm.createContext({ document, escapeHtml, Promise });
  vm.runInContext(`${LIMIT}\n${grab('askAtlName')}`, context);
  const answer = context.askAtlName(...args);
  const type = (text) => { input.value = text; listeners.input.input(); };
  const press = (choice) => listeners.overlay.click({ target: { closest: () => ({ dataset: { birthdayAtl: choice } }) } });
  return { answer, overlay, input, yes, type, press, key: (key) => listeners.input.keydown({ key }), escape: () => listeners.document.keydown({ key: 'Escape' }) };
}

test('the dialog: "Check with an ATL first", a required name of at most 80 characters, and the amount', () => {
  const d = dialog([450, 'Top 10 P&L bonus', '💰']);
  assert.match(d.overlay.html, /<h3 id="birthdayAtlTitle">Check with an ATL first<\/h3>/);
  assert.match(d.overlay.html, /This Top 10 P&amp;L bonus is RM450, over RM300\. Confirm it with an ATL before giving it\./);
  assert.match(d.overlay.html, /<span>ATL who approved it<\/span><input type="text" class="input birthday-atl-input" maxlength="80"/);
  assert.equal(d.yes.disabled, true, 'no name, no claim');
});

test('the dialog: no name cannot be confirmed; Cancel and Escape answer null; a name is trimmed and returned', async () => {
  const empty = dialog([301, 'Halloween bonus', '💰']);
  empty.press('yes'); empty.key('Enter');
  assert.equal(empty.overlay.removed, false, 'pressing the claim button or Enter with no name does nothing');
  empty.type('   ');
  assert.equal(empty.yes.disabled, true, 'spaces are not a name');
  empty.press('no');
  assert.equal(await empty.answer, null);
  assert.equal(empty.overlay.removed, true);

  const escaped = dialog([301, 'x', '💰']);
  escaped.escape();
  assert.equal(await escaped.answer, null);

  const named = dialog([301, 'x', '💰']);
  named.type('  Siti  ');
  assert.equal(named.yes.disabled, false);
  named.press('yes');
  assert.equal(await named.answer, 'Siti');
});

test('Birthday Bonus keeps its own text', () => {
  const d = dialog([350]);
  assert.match(d.overlay.html, /🎂/);
  assert.match(d.overlay.html, /This birthday bonus is RM350, over RM300\. Confirm it with an ATL before giving it\./);
});

function approval(answer) {
  const asked = [];
  const context = vm.createContext({ askAtlName: async (...args) => { asked.push(args); return answer; } });
  vm.runInContext(`${LIMIT}\n${grab('overAtlLimit')}\n${grab('atlApprovalFor')}`, context);
  return { context, asked };
}

test('RM300 exactly needs no ATL; anything above asks, and the answer is the name or null', async () => {
  const none = approval('never asked');
  for (const amount of [300, '300', '300.00', 18, '', undefined, 'abc', -500]) assert.equal(await none.context.atlApprovalFor(amount, 'Top 10 P&L'), '', String(amount));
  assert.equal(none.asked.length, 0);

  const named = approval('Siti');
  for (const amount of [301, '300.01', '1,288']) assert.equal(await named.context.atlApprovalFor(amount, 'Top 10 P&L'), 'Siti', String(amount));
  assert.deepEqual(JSON.parse(JSON.stringify(named.asked[0])), [301, 'Top 10 P&L bonus', '💰']);
  assert.equal(await approval(null).context.atlApprovalFor(301, 'LTV'), null, 'cancelled');
});

// A Halloween Day 2 claim of a chosen amount, run for real with a faked server.
function halloween({ amount, atl }) {
  const calls = { posts: [], tickets: [], status: [], submitted: 0, reported: [], asked: [] };
  const button = { disabled: false, textContent: '' };
  const card = { querySelector: (selector) => (selector === '.hw-claim' ? button : { innerHTML: '' }) };
  const s = {
    username: 'zzali', brand: 'EZ', chatUrl: 'https://chat/1', claimedPrograms: {}, escalation: {}, inquiry: [],
    halloweenShared: false, halloweenMethod: '', halloweenPostLink: '', reloadDeposits: { halloween: '300' },
    matchedRow: { halloween: { day: 2, state: 'day2', brand: 'EZ', fullBrand: 'EZ96', tier: 'Tier 3', redPacket: amount, shareExtra: 28 } },
  };
  const context = vm.createContext({
    state: { A: s }, previewMode: false, BONUS_SHOWCASE_PREVIEW: false, selectedAgent: 'Aina', activeChats: [{ chatId: 'A', link: 'https://chat/1' }],
    HALLOWEEN_INQUIRY_PREFIX: 'Halloween Day ', inquiryOptions: ['Halloween Day 2'],
    setStatus: (text, kind) => calls.status.push({ text, kind }),
    fetch: async (url, init) => { const body = JSON.parse(init.body); calls.posts.push(body); return { json: async () => ({ ok: true, day: 2, amount }) }; },
    raiseClaimTicket: async (_chatId, program, value) => { calls.tickets.push({ program, amount: value }); return true; },
    askAtlName: async (...args) => { calls.asked.push(args); return atl; },
    chatListEl: { querySelector: () => card }, claimWriteInFlight: new Set(),
    logCaseOrigin: () => {}, reportClaim: (_chatId, claim) => calls.reported.push(claim), renderTickets: () => '', renderAutoFields: () => '', refreshInquiryChips: () => {},
    renderInquiryDropdown: () => '', refreshStatusChip: () => {}, renderStatusDropdown: () => '',
    submitRecord: async () => { calls.submitted++; }, addHalloweenActionNote: async () => {},
  });
  vm.runInContext([LIMIT, ...['reloadDepositValid', 'halloweenActionable', 'halloweenInput', 'halloweenPreviewClaimText', 'halloweenPreviewUndoText', 'overAtlLimit', 'atlApprovalFor', 'claimHalloween'].map(grab)].join('\n'), context);
  return { run: () => context.claimHalloween('A', button, card), calls, s };
}

test('a RM300 claim: no dialog, claimed and reported as today', async () => {
  const w = halloween({ amount: 300, atl: 'never asked' });
  await w.run();
  assert.equal(w.calls.asked.length, 0);
  assert.equal(w.s.claimedPrograms.halloween, true);
  assert.equal(w.calls.submitted, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(w.calls.reported)), [{ program: 'halloween', label: 'Halloween Day 2', source: '', inquiry: 'Halloween Day 2', amount: '300' }]);
});

test('a RM301 claim with no ATL name (Cancel): nothing is claimed, written or reported', async () => {
  const w = halloween({ amount: 301, atl: null });
  await w.run();
  assert.equal(w.calls.asked.length, 1);
  assert.deepEqual(w.calls.posts.map(p => p.preview), [true], 'only the check that writes nothing ran');
  assert.deepEqual(w.calls.tickets, []);
  assert.equal(w.s.claimedPrograms.halloween, undefined);
  assert.equal(w.calls.submitted, 0);
  assert.deepEqual(w.calls.reported, []);
  assert.deepEqual(w.calls.status.at(-1), { text: 'Not claimed: confirm the amount with an ATL first.', kind: 'info' });
});

test('a RM301 claim with an ATL name: claimed, and the name goes with the claim report', async () => {
  const w = halloween({ amount: 301, atl: 'Siti' });
  await w.run();
  assert.deepEqual(JSON.parse(JSON.stringify(w.calls.asked)), [[301, 'Halloween bonus', '💰']]);
  assert.equal(w.s.claimedPrograms.halloween, true);
  assert.equal(w.calls.submitted, 1);
  assert.equal(w.calls.reported[0].atlApprovedBy, 'Siti');
  assert.equal(w.calls.reported[0].amount, '301');
});

// The claim button handler is too large to run here, so its order is read from the source, as the Grace Period tests do.
const handler = app.slice(app.indexOf('if (btn.dataset.action === "claim") {'), app.indexOf('if (btn.dataset.action === "unclaim") {'));
const cancelled = /if \(atlApprovedBy === null\) \{\s*if \(FREE_BONUS_PROGRAMS\.has\(programKey\)\) s\.doubleBonusAck = "";\s*setStatus\("Not claimed: confirm the amount with an ATL first\.", "info"\);\s*return;\s*\}/;

test('every other bonus: the ATL step comes before the ticket, the Lark claim and the claim itself, and Cancel returns', () => {
  const step = handler.indexOf('atlApprovedBy = await atlApprovalFor(claimAmount, claimedSource?.label || programKey);');
  assert.ok(step > 0);
  for (const later of ['if (programKey !== "gracePeriod" && AUTO_TICKET_PROGRAMS[programKey]) {', 'fetch("/lark-claim"', 's.claimedPrograms[programKey] = true;', 'submitRecord(chatId, { auto: true, reason: `${allSources']) {
    assert.ok(handler.indexOf(later) > step, `the ATL step is before: ${later}`);
  }
  assert.match(handler.slice(step, step + 400), cancelled);
  assert.match(handler, /const claimAmount = riskClaim\?\.valid \? riskClaim\.formattedClaim : programHasAmount\(programKey\) \? extractAmountNumber\(claimedSource\?\.display\) : "";/);
  assert.match(handler, /amount: claimAmount, \.\.\.\(atlApprovedBy \? \{ atlApprovedBy \} : \{\}\),/, 'the amount checked is the amount reported, with the name');
});

test('Grace Period: the ATL step comes before its ticket and claim', () => {
  const grace = handler.slice(handler.indexOf('if (programKey === "gracePeriod") {'));
  const step = grace.indexOf('atlApprovedBy = await atlApprovalFor(amount, "Grace Period");');
  assert.ok(step > 0 && step < grace.indexOf('raiseClaimTicket(chatId, "gracePeriod", amount)') && step < grace.indexOf('s.claimedPrograms.gracePeriod = true;'));
  assert.match(grace.slice(step, step + 400), cancelled);
  assert.match(grace, /inquiry: "Grace Period", amount, \.\.\.\(atlApprovedBy \? \{ atlApprovedBy \} : \{\}\) \}\);/);
});

test('Birthday Bonus over RM300 works as before: its own dialog, "Approved by" saved first, asked once, and the name reported', () => {
  const birthday = handler.slice(handler.indexOf('if (programKey === "birthday") {'), handler.indexOf('if (programKey === "gracePeriod") {'));
  assert.match(birthday, /if \(check\.amount > ATL_APPROVAL_LIMIT\) \{\s*const atl = await askAtlName\(check\.amount\);\s*if \(!atl\) \{\s*s\.doubleBonusAck = "";\s*setStatus\("Not claimed: confirm the amount with an ATL first\.", "info"\);\s*return;/);
  assert.match(birthday, /body: JSON\.stringify\(\{ action: "approve", recordId: check\.recordId, username: s\.username, atl \}\)/);
  assert.match(birthday, /s\.birthdayCheck = \{ \.\.\.check, atl \};\s*atlApprovedBy = atl;/);
  assert.match(handler, /if \(programKey !== "birthday"\) \{\s*atlApprovedBy = await atlApprovalFor\(/, 'the shared step does not ask a second time');
});

// reportClaim with a faked fetch.
function reporter({ preview = false, training = false, readOnly = false, reply = { ok: true, warnings: [] } } = {}) {
  const sent = [], status = [];
  const context = vm.createContext({
    state: { A: { chatUrl: 'https://my.livechatinc.com/chats/C1/T1', username: 'zzali', brand: 'EZ', caRecordId: 'rec1', liveChatAccount: 'lc1', training, lookupReadOnly: readOnly } },
    previewMode: preview, selectedAgent: 'Aina', currentLiveChatAccount: 'lc1', Date, Math, JSON, String, setTimeout,
    setStatus: (text, kind) => status.push({ text, kind }),
    fetch: async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { json: async () => reply }; },
  });
  vm.runInContext(grab('reportClaim'), context);
  return { report: async (claim) => { context.reportClaim('A', claim); await new Promise((resolve) => setTimeout(resolve, 5)); }, sent, status };
}

test('the ATL name is sent to /claim-log with the claim; a claim of RM300 or less sends none', async () => {
  const w = reporter();
  await w.report({ program: 'topPnl', label: 'Top 10 P&L', source: 'RM301', inquiry: 'TOP P&L', amount: '301', atlApprovedBy: 'Siti' });
  await w.report({ program: 'ltvTest', label: 'LTV', source: 'RM300', inquiry: 'LTV', amount: '300' });
  assert.deepEqual(w.sent.map((s) => [s.url, s.body.claim.amount, s.body.claim.atlApprovedBy]), [['/claim-log', '301', 'Siti'], ['/claim-log', '300', undefined]]);
  assert.deepEqual(w.status, []);
});

test('admin preview, training and read-only lookups send nothing', async () => {
  for (const options of [{ preview: true }, { training: true }, { readOnly: true }]) {
    const w = reporter(options);
    await w.report({ program: 'topPnl', amount: '999', atlApprovedBy: 'Siti' });
    assert.deepEqual(w.sent, [], JSON.stringify(options));
  }
});

test('when Lark has no "ATL Approved By" column the agent is told the name was not saved, not that the claim failed', async () => {
  const skipped = reporter({ reply: { ok: true, warnings: ['x'], atlNotSaved: true } });
  await skipped.report({ program: 'topPnl', amount: '301', atlApprovedBy: 'Siti' });
  assert.deepEqual(skipped.status, [{ text: 'Bonus claimed and logged, but the ATL name could not be saved in Lark. Tell your ATL. Do not claim again.', kind: 'error' }]);
  const failed = reporter({ reply: { ok: true, warnings: ['Claim action completed, but Lark claim history is incomplete or uncertain.'] } });
  await failed.report({ program: 'topPnl', amount: '301', atlApprovedBy: 'Siti' });
  assert.match(failed.status[0].text, /claim logging needs attention/);
});
