// PG maintenance banner, Tier V glow and the quick PG ticket: the parts agents see. Fakes only, no page and no server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const context = vm.createContext({});
vm.runInContext(read('pg-features.js'), context);
const Pg = context.PgFeatures;
const app = read('app.js');
const fn = (name) => { const match = app.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm')); assert.ok(match, name); return match[0]; };
const plain = (value) => JSON.parse(JSON.stringify(value));

const NOW = Date.UTC(2026, 11, 27, 6, 0); // 14:00 in Malaysia
const HOUR = 3_600_000;
const record = (extra = {}) => ({ id: 'm1', affects: 'Both', brands: [], startedAt: NOW - HOUR, expectedEndAt: null, note: '', updatedAt: 1, ...extra });
const ALL_ON = { banner: true, tierGlow: true, quickTicket: true };

function bannerWorld(first = {}) {
  const w = { now: NOW, brand: 'EZ', typing: false, changes: 0, loads: 0, answer: { features: ALL_ON, active: record(), ended: null, ...first }, saved: new Map() };
  let click;
  w.host = { innerHTML: '', hidden: true, addEventListener: (type, run) => { click = run; } };
  w.open = () => Pg.createBanner({
    host: w.host, now: () => w.now, getBrand: () => w.brand, isTyping: () => w.typing, onChange: () => { w.changes += 1; },
    store: { getItem: (key) => w.saved.get(key) ?? null, setItem: (key, value) => w.saved.set(key, value) },
    load: async () => { w.loads += 1; if (!w.answer) throw new Error('down'); return { now: w.now, ...w.answer }; },
  });
  w.banner = w.open();
  w.press = (what) => click({ target: { closest: () => ({ dataset: { pg: what } }) } });
  return w;
}

test('red banner: one general notice with affects, start, expected end and no payment gateway name', () => {
  const html = Pg.bannerHtml({ active: record({ pg: 'ONEPAY', pgLabel: 'ONEPAY' }), brand: 'EZ', now: NOW });
  assert.match(html, /<strong>PG MAINTENANCE<\/strong>/);
  assert.match(html, /Affects: Both.*Since: 27\/12\/2026 13:00.*Expected end: Not confirmed/);
  assert.match(html, /Log the inquiry as PG Maintenance if the chat is about this/);
  assert.doesNotMatch(html, /ONEPAY/);
  assert.match(Pg.bannerHtml({ active: record({ expectedEndAt: NOW + HOUR }), brand: 'EZ', now: NOW }), /Expected end: 27\/12\/2026 15:00/);
});

test('admin page: the banner says that agents do not see it yet; agents\' widgets never ask for that view', () => {
  for (const extra of [{ active: record() }, { ended: { brands: [], endedAt: NOW } }]) {
    assert.match(Pg.bannerHtml({ ...extra, now: NOW, adminOnly: true }), /Banner switch is OFF for agents/);
    assert.doesNotMatch(Pg.bannerHtml({ ...extra, now: NOW }), /switch is OFF/);
  }
  assert.match(Pg.bannerHtml({ active: record(), now: NOW, folded: true, adminOnly: true }), /admin only/);
  assert.equal(app.split('pg-maintenance?preview=1').length, 2);
  assert.match(app, /previewMode \? "\/pg-maintenance\?preview=1" : "\/pg-maintenance"/);
  assert.match(app, /let previewMode = !IS_EMBEDDED_APP;/);
});

test('an older answer from the server does not undo a newer one for two minutes; after that it is believed', async () => {
  const w = bannerWorld({ rev: 1, active: null });
  await w.banner.refresh();
  w.banner.show({ rev: 2, now: w.now, features: ALL_ON, active: record() });
  assert.equal(w.host.hidden, false, 'shown at once');
  w.now += 60_000;
  await w.banner.tick();
  assert.equal(w.loads, 2);
  assert.match(w.host.innerHTML, /PG MAINTENANCE/);
  w.now += 60_000;
  await w.banner.tick();
  assert.equal(w.host.hidden, true);
});

test('nothing active: no HTML at all and the banner takes no space', async () => {
  assert.equal(Pg.bannerHtml({ now: NOW }), '');
  const w = bannerWorld({ active: null });
  await w.banner.refresh();
  assert.equal(w.host.hidden, true);
  assert.equal(w.host.innerHTML, '');
});

test('brands: hidden for another brand, shown with the brand names while the brand is unknown or no chat is open', () => {
  const active = record({ brands: ['EZ', 'VS'] });
  assert.match(Pg.bannerHtml({ active, brand: 'ez', now: NOW }), /PG MAINTENANCE/);
  assert.equal(Pg.bannerHtml({ active, brand: 'RM', now: NOW }), '');
  assert.match(Pg.bannerHtml({ active, brand: '', now: NOW }), /Brands: EZ, VS/);
  assert.equal(Pg.bannerHtml({ ended: { brands: ['VS'], endedAt: NOW }, brand: 'EZ', now: NOW }), '');
});

test('green message for ten minutes after it ends, then nothing, also without a new answer from the server', async () => {
  const w = bannerWorld({ active: null, ended: { id: 'm1', brands: [], endedAt: NOW } });
  await w.banner.refresh();
  assert.match(w.host.innerHTML, /PG is back to normal/);
  w.now += 10 * 60_000 - 1;
  w.banner.paint();
  assert.equal(w.host.hidden, false);
  w.now += 1;
  w.banner.paint();
  assert.equal(w.host.hidden, true);
});

test('an expected end that has passed stays red and says so', () => {
  const html = Pg.bannerHtml({ active: record({ expectedEndAt: NOW - 1 }), now: NOW });
  assert.match(html, /pg-red/);
  assert.match(html, /Expected end has passed/);
});

test('a failed refresh keeps the last banner and says when it was last checked', async () => {
  const w = bannerWorld();
  await w.banner.refresh();
  w.answer = null;
  w.now += 60_000;
  await w.banner.tick();
  assert.equal(w.loads, 2);
  assert.match(w.host.innerHTML, /PG MAINTENANCE/);
  assert.match(w.host.innerHTML, /Last checked 14:00/);
});

test('HTML in the note and the brand names is shown as plain text', () => {
  const html = Pg.bannerHtml({ active: record({ note: '<img src=x onerror=alert(1)>', brands: ['<b>EZ'] }), now: NOW });
  assert.doesNotMatch(html, /<img|<b>EZ/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('folding stays for the same notice, also after a reload; an edited or new one opens again', async () => {
  const w = bannerWorld();
  await w.banner.refresh();
  w.press('fold');
  assert.match(w.host.innerHTML, /pg-folded/);
  const reloaded = w.open();
  await reloaded.refresh();
  assert.match(w.host.innerHTML, /pg-folded/);
  w.answer.active = record({ updatedAt: 2 });
  await reloaded.refresh();
  assert.doesNotMatch(w.host.innerHTML, /pg-folded/);
  w.press('fold');
  w.press('unfold');
  assert.doesNotMatch(w.host.innerHTML, /pg-folded/);
});

test('while the agent types, a change waits; it is applied afterwards', async () => {
  const w = bannerWorld({ active: null });
  await w.banner.refresh();
  w.answer.active = record();
  w.typing = true;
  await w.banner.refresh();
  assert.equal(w.host.hidden, true);
  w.typing = false;
  await w.banner.tick();
  assert.equal(w.host.hidden, false);
});

test('the server is asked once a minute, and when a chat opens at most every ten seconds', async () => {
  const w = bannerWorld();
  await w.banner.refresh();
  for (let i = 0; i < 11; i += 1) { w.now += 5_000; await w.banner.tick(); }
  assert.equal(w.loads, 1);
  w.now += 5_000;
  await w.banner.tick();
  assert.equal(w.loads, 2);
  await w.banner.chatOpened();
  assert.equal(w.loads, 2);
  w.now += 10_000;
  await w.banner.chatOpened();
  assert.equal(w.loads, 3);
});

test('all switches OFF: no banner, no glow, no button', async () => {
  const w = bannerWorld({ features: { banner: false, tierGlow: false, quickTicket: false } });
  await w.banner.refresh();
  assert.equal(w.host.innerHTML, '');
  assert.equal(w.host.hidden, true);
  assert.equal(w.banner.isOnFor('EZ'), false);
  assert.deepEqual(plain(Pg.createGlow()('chat', 'Tier V', w.banner.features().tierGlow)), { className: '', style: '' });
  assert.equal(Pg.wantsQuickTicket({ on: w.banner.features().quickTicket, inquiries: ['PG Maintenance'], maintenance: true }), false);
  const html = read('index.html');
  assert.match(html, /<div id="pgBanner"[^>]* hidden><\/div>/);
  assert.ok(html.indexOf('id="pgBanner"') < html.indexOf('class="main-tabs"'), 'above the tabs, so it shows on all of them');
});

test('glow: Tier V only, a soft pulse first and then steady; another chat starts fresh', () => {
  let now = 0;
  const glow = Pg.createGlow(() => now);
  assert.match(glow('a', 'Tier V', true).className, /tier-v-pulse/);
  now = 1500;
  assert.match(glow('a', 'V', true).style, /-1500ms/, 'a redraw carries on instead of starting again');
  now = 5000;
  assert.equal(glow('a', 'Tier V', true).className, ' tier-v-glow');
  for (const tier of ['Tier 3', 'Tier IV', 'Tier VI', 'VIP', '', undefined, null]) assert.equal(glow('b', tier, true).className, '', String(tier));
  assert.match(glow('c', 'Tier V', true).className, /tier-v-pulse/);
  assert.match(read('pg-features.css'), /prefers-reduced-motion/);
});

test('the button: for the inquiry, or for a maintenance on this brand, and not otherwise', async () => {
  const wants = (extra) => Pg.wantsQuickTicket({ on: true, ...extra });
  assert.equal(wants({ inquiries: ['PG Maintenance'] }), true);
  assert.equal(wants({ inquiries: ['Feedback'] }), false);
  assert.equal(wants({}), false);
  const w = bannerWorld({ active: record({ brands: ['EZ'] }) });
  await w.banner.refresh();
  assert.equal(wants({ maintenance: w.banner.isOnFor('EZ') }), true);
  assert.equal(wants({ maintenance: w.banner.isOnFor('VS') }), false);
  assert.equal(wants({ maintenance: w.banner.isOnFor('') }), false, 'brand not known yet');
});

/* ---- the ticket form ---- */

const OPTIONS = {
  queries: [{ value: 'wd_delay', label: 'WD DELAY' }, { value: 'OTHERS', label: 'OTHERS' }, { value: 'others_for_pym', label: 'OTHERS (FOR PYM)' }, { value: 'others_for_cs_cbd', label: 'OTHERS (FOR CS/CBD)' }],
  gateways: [{ value: 'ONEPAY', label: 'ONEPAY' }, { value: 'WINPAY', label: 'WINPAY' }, { value: 'cancel_withdrawal', label: 'CANCEL WITHDRAWAL' }],
  statuses: [{ value: 'Open', label: 'Open' }, { value: 'IN_PROGRESS', label: 'PYM PROCESSING' }, { value: 'SOLVED', label: 'CS TEAM SOLVED' }],
  levels: [{ value: 'VVIP', label: 'VVIP' }, { value: '4_8', label: '4-8' }],
  brands: [{ value: 'EZ96', label: 'EZ96' }, { value: 'VS96', label: 'VS96' }],
  departments: [{ id: 7, code: 'PYM_MYR', name: 'PAYMENT MYR/PHP/PKR' }, { id: 8, code: 'CS', name: 'CS' }],
  markets: [{ id: 1, code: 'MYR', label: 'Malaysia' }],
};
const FIELD = { memberUserId: 'member_id', brand: 'member_platform', queries: 'query_type', status: 'status', transactionId: 'transaction_id', paymentGateway: 'payment_gateway', amount: 'amount', remarks: 'remarks', vipLevel: 'member_level' };
const SPECS = Object.keys(FIELD).map((stateKey) => ({ stateKey }));
const build = (values) => plain(Pg.buildTicketFields({ specs: SPECS, fieldFor: ({ stateKey }) => ({ key: FIELD[stateKey], label: stateKey, type: stateKey === 'amount' ? 'NUMBER' : 'TEXT' }), values, departments: OPTIONS.departments, markets: OPTIONS.markets }));

function form(extra = {}, { duplicates = [] } = {}) {
  const sent = [];
  const model = Pg.quickTicketModel({
    player: { memberId: 'fakeplayer', brand: 'EZ96', tier: 'Tier V' }, options: OPTIONS, statusDefault: 'Open', defaultMarket: 'MYR',
    findDuplicate: async () => duplicates, create: async ({ values }) => { sent.push(build(values).fields); return { ok: true, ref: `TK-${sent.length}` }; }, ...extra,
  });
  return { model, sent };
}
function complete(model, kind) {
  model.choose(kind);
  model.set('transactionId', 'WD-1');
  model.set('amount', '1,250.50');
  if (kind === 'others') model.set('queries', 'OTHERS');
  if (kind !== 'cancel') model.set('paymentGateway', 'ONEPAY');
}

test('each of the three buttons sends its own query type and payment gateway, with the department, market and level filled in', async () => {
  const expected = { delay: ['wd_delay', 'ONEPAY'], cancel: ['others_for_pym', 'cancel_withdrawal'], others: ['OTHERS', 'ONEPAY'] };
  for (const [kind, [query, gateway]] of Object.entries(expected)) {
    const { model, sent } = form();
    complete(model, kind);
    assert.equal((await model.submit()).ok, true, kind);
    assert.deepEqual(sent, [{ member_id: 'fakeplayer', member_platform: 'EZ96', query_type: query, status: 'IN_PROGRESS', transaction_id: 'WD-1', payment_gateway: gateway, amount: 1250.5, remarks: kind === 'cancel' ? 'Please cancel this withdrawal. Please prioritise as this is a Tier V player.' : Pg.TIER_V_REMARK, member_level: 'VVIP', toDepartment: 'PYM_MYR', market: 'MYR' }]);
  }
});

test('Cancel Withdrawal does not ask for a payment gateway; Others asks for the query type', () => {
  const { model } = form();
  model.choose('cancel');
  assert.deepEqual(plain(model.missing()), ['transactionId']);
  model.choose('others');
  assert.deepEqual(plain(model.missing()), ['transactionId', 'queries']);
});

test('the payment gateway starts empty and may stay empty; Cancel Withdrawal keeps its own', async () => {
  for (const kind of ['delay', 'others']) {
    const { model, sent } = form();
    model.choose(kind);
    assert.deepEqual([model.get('paymentGateway'), model.isAuto('paymentGateway'), model.problem('paymentGateway')], ['', false, ''], kind);
    model.set('transactionId', 'WD-1');
    model.set('amount', '50');
    if (kind === 'others') model.set('queries', 'OTHERS');
    assert.equal((await model.submit()).ok, true, kind);
    assert.ok(!('payment_gateway' in sent[0]), 'an empty one is not sent');
    model.choose('cancel');
    assert.equal(model.get('paymentGateway'), 'cancel_withdrawal');
  }
  const strict = form({ required: ['paymentGateway'] }).model;
  complete(strict, 'delay');
  strict.set('paymentGateway', '');
  assert.deepEqual(plain(strict.missing()), ['paymentGateway'], 'only when the ticket system itself insists on it');
});

test('the status is never asked for: PYM PROCESSING, also when the agent empties it; without that one the ticket default, else Open', async () => {
  const without = OPTIONS.statuses.filter((option) => option.value !== 'IN_PROGRESS');
  for (const [statuses, statusDefault, expected] of [[OPTIONS.statuses, 'OPEN', 'IN_PROGRESS'], [OPTIONS.statuses, '', 'IN_PROGRESS'], [without, 'SOLVED', 'SOLVED'], [without, 'OPEN', 'Open'], [without, '', 'Open'], [without, 'Renamed', 'Open']]) {
    const { model, sent } = form({ statusDefault, required: ['status'], options: { ...OPTIONS, statuses } });
    complete(model, 'delay');
    assert.deepEqual([model.get('status'), model.problem('status'), model.isOptional('status'), plain(model.missing())], [expected, '', true, []]);
    model.set('status', '');
    assert.deepEqual(plain(model.missing()), []);
    await model.submit();
    assert.equal(sent[0].status, expected);
  }
  const { model, sent } = form();
  complete(model, 'delay');
  model.set('status', 'SOLVED');
  await model.submit();
  assert.equal(sent[0].status, 'SOLVED', 'the agent can still choose another one');
  const bare = form({ options: { ...OPTIONS, statuses: [] } });
  complete(bare.model, 'delay');
  assert.deepEqual(plain(bare.model.missing()), []);
});

test('the default of a live form field is read under both of its names', () => {
  assert.equal(Pg.fieldDefault({ default: 'OPEN' }), 'OPEN', 'as GET /fields sends it');
  assert.equal(Pg.fieldDefault({ defaultValue: 'Open' }), 'Open');
  assert.equal(Pg.fieldDefault({ default: { value: 'OPEN' } }), 'OPEN');
  for (const field of [undefined, {}, { default: null }]) assert.equal(Pg.fieldDefault(field), '');
  assert.match(app, /statusDefault: PgFeatures\.fieldDefault\(field\("status"\)\)/);
});

test('a missing Transaction ID or a wrong amount blocks Create; an empty amount does not', async () => {
  for (const key of ['transactionId']) {
    const { model, sent } = form();
    complete(model, 'delay');
    model.set(key, ' ');
    assert.deepEqual(plain(model.missing()), [key]);
    assert.equal((await model.submit()).ignored, true);
    assert.equal(sent.length, 0);
  }
  const { model } = form();
  complete(model, 'delay');
  for (const amount of ['0', '-5', 'ten']) { model.set('amount', amount); assert.deepEqual(plain(model.missing()), ['amount']); assert.match(model.problem('amount'), /above 0, or leave it empty/); }
  const { model: empty, sent } = form();
  complete(empty, 'delay');
  empty.set('amount', ' ');
  assert.deepEqual([plain(empty.missing()), empty.problem('amount')], [[], '']);
  assert.equal((await empty.submit()).ok, true);
  assert.ok(!('amount' in sent[0]), 'an empty amount is not sent, and never as 0');
  const strict = form({ required: ['amount'] }).model;
  complete(strict, 'delay');
  strict.set('amount', '');
  assert.deepEqual(plain(strict.missing()), ['amount'], 'only when the ticket system itself insists on it');
});

test('filled-in values can be changed, lose their Auto label, and the changed value is what is sent', async () => {
  const { model, sent } = form();
  complete(model, 'delay');
  assert.ok(model.isAuto('departmentId') && model.isAuto('vipLevel'));
  model.set('departmentId', '8');
  model.set('vipLevel', '4_8');
  model.set('remarks', 'my own words');
  assert.ok(!model.isAuto('departmentId') && !model.isAuto('vipLevel'));
  model.choose('cancel');
  model.choose('delay');
  assert.equal(model.get('transactionId'), 'WD-1', 'typed data stays between the buttons');
  assert.equal(model.get('paymentGateway'), 'ONEPAY');
  await model.submit();
  assert.deepEqual([sent[0].toDepartment, sent[0].member_level, sent[0].remarks], ['CS', '4_8', 'my own words']);
});

test('Cancel Withdrawal has its own remarks; what the agent writes stays, whichever button is chosen', () => {
  const tierV = 'Please prioritise this withdrawal as this is a Tier V player';
  const { model } = form();
  for (const [kind, text] of [['delay', tierV], ['cancel', 'Please cancel this withdrawal. Please prioritise as this is a Tier V player.'], ['others', tierV]]) {
    model.choose(kind);
    assert.deepEqual([model.get('remarks'), model.isAuto('remarks'), model.values().remarks], [text, true, text]);
  }
  const other = form({ player: { memberId: 'x', brand: 'EZ96', tier: 'Tier 3' } }).model;
  for (const [kind, text] of [['delay', ''], ['cancel', 'Please cancel this withdrawal.'], ['others', '']]) {
    other.choose(kind);
    assert.deepEqual([other.get('remarks'), other.isAuto('remarks')], [text, !!text]);
  }
  for (const own of ['my own words', '']) {
    model.set('remarks', own);
    for (const kind of ['delay', 'cancel', 'others']) { model.choose(kind); assert.deepEqual([model.get('remarks'), model.isAuto('remarks')], [own, false]); }
  }
});

test('the Tier V remark is only there for Tier V', () => {
  assert.equal(form().model.get('remarks'), 'Please prioritise this withdrawal as this is a Tier V player');
  for (const tier of ['Tier 3', '', undefined]) assert.equal(form({ player: { memberId: 'x', brand: 'EZ96', tier } }).model.get('remarks'), '');
});

test('an option or default that is not in the live lists stays empty with a message, and nothing is guessed', () => {
  const gone = form({ options: { ...OPTIONS, levels: [{ value: 'vvip_old', label: 'VVIP old' }], departments: [{ id: 8, code: 'CS', name: 'CS' }], gateways: [], queries: [] } }).model;
  gone.choose('cancel');
  for (const key of ['vipLevel', 'departmentId', 'paymentGateway', 'queries']) { assert.equal(gone.get(key), '', key); assert.match(gone.problem(key), /not found/, key); }
  assert.match(gone.problem('queries'), /^OTHERS \(FOR PYM\) was not found/);
  gone.choose('delay');
  assert.match(gone.problem('queries'), /^WD DELAY was not found/);
  gone.set('departmentId', '8');
  assert.equal(gone.problem('departmentId'), '');
});

test('a double click makes one ticket', async () => {
  const { model, sent } = form();
  complete(model, 'delay');
  const [first, second] = await Promise.all([model.submit(), model.submit()]);
  assert.equal(first.ok, true);
  assert.equal(second.ignored, true);
  assert.equal((await model.submit()).ignored, true, 'nor after it was created');
  assert.equal(sent.length, 1);
});

test('the same Transaction ID is asked about once; a second press creates it, another ID is checked again', async () => {
  const { model, sent } = form({}, { duplicates: ['TK-9'] });
  complete(model, 'delay');
  assert.deepEqual(plain(await model.submit()), { ask: true, refs: ['TK-9'], unchecked: false });
  model.set('transactionId', 'WD-2');
  assert.equal((await model.submit()).ask, true);
  assert.equal(sent.length, 0);
  assert.equal((await model.submit()).ok, true);
  assert.equal(sent.length, 1);
  const failing = form({ findDuplicate: async () => { throw new Error('search down'); } }).model;
  complete(failing, 'delay');
  assert.equal((await failing.submit()).unchecked, true);
});

test('when creating fails, everything typed stays and it can be tried again', async () => {
  let tries = 0;
  const { model } = form({ create: async () => { tries += 1; if (tries === 1) throw new Error('no connection'); return { ok: true, ref: 'TK-1' }; } });
  complete(model, 'delay');
  assert.deepEqual(plain(await model.submit()), { ok: false, error: 'no connection' });
  assert.equal(model.get('transactionId'), 'WD-1');
  assert.equal((await model.submit()).ok, true);
});

test('attachments: type, size and number are checked', () => {
  const file = (extra = {}) => ({ name: 'a.png', type: 'image/png', size: 10, ...extra });
  assert.equal(Pg.fileProblem([], [file()]), '');
  assert.match(Pg.fileProblem([], [file({ type: 'text/html' })]), /must be PNG/);
  assert.match(Pg.fileProblem([], [file({ size: 1024 * 1024 })]), /under 1MB/);
  assert.match(Pg.fileProblem(Array(6).fill(file()), [file()]), /up to 6/);
});

/* ---- in the widget ---- */

test('the ticket keeps the player it was opened for: chat link, case and login are taken before the first wait', () => {
  const body = fn('openPgTicket');
  const firstWait = body.indexOf('await ');
  for (const taken of ['const account = currentLiveChatAccount', 'const player = {', 'const context = ticketChatContext(chatId, account)']) {
    assert.ok(body.indexOf(taken) > 0 && body.indexOf(taken) < firstWait, taken);
  }
  assert.doesNotMatch(body.slice(firstWait), /ticketChatContext\(|= currentLiveChatAccount/);
  assert.match(fn('ticketChatContext'), /s\.caRecordId && !s\.lookupReadOnly/);
});

test('the New ticket form and the quick ticket send through the same function, to the same address', async () => {
  assert.match(fn('openPgTicket'), /postNewTicket\(/);
  assert.match(app, /const data = await postNewTicket\(\{ fields, files, author: ticketAuthor\(s\), \.\.\.ticketChatContext\(chatId\) \}\)/);
  const posts = [];
  const sandbox = vm.createContext({ FormData, JSON, TICKET_FIELD_SPECS: [{ stateKey: 'queries' }], ticketFieldFor: () => ({ key: 'query_type' }), ticketChoiceDisplayLabel: (key, value) => `${key}:${value}`, ticketAttachmentField: () => ({ key: 'attachment' }), fetch: async (url, options) => { posts.push([url, options]); return { json: async () => ({ ok: true }) }; } });
  vm.runInContext(fn('postNewTicket'), sandbox);
  const ticket = { fields: { a: 1 }, author: { accountKey: 'lc1' }, caseContext: { caRecordId: 'rec' }, chatLink: 'https://chat.test/1' };
  await sandbox.postNewTicket({ ...ticket, files: [] });
  await sandbox.postNewTicket({ ...ticket, files: [new File(['x'], 'a.png', { type: 'image/png' })] });
  assert.deepEqual(posts.map(([url]) => url), ['/ticket-create', '/ticket-create']);
  assert.deepEqual(JSON.parse(posts[0][1].body), ticket);
  assert.deepEqual(JSON.parse(posts[1][1].body.get('ticket')), ticket);
  assert.equal(posts[1][1].body.get('attachment').name, 'a.png');
  await sandbox.postNewTicket({ ...ticket, fields: { query_type: 'wd_delay' }, files: [], tracking: { inquiry: ['PG Maintenance'] } });
  assert.deepEqual(JSON.parse(posts[2][1].body).tracking, { inquiry: ['PG Maintenance'], queryType: 'query_type:wd_delay' }, 'the query type goes along as the form shows it');
});

test('the button is right under the customer lookup, in the widget and in the test preview', () => {
  for (const card of [fn('renderExpandedCard'), read('pg-test.js').slice(read('pg-test.js').indexOf('card.innerHTML = `<div class="chat-card">'))]) {
    const at = card.indexOf('<div class="quick-ticket-slot">');
    assert.ok(card.indexOf('username-row') < at && at < card.indexOf('player-info-slot'));
    assert.equal(card.split('<div class="quick-ticket-slot">').length, 2, 'only once');
  }
});

test('the button needs a finished lookup of the player in the username box', () => {
  const sandbox = vm.createContext({});
  vm.runInContext(`${fn('caseNeverLookedUp')}\n${fn('playerLookedUp')}`, sandbox);
  const looked = (s) => sandbox.playerLookedUp(s);
  assert.equal(looked({ username: 'player1', lookedUpFor: 'player1' }), true, 'also when nothing was found');
  assert.equal(looked({ username: 'Player1 ', lookedUpFor: 'player1', usernameDraft: 'PLAYER1' }), true);
  assert.equal(looked({ username: 'player1', lookedUpFor: 'player1', usernameDraft: 'player2' }), false, 'another name typed in');
  assert.equal(looked({ username: 'player2', lookedUpFor: 'player1', matchedRow: {}, caRecordId: 'rec' }), false);
  assert.equal(looked({ username: 'player1', lookedUpFor: '', matchedRow: {}, caRecordId: 'rec' }), false, 'the last lookup failed');
  assert.equal(looked({ username: 'player1', lookedUpFor: 'player1', lookupInFlight: true }), false);
  assert.equal(looked({ username: 'player1' }), false);
  assert.equal(looked({ username: 'player1', caRecordId: 'rec' }), true, 'a chat saved before this version');
  assert.equal(looked({ username: 'player2', usernameDraft: 'player2', caRecordId: 'rec' }), false, 'such a chat, with another name typed in');
  assert.equal(looked({ username: 'player2', lookedUpFor: 'player1', usernameDraft: 'player1' }), true, 'the first name typed back in');
  assert.equal(looked({}), false);
  assert.equal(looked(undefined), false);
  const run = fn('runLookup');
  assert.ok(run.indexOf('s.lookedUpFor = ""') < run.indexOf('await fetchBonusRow') && run.indexOf('await fetchBonusRow') < run.indexOf('s.lookedUpFor = username'));
  assert.match(app, /wanted && playerLookedUp\(s\)/);
});

test('admin page: the line to fill in agent names is really gone while it is hidden', () => {
  assert.match(read('bonus-admin.html'), /id="pgFill" class="pg-confirm" hidden/);
  assert.match(read('bonus-admin.css'), /\.pg-confirm\[hidden\] \{ display: none; \}/);
});

test('admin page: the Go live switches are gone, and every element its script uses is there', () => {
  const page = read('bonus-admin.html'), script = read('pg-admin.js');
  assert.doesNotMatch(page + script, /pgSwitch|Go live/);
  for (const [, id] of script.matchAll(/\bel\("([A-Za-z]+)"\)/g)) assert.ok(page.includes(`id="${id}"`), id);
});

test('a WD Delay or Cancel Withdrawal ticket makes the case PG Maintenance, Unsolved; what is already set stays', () => {
  const after = (kind, inquiry, status) => { const got = plain(Pg.caseAfterTicket({ kind, inquiry, status })); return [got.inquiry, got.status, got.changed]; };
  for (const kind of ['delay', 'cancel']) {
    assert.deepEqual(after(kind, [], ''), [['PG Maintenance'], 'Unsolved', true]);
    assert.deepEqual(after(kind, ['Feedback'], ''), [['Feedback', 'PG Maintenance'], 'Unsolved', true], 'the one pair that may go together');
    assert.deepEqual(after(kind, ['PG Maintenance'], ''), [['PG Maintenance'], 'Unsolved', true]);
    assert.deepEqual(after(kind, [], 'Solved'), [['PG Maintenance'], 'Solved', true]);
    assert.deepEqual(after(kind, ['PG Maintenance'], 'Solved'), [['PG Maintenance'], 'Solved', false]);
    assert.deepEqual(after(kind, ['Free Spin'], 'Given'), [['Free Spin'], 'Given', false], 'a claimed bonus is never overwritten');
    assert.deepEqual(after(kind, ['Complain'], ''), [['Complain'], '', false]);
  }
  for (const kind of ['others', '', undefined]) assert.deepEqual(after(kind, [], ''), [[], '', false]);
});

test('the case is filled in only after the ticket exists, and only if it is still the same player and case', async () => {
  const run = async ({ kind = 'delay', result = { ok: true, ref: 'TK-1' }, during = () => {}, before = {} } = {}) => {
    const s = { username: 'fakeplayer', brand: 'EZ96', caRecordId: 'recA', inquiry: [], status: '', escalation: {}, ...before };
    const posted = []; let create; let saves = 0; const notes = [];
    const sandbox = vm.createContext({
      state: { A: s }, quickTicketPopup: null, quickTicketOpening: false, currentLiveChatAccount: 'lc1', previewMode: false, activeChats: [{ chatId: 'A' }],
      ticketFields: [{}], ticketConfigLive: { departments: [{}], markets: [] }, TICKET_FIELD_SPECS: [], ticketFieldFor: () => null, ticketCreateInFlight: new Set(), ticketSearchResultsByChat: new Map(),
      isConfirmedNonVvip: () => false, ticketChatContext: () => ({ tracking: { inquiry: [...s.inquiry] } }), storedTicketEmail: () => '', loadDefaultMarket: async () => ({ code: 'MYR' }), compressPicture: null,
      liveChatAgentTokens: () => ({}), noteTicketAccountUsed() {}, storeTicketEmail() {}, setStatus: (text) => notes.push(text), logCaseOrigin() {}, saveState: () => { saves += 1; }, chatListEl: { querySelector: () => null },
      postNewTicket: async (sent) => { posted.push(plain(sent.tracking.inquiry)); during(sandbox.state, s); return result; },
      PgFeatures: { ...Pg, buildTicketFields: () => ({ fields: {} }), openQuickTicket: (options) => { create = options.create; return { chatChanged() {} }; } },
    });
    vm.runInContext(`${fn('fillCase')}\n${fn('openPgTicket')}`, sandbox);
    await sandbox.openPgTicket('A');
    await create({ values: {}, kind, files: [] });
    return { case: [plain(s.inquiry), s.status], tracked: posted[0], saves, note: notes.at(-1) };
  };
  const good = await run();
  assert.deepEqual(good.case, [['PG Maintenance'], 'Unsolved']);
  assert.deepEqual(good.tracked, ['PG Maintenance'], 'the tracking table gets its row with the ticket');
  assert.equal(good.saves, 1);
  assert.match(good.note, /TK-1 created for fakeplayer\. Case set to PG Maintenance, Unsolved\./);
  assert.deepEqual((await run({ result: { ok: false, error: 'no' } })).case, [[], ''], 'no ticket, no change');
  const others = await run({ kind: 'others' });
  assert.deepEqual([others.case, others.tracked, others.saves], [[[], ''], [], 0]);
  assert.deepEqual((await run({ before: { inquiry: ['Free Spin'], status: 'Given' } })).case, [['Free Spin'], 'Given']);
  for (const [why, during] of [['another player', (all, s) => { s.username = 'other'; }], ['another case', (all, s) => { s.caRecordId = 'recB'; }], ['the chat is gone', (all) => { delete all.A; }]]) {
    assert.deepEqual((await run({ during })).case, [[], ''], why);
  }
  for (const before of [{ lookupReadOnly: true }, { followUpRef: 'TK-0' }]) assert.deepEqual((await run({ before })).case, [[], ''], 'a chat that is not logged stays untouched');
});

test('only a created ticket fills in the case (fillCase), and nothing goes to the customer', () => {
  const all = app.slice(app.indexOf('// ---- PG maintenance banner'), app.indexOf('// The training player also sees every custom bonus'));
  const block = all.replace(fn('fillCase'), '');
  assert.notEqual(block, all);
  assert.doesNotMatch(fn('fillCase'), /submitRecord|fetch\(|send_event|sendMessage|putMessage/, 'filled in as if picked by the agent; saving stays as it was');
  assert.equal(app.split('fillCase(').length, 3, 'one place calls it');
  assert.ok(block.length > 1000);
  assert.doesNotMatch(block, /inquiry\s*=|inquiry\.push|send_event|sendMessage|putMessage|qa-export/);
  assert.doesNotMatch(read('pg-features.js'), /fetch\(|XMLHttpRequest|sendBeacon/);
});

test('the test preview only ever calls the test address, always with the test header', () => {
  const page = read('pg-test.js');
  assert.deepEqual(page.match(/fetch\([^,]*/g), ['fetch("/feature-test"']);
  assert.match(page, /"X-Test-Mode": "1"/);
  assert.doesNotMatch(page, /XMLHttpRequest|sendBeacon|localStorage|sessionStorage|indexedDB/);
  assert.match(read('pg-test.html'), /TEST MODE, nothing is saved or sent/);
});
