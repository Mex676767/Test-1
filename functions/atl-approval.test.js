import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv } from './_lib/lark.js';
import { handler as claimHandler } from './claim-log.js';
import { handler as exportHandler, exportClaim, resetExportCache } from './qa-export.js';
import { CLAIM_FIELDS, ATL_NOT_SAVED } from './_lib/claim-history.js';
import { ATL_APPROVAL_LIMIT, CLAIM_ATL_FIELD, atlName, overAtlLimit } from './_lib/atl.js';
import { BIRTHDAY_ATL_LIMIT } from './_lib/birthday.js';

// Fakes only: a Lark with a Bonus Claim Log whose columns the test chooses, and a KV in memory.
const json = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
const TEXT = 1, NUMBER = 2;
let serial = 0;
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
function fake(t, { extraColumns = [], cases = [], claims = [], fieldsFail = false } = {}) {
  const env = { LARK_APP_ID: `fake-atl${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `fake-atl-base${serial}`, LARK_TABLE_CUSTOMER_APPROACHING: 'cases', LARK_TABLE_BONUS_CLAIM_LOG: 'claims', QA_EXPORT_KEY: 'fake-export', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', UNKNOWN_TICKS: memoryKv() };
  initEnv(env); resetExportCache();
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || 'GET', body });
    if (url.pathname.includes('tenant_access_token')) return json({ code: 0, tenant_access_token: 'fake', expire: 1000 });
    const claimTable = url.pathname.includes('/tables/claims/');
    if (url.pathname.endsWith('/fields')) {
      if (claimTable && fieldsFail) return new Response('{}', { status: 400 });
      const columns = claimTable
        ? [...CLAIM_FIELDS.map(name => ({ field_name: name, type: TEXT })), ...extraColumns]
        : ['Username', 'Brand', 'Agent Name', 'Inquiry', 'Status', 'Released amount', 'Chat ID', 'Thread ID', 'LiveChat Account', 'Created Time'].map(name => ({ field_name: name, type: name === 'Created Time' ? 1001 : TEXT }));
      return json({ code: 0, data: { items: columns } });
    }
    if (url.pathname.endsWith('/records/search')) {
      // Like Lark: a search that names a column the table does not have fails.
      const known = new Set([...CLAIM_FIELDS, ...extraColumns.map(c => c.field_name)]);
      if (claimTable && (body.field_names || []).some(name => !known.has(name))) return json({ code: 1254045, msg: 'FieldNameNotFound' });
      return json({ code: 0, data: { items: claimTable ? claims : cases, has_more: false } });
    }
    if (options.method === 'POST' && url.pathname.endsWith('/records')) return json({ code: 0, data: { record: { record_id: 'new-claim', fields: body.fields } } });
    throw Error(`Unexpected fake request ${url.pathname}`);
  };
  t.after(() => { globalThis.fetch = original; resetExportCache(); });
  return { env, calls, created: () => calls.filter(c => c.method === 'POST' && c.url.pathname.endsWith('/tables/claims/records')) };
}
const ATL_COLUMN = { field_name: CLAIM_ATL_FIELD, type: TEXT };
const claimBody = (amount, atlApprovedBy, extra = {}) => ({ agentName: 'Agent', username: 'zzplayer', brand: 'VS', caRecordId: 'r', accountKey: 'lc1', chatId: 'C', threadId: 'T', eventTime: Date.now(), claim: { program: 'topPnl', inquiry: 'TOP P&L', amount: String(amount), ...(atlApprovedBy === undefined ? {} : { atlApprovedBy }) }, ...extra });
const post = async (env, body) => { const r = await claimHandler({ env, body: JSON.stringify(body) }); return { status: r.statusCode, body: JSON.parse(r.body) }; };

test('one limit: Birthday Bonus uses the shared RM300 constant, and only an amount above it is "over"', () => {
  assert.equal(ATL_APPROVAL_LIMIT, 300);
  assert.equal(BIRTHDAY_ATL_LIMIT, ATL_APPROVAL_LIMIT);
  assert.deepEqual([300, 300.01, 301, '300', '301', -500, null, '', 'abc'].map(overAtlLimit), [false, true, true, false, true, false, false, false, false]);
});

test('a RM300 claim is saved exactly as before: the fixed columns, no ATL column, no warning', async t => {
  const h = fake(t, { extraColumns: [ATL_COLUMN] });
  const r = await post(h.env, claimBody(300));
  assert.deepEqual(r, { status: 200, body: { ok: true, warnings: [] } });
  assert.equal(h.created().length, 1);
  assert.deepEqual(Object.keys(h.created()[0].body.fields).sort(), [...CLAIM_FIELDS].sort());
});

test('a RM301 claim with an ATL name is saved with "ATL Approved By"', async t => {
  const h = fake(t, { extraColumns: [ATL_COLUMN] });
  const r = await post(h.env, claimBody(301, '  Siti   Aminah '));
  assert.deepEqual(r, { status: 200, body: { ok: true, warnings: [] } });
  const fields = h.created()[0].body.fields;
  assert.equal(fields[CLAIM_ATL_FIELD], 'Siti Aminah');
  assert.equal(fields.Amount, 301);
  assert.deepEqual(Object.keys(fields).sort(), [...CLAIM_FIELDS, CLAIM_ATL_FIELD].sort());
});

test('the ATL name is cut to 80 characters', () => {
  assert.equal(atlName('x'.repeat(200)).length, 80);
  assert.equal(atlName(null), '');
});

test('no "ATL Approved By" column: the claim is still saved, the name is skipped and a warning comes back', async t => {
  const h = fake(t);
  const r = await post(h.env, claimBody(301, 'Siti'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, warnings: [ATL_NOT_SAVED], atlNotSaved: true });
  assert.equal(h.created().length, 1, 'the claim row is created');
  assert.deepEqual(Object.keys(h.created()[0].body.fields).sort(), [...CLAIM_FIELDS].sort());
  assert.ok(![...h.env.UNKNOWN_TICKS.entries.keys()].some(k => k.startsWith('qa-claim-warning:')), 'the claim history itself is complete');
  assert.ok(!r.body.warnings.join(' ').includes('Siti'), 'no name in a warning');
});

test('a renamed column or one that is not text is treated the same: saved without the name, with the warning', async t => {
  for (const column of [{ field_name: 'ATL approved by ', type: TEXT }, { field_name: CLAIM_ATL_FIELD, type: NUMBER }]) {
    const h = fake(t, { extraColumns: [column] });
    const r = await post(h.env, claimBody(450, 'Siti'));
    assert.deepEqual(r.body, { ok: true, warnings: [ATL_NOT_SAVED], atlNotSaved: true });
    assert.deepEqual(Object.keys(h.created()[0].body.fields).sort(), [...CLAIM_FIELDS].sort());
  }
});

test('the optional ATL column is not in the required CLAIM_FIELDS check, which throws when a column is missing', () => {
  assert.ok(!CLAIM_FIELDS.includes(CLAIM_ATL_FIELD));
});

test('training, preview and read-only claims write nothing, with or without an ATL name', async t => {
  const h = fake(t, { extraColumns: [ATL_COLUMN] });
  for (const extra of [{ username: 'edwintest' }, { caRecordId: 'rectrainingcase' }, { readOnly: true }, { preview: true }]) {
    const r = await post(h.env, claimBody(999, 'Siti', extra));
    assert.equal(r.body.ok, true);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.env.UNKNOWN_TICKS.entries.size, 0);
});

test('exportClaim: atlApprovedBy and bonusOver300 for new rows, old rows, RM300 and undo rows', () => {
  const row = (fields) => exportClaim({ record_id: 'x', fields });
  assert.deepEqual([row({ Amount: 301, [CLAIM_ATL_FIELD]: 'Siti' }).atlApprovedBy, row({ Amount: 301, [CLAIM_ATL_FIELD]: 'Siti' }).bonusOver300], ['Siti', true]);
  assert.deepEqual([row({ Amount: 500 }).atlApprovedBy, row({ Amount: 500 }).bonusOver300], [null, true], 'an old row over RM300: no name recorded');
  assert.deepEqual([row({ Amount: 300 }).atlApprovedBy, row({ Amount: 300 }).bonusOver300], [null, false]);
  assert.deepEqual([row({ Amount: 300.01 }).bonusOver300, row({ Amount: -500 }).bonusOver300, row({}).bonusOver300, row({ Amount: 18, [CLAIM_ATL_FIELD]: '' }).atlApprovedBy], [true, false, false, null]);
  assert.equal(row({ Amount: 301, [CLAIM_ATL_FIELD]: [{ text: 'Siti', type: 'text' }] }).atlApprovedBy, 'Siti', 'Lark rich-text shape');
});

const exportDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const readExport = async (env) => {
  const r = await exportHandler({ env, headers: { 'x-export-key': 'fake-export' }, httpMethod: 'GET', queryStringParameters: { from: exportDay(), to: exportDay(), account: 'all', part: 'cases' } });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const aCase = { record_id: 'r', created_time: Date.now(), fields: { 'Chat ID': 'C', 'LiveChat Account': 'lc1' } };
const aClaim = (id, amount, extra = {}) => ({ record_id: id, created_time: Date.now(), fields: { 'Chat ID': 'C', 'LiveChat Account': 'lc1', Program: 'topPnl', Amount: amount, ...extra } });

test('qa-export returns atlApprovedBy and bonusOver300 on every claim when the column exists', async t => {
  const h = fake(t, { extraColumns: [ATL_COLUMN], cases: [aCase], claims: [aClaim('new', 301, { [CLAIM_ATL_FIELD]: 'Siti' }), aClaim('old', 500), aClaim('small', 300)] });
  const r = await readExport(h.env);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.rows[0].claims.map(c => [c.recordId, c.atlApprovedBy, c.bonusOver300]), [['new', 'Siti', true], ['old', null, true], ['small', null, false]]);
  assert.deepEqual([r.body.rows[0].claimsComplete, r.body.rows[0].warnings], [true, []]);
  const search = h.calls.find(c => c.url.pathname.endsWith('/tables/claims/records/search'));
  assert.ok(search.body.field_names.includes(CLAIM_ATL_FIELD));
});

test('qa-export without the column (or when the column list cannot be read) still exports the claims, with null', async t => {
  for (const options of [{}, { fieldsFail: true }]) {
    const h = fake(t, { ...options, cases: [aCase], claims: [aClaim('old', 500)] });
    const r = await readExport(h.env);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.rows[0].claims.map(c => [c.recordId, c.amount, c.atlApprovedBy, c.bonusOver300]), [['old', 500, null, true]]);
    assert.equal(r.body.rows[0].claimsComplete, true);
    const search = h.calls.find(c => c.url.pathname.endsWith('/tables/claims/records/search'));
    assert.deepEqual(search.body.field_names, CLAIM_FIELDS);
  }
});
