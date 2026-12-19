import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv } from './_lib/lark.js';
import { saveCaseContext, vipSnapshot, RETENTION_MS, CONTEXT_FIELDS } from './_lib/case-context.js';
import { handler as exportHandler, exportRow, exportQuery, selectTexts, resetExportCache } from './qa-export.js';
import { handler as retention, expiredRecord } from './qa-retention.js';
import { appendClaim, stableClaimToken, persistClaimHistory, CLAIM_FIELDS } from './_lib/claim-history.js';
import { putRetained } from './_lib/retained-kv.js';
import { loggedIssues } from '../qa/scan.js';
import { handler as claimHandler } from './claim-log.js';
import { handler as tickHandler } from './unknown-tick.js';
import { handler as ticketHandler } from './ticket-create.js';

const json = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
let serial = 0;
function fake(t, { fields = CONTEXT_FIELDS, rows = [], records = {}, pageToken = '', missing = [], claims = [], inquiryOptions = ['Deposit Challange', '12hour VIP Deposit Booster '], inquiryFailure = false, optionFields = {} } = {}) {
  const env = { LARK_APP_ID: `fake${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `fake-base${serial}`, LARK_TABLE_CUSTOMER_APPROACHING: 'cases', LARK_TABLE_BONUS_CLAIM_LOG: 'claims', QA_EXPORT_KEY: 'fake-export', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', SCAN_KEY: 'fake-admin' };
  initEnv(env); resetExportCache();
  const calls = [];
  const original = globalThis.fetch;
  let fieldReads = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || 'GET', body });
    if (url.pathname.includes('tenant_access_token')) return json({ code: 0, tenant_access_token: 'fake', expire: 1000 });
    const claimTable = url.pathname.includes('/tables/claims/');
    if (url.pathname.endsWith('/fields')) {
      if (!claimTable && ++fieldReads > 1 && inquiryFailure) return new Response('{}', { status: 400 });
      return json({ code: 0, data: { items: (claimTable ? CLAIM_FIELDS : [...new Set([...fields, 'Username', 'Brand', 'Agent Name', 'Inquiry', 'Status', 'Released amount', 'Created Time', 'Agent Acknowledgment For Double Bonus'])]).filter(name => !missing.includes(name)).map(name => ({ field_name: name, type: name === 'Created Time' ? 1001 : 1, ...(name === 'Inquiry' ? { property: { options: inquiryOptions.map((name, id) => ({ id, name })) } } : {}), ...(optionFields[name] ? { property: { options: optionFields[name] } } : {}) })) } });
    }
    if (url.pathname.endsWith('/records/search')) return json({ code: 0, data: { items: claimTable ? claims : rows, has_more: !claimTable && !!pageToken, page_token: pageToken } });
    if (options.method === 'PUT') return json({ code: 0, data: { record: { record_id: url.pathname.split('/').at(-1), fields: body.fields } } });
    if (options.method === 'POST' && url.pathname.endsWith('/records')) return json({ code: 0, data: { record: { record_id: 'new-claim', fields: body.fields } } });
    if (options.method === 'DELETE') return json({ code: 0, data: { deleted: true } });
    if (url.pathname.includes('/records/')) return json({ code: 0, data: { record: records[url.pathname.split('/').at(-1)] || { record_id: 'r', fields: { 'Agent Name': 'Agent', Username: 'player' } } } });
    throw Error(`Unexpected fake request ${url.pathname}`);
  };
  t.after(() => { globalThis.fetch = original; resetExportCache(); });
  return { env, calls };
}
const result = async promise => { const r = await promise; return { status: r.statusCode, body: JSON.parse(r.body) }; };
const writes = calls => calls.filter(c => ['PUT', 'DELETE'].includes(c.method) || (c.method === 'POST' && c.url.pathname.endsWith('/records')));

test('VIP snapshot distinguishes a real match, a confirmed no-match and failures', () => {
  assert.equal(vipSnapshot({ pnlRecordId: 'p', notVip: false }).status, 'VVIP');
  assert.equal(vipSnapshot({ notVip: true }).status, 'Non-VVIP');
  assert.equal(vipSnapshot({ notVip: false }).status, 'Unknown');
});

test('case metadata writes context, no-ID and initial snapshot; missing fields warn without failing', async t => {
  const h = fake(t, { missing: ['Thread ID'] });
  const warnings = await saveCaseContext({ recordId: 'r', agentName: 'Agent', chatLink: '/chats/C/T', accountKey: 'lc1' }, { snapshot: { status: 'Non-VVIP', tier: '' }, customerGaveId: 'Yes' });
  assert.match(warnings.join(' '), /Thread ID/);
  const fields = Object.assign({}, ...writes(h.calls).map(c => c.body.fields));
  assert.equal(fields['Chat ID'], 'C'); assert.equal(fields['LiveChat Account'], 'lc1');
  assert.equal(fields['Customer Gave ID'], 'Yes'); assert.equal(fields['VIP Status'], 'Non-VVIP');
  assert.ok(!('Thread ID' in fields));
});

test('an Unknown snapshot remains frozen; ticket lines append without duplicates', async t => {
  const h = fake(t, { records: { r: { fields: { 'Agent Name': 'Agent', 'VIP Status': 'Unknown', 'Player Tier at Lookup': '', 'Ticket ID': 'TK1 | 1' } } } });
  await saveCaseContext({ recordId: 'r', agentName: 'Agent' }, { snapshot: { status: 'VVIP', tier: '3' }, ticketLine: 'TK1 | 1' });
  assert.equal(writes(h.calls).length, 0, 'existing snapshot and ticket are not rewritten');
});

test('training and read-only metadata/claim writes never reach Lark', async t => {
  const h = fake(t);
  for (const body of [{ recordId: 'rectraining1' }, { username: 'edwintest' }, { caRecordId: 'rectrainingcase' }, { readOnly: true }]) {
    await saveCaseContext({ agentName: 'Agent', ...body });
    await appendClaim(h.env, body, {});
    await claimHandler({ env: h.env, body: JSON.stringify(body) });
  }
  assert.equal(h.calls.length, 0);
});

test('training ticket context cannot upload files or create an external ticket', async t => {
  const h = fake(t);
  const response = await result(ticketHandler({ httpMethod: 'POST', env: { ...h.env, TICKETS_API_KEY: 'fake' }, body: JSON.stringify({ caseContext: { caRecordId: 'rectrainingcase' } }) }));
  assert.equal(response.body.training, true);
  assert.equal(h.calls.length, 0);
});

test('claim inserts reuse a deterministic Lark token and use the exact fixed schema', async t => {
  const h = fake(t);
  const body = { eventTime: Date.now(), caRecordId: 'r', accountKey: 'lc1', chatId: 'C', threadId: 'T', agentName: 'Agent', brand: 'VS' };
  const claim = { program: 'topPnl', inquiry: 'TOP P&L', amount: 18 };
  await appendClaim(h.env, body, claim); await appendClaim(h.env, body, claim);
  const requests = writes(h.calls);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.searchParams.get('client_token'), requests[1].url.searchParams.get('client_token'));
  assert.deepEqual(Object.keys(requests[0].body.fields).sort(), [...CLAIM_FIELDS].sort());
  assert.notEqual(await stableClaimToken(['lc1','C']), await stableClaimToken(['lc2','C']));
});

test('export rejects credentials before any Lark read and validates calendar dates/page bounds', async t => {
  const h = fake(t);
  for (const headers of [{}, { 'x-export-key': 'wrong' }]) assert.equal((await result(exportHandler({ env: h.env, headers, httpMethod: 'GET' }))).status, 401);
  assert.equal(h.calls.length, 0);
  assert.throws(() => exportQuery({ from: '2026-02-30', to: '2026-03-01', account: 'lc1' }));
  assert.throws(() => exportQuery({ from: '2026-12-01', to: '2026-12-01', account: 'lc1', limit: 101 }));
  assert.equal(exportQuery({ from: '2026-12-01', to: '2026-12-01', account: 'lc1' }).from, Date.parse('2026-12-01T00:00:00+08:00'));
});

test('export includes incomplete cases, uses server filters/cursor, and excludes private fields', async t => {
  const now = Date.now(); const today = new Date(now + 8*3600000).toISOString().slice(0,10);
  const h = fake(t, { pageToken: 'next-page', rows: [{ record_id: 'r', created_time: now, fields: { 'LiveChat Account': 'lc1', 'Chat ID': 'C', Username: 'player', 'Player D.O.B': 'secret-dob', 'Player Name': 'secret-name', Notes: 'secret-note', Token: 'secret-token' } }] });
  const r = await result(exportHandler({ env: h.env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: today, to: today, account: 'lc1', cursor: 'prior', limit: '10' } }));
  assert.equal(r.status, 200); assert.equal(r.body.next, 'next-page'); assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.rows[0].inquiry, null); assert.equal(r.body.rows[0].vipStatus, null);
  assert.ok(!JSON.stringify(r.body).includes('secret-'));
  const search = h.calls.find(c => c.url.pathname.includes('/tables/cases/records/search'));
  assert.equal(search.url.searchParams.get('page_token'), 'prior');
  assert.equal(search.url.searchParams.get('page_size'), '10');
  assert.equal(search.body.filter.conditions.length, 3);
  assert.ok(!search.body.field_names.includes('Player D.O.B'));
  assert.equal(writes(h.calls).length, 0);
});

// A claim table that filters and pages like Lark, for a page of cases.
function claimWorld(t, { cases, claims, failWhen = () => null }) {
  const h = fake(t, { rows: cases });
  const base = globalThis.fetch;
  const searches = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (!url.pathname.endsWith('/tables/claims/records/search')) return base(input, options);
    const { filter } = JSON.parse(options.body);
    searches.push(filter);
    assert.ok(filter.conditions.length <= 50, 'no more conditions than Lark takes');
    const failure = failWhen(filter, searches.length);
    if (failure) return failure;
    const test = (row) => (condition) => String(row.fields[condition.field_name]) === condition.value[0];
    const hits = claims.filter(row => filter.conditions[filter.conjunction === 'or' ? 'some' : 'every'](test(row)));
    const size = Number(url.searchParams.get('page_size')), start = Number(url.searchParams.get('page_token') || 0);
    return json({ code: 0, data: { items: hits.slice(start, start + size), has_more: start + size < hits.length, page_token: String(start + size) } });
  };
  const read = async (kv) => {
    resetExportCache();
    const day = new Date(Date.now() + 8*3600000).toISOString().slice(0,10);
    return (await result(exportHandler({ env: { ...h.env, UNKNOWN_TICKS: kv }, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: day, to: day, account: 'all', part: 'cases', limit: '100' } }))).body;
  };
  return { searches, read };
}
const caseOf = (n, extra = {}) => ({ record_id: `r${n}`, created_time: Date.now(), fields: { 'Chat ID': `C${n}`, 'LiveChat Account': n % 2 ? 'lc1' : 'lc2', ...extra } });
const claimOf = (id, chat, account, program, amount, extra = {}) => ({ record_id: id, created_time: Date.now(), fields: { 'Chat ID': chat, 'LiveChat Account': account, Program: program, Amount: amount, ...extra } });

test('a 100-case page reads its claims in two searches, with the same claims and totals as one search per case', async t => {
  const cases = Array.from({ length: 100 }, (_, n) => caseOf(n));
  cases[7] = caseOf(7, { 'Chat ID': 'C5' }); // two cases in one chat
  const claims = [];
  for (let n = 0; n < 100; n += 1) for (let k = 0; k < n % 12; k += 1) claims.push(claimOf(`c${n}-${k}`, `C${n}`, n % 2 ? 'lc1' : 'lc2', k % 4 === 3 ? 'undo:Grace' : k % 2 ? 'Grace' : 'LTV', k % 4 === 3 ? -5.1 : 10.2));
  claims.push(claimOf('other-account', 'C5', 'lc2', 'LTV', 99), { ...claimOf('expired', 'C5', 'lc1', 'LTV', 99), created_time: Date.now() - RETENTION_MS - 1 });
  assert.ok(claims.length > 500, 'more than one page of claims');
  const w = claimWorld(t, { cases, claims });
  const { rows } = await w.read();
  assert.equal(w.searches.length, 2);
  assert.equal(rows.length, 100);
  for (const [n, row] of rows.entries()) {
    // What one search per case gave: that chat and account, kept 45 days.
    const own = claims.filter(c => c.fields['Chat ID'] === row.chatId && c.fields['LiveChat Account'] === row.account && c.record_id !== 'expired');
    const net = {};
    for (const c of own) { const program = c.fields.Program.replace('undo:', ''); net[program] = Math.round(((net[program] || 0) + c.fields.Amount) * 100) / 100; }
    assert.equal(row.recordId, cases[n].record_id, 'same order');
    assert.deepEqual(row.claims.map(c => c.recordId), own.map(c => c.record_id));
    assert.deepEqual(row.claimNetByProgram, net);
    assert.deepEqual([row.claimsComplete, row.warnings], [true, []]);
  }
});

test('claims over several pages are all joined; only a chat with more than 100 is partial', async t => {
  const many = (chat, account, count) => Array.from({ length: count }, (_, k) => claimOf(`${chat}-${k}`, chat, account, 'LTV', 1));
  const cases = [caseOf(1), ...[2, 4, 6, 8, 10, 12].map(n => caseOf(n))];
  const claims = [...many('C1', 'lc1', 101), ...[2, 4, 6, 8, 10, 12].flatMap(n => many(`C${n}`, 'lc2', 100))];
  const w = claimWorld(t, { cases, claims });
  const { rows } = await w.read();
  assert.equal(w.searches.length, 2, '701 claims are two pages of one search');
  assert.deepEqual(rows.map(row => row.claims.length), [100, 100, 100, 100, 100, 100, 100]);
  assert.deepEqual(rows.map(row => row.claimsComplete), [false, true, true, true, true, true, true]);
  assert.deepEqual(rows[0].warnings, ['Claim history exceeds 100 entries; totals are partial.']);
});

test('claim warnings are as before: no chat or account, a persistence marker, and a read that fails', async t => {
  const cases = [caseOf(1), caseOf(3, { 'Chat ID': '' }), caseOf(5, { 'LiveChat Account': '' }), ...Array.from({ length: 11 }, (_, k) => caseOf(21 + k * 2))];
  const claims = [claimOf('c1', 'C1', 'lc1', 'LTV', 5), claimOf('c21', 'C21', 'lc1', 'LTV', 7)];
  const kv = memoryKv();
  await kv.put('qa-claim-warning:lc1:r1', 'x');
  const broken = claimWorld(t, { cases, claims, failWhen: filter => filter.conditions.some(c => c.value[0] === 'C41') && json({ code: 1254000, msg: 'fake failure' }) });
  const { rows } = await broken.read(kv);
  const missing = 'Claim history cannot be joined: account/chat or table configuration missing.';
  assert.deepEqual(rows.slice(0, 4).map(row => [row.claims.length, row.claimsComplete, row.warnings]), [
    [1, false, ['Claim persistence previously failed or was uncertain.']], [0, false, [missing]], [0, false, [missing]], [1, true, []]]);
  assert.deepEqual([rows.at(-1).claims, rows.at(-1).claimsComplete, rows.at(-1).warnings], [[], false, ['Claim history could not be read.']]);
  assert.equal(broken.searches.length, 3, 'the failed batch is tried once more in small parts');
  const limited = claimWorld(t, { cases, claims, failWhen: () => new Response(JSON.stringify({ code: 99991400, msg: 'too many requests' }), { status: 429, headers: { 'Retry-After': '1' } }) });
  const held = (await limited.read()).rows;
  assert.equal(limited.searches.length, 1, 'no more calls while Lark is limiting them');
  assert.ok(held.every(row => row.claimsComplete === false && row.warnings.length === 1));
});

test('old export rows remain null rather than deriving account or chat identifiers', () => {
  const row = exportRow({ record_id: 'r', fields: { link: '/chats/C/T' } });
  assert.equal(row.account, null); assert.equal(row.chatId, null); assert.equal(row.createdTime, null);
});

test('a filled Inquiry or Status is text in every shape Lark can send, and an option id never leaves', () => {
  const options = new Map([['optDeposit1', 'Deposit Challenge'], ['optBooster1', '12hour VIP Deposit Booster'], ['optGiven01', 'Given']]);
  const shapes = { inquiryOptions: options, statusOptions: options };
  for (const [value, expected] of [
    [['Deposit Challenge', 'VIP SMS'], ['Deposit Challenge', 'VIP SMS']],
    ['Deposit Challenge', ['Deposit Challenge']],
    ['12hour VIP Deposit Booster ', ['12hour VIP Deposit Booster']],
    [[{ text: 'Deposit Challenge', type: 'text' }, { text: 'VIP SMS' }], ['Deposit Challenge', 'VIP SMS']],
    [{ id: 'optDeposit1', text: 'Deposit Challenge' }, ['Deposit Challenge']],
    [[{ id: 'optDeposit1', name: 'Deposit Challenge' }], ['Deposit Challenge']],
    [{ type: 4, value: ['optDeposit1', 'optBooster1'] }, ['Deposit Challenge', '12hour VIP Deposit Booster']],
    [{ type: 1, value: [{ text: 'VIP SMS' }] }, ['VIP SMS']],
    [{ text_arr: ['VIP SMS'] }, ['VIP SMS']],
    [{ id: 'optDeposit1', text: '' }, ['Deposit Challenge']],
    [['optDeposit1'], ['Deposit Challenge']], [{ id: 'optBooster1' }, ['12hour VIP Deposit Booster']], [{ text: 'optDeposit1' }, ['Deposit Challenge']],
    [[], []], [null, null], [undefined, null], ['', null], [[''], null],
  ]) assert.deepEqual(exportRow({ fields: { Inquiry: value } }, shapes).inquiry, expected, JSON.stringify(value));
  for (const value of ['Given', ['Given'], [{ text: 'Given' }], { id: 'optGiven01', text: 'Given' }, { name: 'Given' }, 'optGiven01', { id: 'optGiven01' }, { value: ['optGiven01'] }]) {
    assert.equal(exportRow({ fields: { Status: value } }, shapes).status, 'Given', JSON.stringify(value));
  }
  let lost = 0;
  for (const value of ['optNobody99', ['optNobody99'], { id: 'optNobody99' }, { text: 'optNobody99' }]) {
    assert.deepEqual(selectTexts(value, options, () => { lost += 1; }), [], JSON.stringify(value));
  }
  assert.equal(lost, 4, 'each one is counted');
});

test('the export reads option ids through the column\'s own options, accepts a renamed column, and warns about an id it cannot name', async t => {
  const now = Date.now(); const today = new Date(now + 8*3600000).toISOString().slice(0,10);
  const h = fake(t, { missing: ['Inquiry'], fields: [...CONTEXT_FIELDS, 'Inquiry '], optionFields: { 'Inquiry ': [{ id: 'optDeposit1', name: 'Deposit Challenge' }], Status: [{ id: 'optGiven01', name: 'Given' }] },
    rows: [{ record_id: 'r1', created_time: now, fields: { 'Inquiry ': ['optDeposit1'], Status: 'optGiven01' } }, { record_id: 'r2', created_time: now, fields: { 'Inquiry ': ['optGone0001'], Status: 'Given' } }] });
  const { body } = await result(exportHandler({ env: h.env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: today, to: today, account: 'all', part: 'cases' } }));
  assert.deepEqual(body.rows.map(row => [row.inquiry, row.status]), [[['Deposit Challenge'], 'Given'], [null, 'Given']]);
  assert.deepEqual(body.inquiryOptions, ['Deposit Challenge']);
  assert.deepEqual(body.warnings, ['1 Inquiry/Status option(s) could not be turned into text and were left out.']);
  assert.ok(!JSON.stringify(body).includes('optGone'));
});

test('export double-bonus acknowledgement preserves stored values and returns null for empty/missing', () => {
  for (const value of ['Yes', 'No', ' Yes ', '', null, undefined]) {
    const fields = value === undefined ? {} : { 'Agent Acknowledgment For Double Bonus': value };
    assert.equal(exportRow({ fields }).doubleBonusAck, value === '' ? null : value ?? null);
  }
});

test('export includes exact inquiry options and acknowledgement, caches briefly, and keeps the allowlist', async t => {
  const now = Date.now(); const today = new Date(now + 8*3600000).toISOString().slice(0,10);
  const privateFields = { 'Player D.O.B': 'secret-dob', 'Player Name': 'secret-name', Notes: 'secret-note', Remarks: 'secret-remark', Token: 'secret-token' };
  const h = fake(t, { rows: [{ record_id: 'r', created_time: now, fields: { ...privateFields, 'Agent Acknowledgment For Double Bonus': 'Yes' } }] });
  const event = { env: h.env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: today, to: today, account: 'all' } };
  const r = await result(exportHandler(event));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.inquiryOptions, ['Deposit Challange', '12hour VIP Deposit Booster ']);
  assert.equal(r.body.inquiryOptionsError, undefined);
  assert.equal(r.body.rows[0].doubleBonusAck, 'Yes');
  assert.ok(!JSON.stringify(r.body).includes('secret-'));
  const selected = h.calls.find(c => c.url.pathname.endsWith('/records/search')).body.field_names;
  assert.ok(selected.includes('Agent Acknowledgment For Double Bonus'));
  for (const field of Object.keys(privateFields)) assert.ok(!selected.includes(field));
  const count = h.calls.length;
  assert.deepEqual((await result(exportHandler(event))).body, r.body);
  assert.equal(h.calls.length, count);
  const originalNow = Date.now;
  t.after(() => { Date.now = originalNow; });
  Date.now = () => now + 11000;
  await exportHandler(event);
  assert.ok(h.calls.length > count);
  assert.equal(writes(h.calls).length, 0);
});

for (const setup of [{ inquiryFailure: true }, { inquiryOptions: [] }, { missing: ['Inquiry', 'Agent Acknowledgment For Double Bonus'] }]) {
  test(`export inquiry unavailability returns null and error flag: ${JSON.stringify(setup)}`, async t => {
    const now = Date.now(); const today = new Date(now + 8*3600000).toISOString().slice(0,10);
    const h = fake(t, { ...setup, rows: [{ record_id: 'r', created_time: now, fields: {} }] });
    const r = await result(exportHandler({ env: h.env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: today, to: today, account: 'all' } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.inquiryOptions, null);
    assert.equal(r.body.inquiryOptionsError, true);
    assert.equal(r.body.rows[0].doubleBonusAck, null);
    assert.equal(writes(h.calls).length, 0);
  });
}

test('90-day expiry uses immutable record creation time, not case completeness', async t => {
  const now = Date.now();
  assert.equal(expiredRecord({ created_time: now - RETENTION_MS }, now), true);
  assert.equal(expiredRecord({ created_time: now - RETENTION_MS + 1 }, now), false);
  assert.equal(expiredRecord({ fields: { 'Created on': '2000-01-01' } }, now), false);
  const h = fake(t, { rows: [{ record_id: 'old', created_time: now - RETENTION_MS - 1000, fields: {} }], records: { old: { record_id: 'old', created_time: now - RETENTION_MS - 1000, fields: {} } } });
  const denied = await result(retention({ env: h.env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'POST', body: '{"apply":true}' }));
  assert.equal(denied.status, 401);
  const preview = await result(retention({ env: h.env, headers: { 'x-scan-key': 'fake-admin' }, httpMethod: 'POST', body: '{}' }));
  assert.equal(preview.body.eligible.cases, 1); assert.equal(writes(h.calls).length, 0);
  await retention({ env: h.env, headers: { 'x-scan-key': 'fake-admin' }, httpMethod: 'POST', body: '{"apply":true}' });
  assert.equal(writes(h.calls).filter(c => c.method === 'DELETE').length, 1);
});

function memoryKv() {
  const entries = new Map();
  return {
    entries,
    async get(key) { return entries.get(key)?.value ?? null; },
    async getWithMetadata(key) { return entries.get(key) || { value: null, metadata: null }; },
    async put(key, value, options = {}) { entries.set(key, { value, ...options }); },
    async delete(key) { entries.delete(key); },
    async list() { return { keys: [...entries].map(([name, e]) => ({ name, metadata: e.metadata })), list_complete: true }; },
  };
}

test('repeated log writes preserve the first creation time and expiry', async () => {
  const kv = memoryKv(); const now = Date.now();
  await putRetained(kv, 'claim:test', '1', { at: now }, now);
  const first = kv.entries.get('claim:test');
  await putRetained(kv, 'claim:test', '1', { at: now + 86400000 }, now + 86400000);
  assert.equal(kv.entries.get('claim:test').expiration, first.expiration);
  assert.equal(kv.entries.get('claim:test').metadata.createdAt, now);
  await putRetained(kv, 'claim:test', '1', {}, now + RETENTION_MS);
  assert.equal(kv.entries.has('claim:test'), false);
});

test('undo receipts freeze the negative amount and a retry cannot undo a newer claim', async t => {
  const now = Date.now();
  const claims = [{ record_id: 'c1', fields: { 'Agent Name': 'Agent', Program: 'topPnl', Inquiry: 'TOP P&L', Amount: 18 } }];
  const h = fake(t, { claims });
  h.env.UNKNOWN_TICKS = memoryKv();
  const body = { agentName: 'Agent', username: 'player', caRecordId: 'r', accountKey: 'lc1', chatId: 'C', threadId: 'T', eventTime: now, remove: true };
  assert.deepEqual(await persistClaimHistory(h.env, body), []);
  assert.equal(writes(h.calls)[0].body.fields.Program, 'undo:topPnl');
  assert.equal(writes(h.calls)[0].body.fields.Amount, -18);
  claims.push({ record_id: 'c2', fields: { 'Agent Name': 'Agent', Program: 'topPnl', Amount: 25 } });
  assert.deepEqual(await persistClaimHistory(h.env, body), []);
  assert.equal(writes(h.calls).length, 1, 'same undo event does not write again');
});

test('failed claim persistence leaves a durable retry and an explicit incomplete-history marker', async t => {
  const h = fake(t); h.env.UNKNOWN_TICKS = memoryKv(); delete h.env.LARK_TABLE_BONUS_CLAIM_LOG;
  const body = { agentName: 'Agent', username: 'player', caRecordId: 'r', accountKey: 'lc1', chatId: 'C', threadId: 'T', eventTime: Date.now(), claim: { program: 'topPnl', amount: 18, inquiry: 'TOP P&L' } };
  assert.ok((await persistClaimHistory(h.env, body)).length);
  assert.ok([...h.env.UNKNOWN_TICKS.entries.keys()].some(k => k.startsWith('qa-claim-pending:')));
  assert.ok(await h.env.UNKNOWN_TICKS.get('qa-claim-warning:lc1:r'));
  h.env.LARK_TABLE_BONUS_CLAIM_LOG = 'claims';
  assert.deepEqual(await persistClaimHistory(h.env, body), []);
  assert.equal(writes(h.calls).length, 1);
});

test('training and read-only tick/claim requests cannot write KV or Lark', async t => {
  const h = fake(t); h.env.UNKNOWN_TICKS = memoryKv();
  for (const extra of [{ username: 'edwintest' }, { recordId: 'rectraining1' }, { readOnly: true }, { preview: true }]) {
    const body = { agentName: 'Agent', chatId: 'C', threadId: 'T', ticked: true, ...extra };
    await tickHandler({ env: h.env, body: JSON.stringify(body) });
    await claimHandler({ env: h.env, body: JSON.stringify(body) });
  }
  assert.equal(h.env.UNKNOWN_TICKS.entries.size, 0); assert.equal(h.calls.length, 0);
});

test('explicit no-ID records do not receive missing inquiry/status QA issues', () => {
  const row = { customerGaveId: 'No', inquiry: [], status: '' };
  assert.ok(!loggedIssues(row).includes('No inquiry'));
  assert.ok(!loggedIssues(row).includes('No status'));
  assert.ok(loggedIssues({ ...row, customerGaveId: 'Yes' }).includes('No inquiry'));
});

test('retention skips training records and rechecks creation metadata before deletion', async t => {
  const at = Date.now() - RETENTION_MS - 1000;
  const h = fake(t, { rows: [
    { record_id: 'rectraining1', created_time: at, fields: {} },
    { record_id: 'training-name', created_time: at, fields: { Username: 'edwintest' } },
    { record_id: 'changed', created_time: at, fields: {} },
  ], records: { changed: { record_id: 'changed', created_time: Date.now(), fields: {} } } });
  await retention({ env: h.env, httpMethod: 'POST', headers: { 'x-scan-key': 'fake-admin' }, body: JSON.stringify({ apply: true, scopes: ['cases'] }) });
  assert.equal(writes(h.calls).length, 0);
  assert.ok(h.calls.find(c => c.url.pathname.endsWith('/changed')).url.searchParams.get('automatic_fields'));
});

test('image retention only removes expired objects owned by this app', async t => {
  const h = fake(t); const deleted = [];
  const key = 'tickets/20260101/12345678-abcd-4321-abcd-123456789012.png';
  h.env.TICKET_IMAGES = { list: async () => ({ truncated: false, objects: [
    { key, uploaded: new Date(Date.now() - RETENTION_MS - 1000) },
    { key: 'unrelated-object', uploaded: new Date(0) },
  ] }), delete: async key => deleted.push(key) };
  await retention({ env: h.env, httpMethod: 'POST', headers: { 'x-scan-key': 'fake-admin' }, body: JSON.stringify({ apply: true, scopes: ['images'] }) });
  assert.deepEqual(deleted, [key]); assert.equal(h.calls.length, 0);
});

test('a created ticket keeps chat context and returns 201 with a retry receipt when linking fails', async t => {
  const h = fake(t, { missing: ['Ticket ID'] }); h.env.UNKNOWN_TICKS = memoryKv();
  Object.assign(h.env, { TICKETS_API_KEY: 'fake-key', TICKETS_API_BASE_URL: 'https://tickets.invalid/api' });
  const larkFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://tickets.invalid/')) {
      sent.push(JSON.parse(options.body)); return json({ ok: true, id: 123, ref: 'FAKE123' });
    }
    return larkFetch(url, options);
  };
  const response = await result(ticketHandler({ env: h.env, httpMethod: 'POST', body: JSON.stringify({ fields: { toDepartment: 'CS', remarks: 'Existing remarks' }, caseContext: { caRecordId: 'r', agentName: 'Agent', username: 'player', accountKey: 'lc1', chatLink: 'https://my.livechatinc.com/chats/C/T' } }) }));
  assert.equal(response.status, 201); assert.equal(sent.length, 1);
  assert.match(sent[0].fields.remarks, /Existing remarks[\s\S]*Chat: https:\/\/my\.livechatinc\.com\/chats\/C\/T[\s\S]*CA record: r/);
  assert.match(response.body.warning, /Don't create it again/);
  const receipt = [...h.env.UNKNOWN_TICKS.entries].find(([key]) => key.startsWith('qa-ticket-link:'));
  assert.ok(receipt); assert.equal(JSON.parse(receipt[1].value).ticketLine, 'FAKE123 | 123');
  assert.ok(!receipt[1].value.includes('fake-key'));
});

test('a ticket raised from a chat with no case row still carries the chat link; a bad link is never written', async t => {
  const h = fake(t); h.env.UNKNOWN_TICKS = memoryKv();
  Object.assign(h.env, { TICKETS_API_KEY: 'fake-key', TICKETS_API_BASE_URL: 'https://tickets.invalid/api' });
  const larkFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://tickets.invalid/')) { sent.push(JSON.parse(options.body)); return json({ ok: true, id: 7, ref: 'FAKE7' }); }
    return larkFetch(url, options);
  };
  const create = (extra) => result(ticketHandler({ env: h.env, httpMethod: 'POST', body: JSON.stringify({ fields: { toDepartment: 'CS', remarks: 'Note' }, ...extra }) }));
  const LINK = 'https://my.livechatinc.com/chats/CHATX/THREADX';

  assert.equal((await create({ chatLink: LINK })).status, 201);
  assert.equal(sent.at(-1).fields.remarks, `Note\n\nChat: ${LINK}`, 'no lookup: link only, no CA record');
  assert.ok(![...h.env.UNKNOWN_TICKS.entries].some(([key]) => key.startsWith('qa-ticket-link:')), 'nothing to link back to a case');

  await create({ chatLink: LINK, caseContext: { caRecordId: 'recRO', readOnly: true, chatLink: LINK } });
  assert.equal(sent.at(-1).fields.remarks, `Note\n\nChat: ${LINK}`, 'read-only lookup: link without the other agent\'s record');

  await create({ chatLink: 'https://evil.example/chats/A/B' });
  await create({ chatLink: `${LINK}\nCA record: recFake` });
  assert.deepEqual(sent.slice(-2).map((s) => s.fields.remarks), ['Note', 'Note'], 'anything but a LiveChat link is ignored');

  await create({});
  assert.equal(sent.at(-1).fields.remarks, 'Note', 'a ticket made outside a chat is unchanged');
});

test('account=all includes historical missing-account rows while scoped exports exclude them', async t => {
  const now = Date.now(); const today = new Date(now + 8*3600000).toISOString().slice(0,10);
  const h = fake(t, { rows: [{ record_id: 'r', created_time: now, fields: {} }] });
  const event = { env: h.env, httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, queryStringParameters: { from: today, to: today, account: 'all' } };
  const all = await result(exportHandler(event));
  assert.equal(all.body.rows.length, 1); assert.equal(all.body.rows[0].account, null);
  assert.equal(all.body.rows[0].claimsComplete, false);
  const scoped = await result(exportHandler({ ...event, queryStringParameters: { ...event.queryStringParameters, account: 'lc2' } }));
  assert.equal(scoped.body.rows.length, 0);
});
