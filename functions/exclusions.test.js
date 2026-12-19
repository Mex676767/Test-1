import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv } from './_lib/lark.js';
import { initEnv as initLiveChat } from './_lib/livechat.js';
import { CONTEXT_FIELDS, RETENTION_MS } from './_lib/case-context.js';
import { putExclusion, clearExclusion, chatExclusion, mytDay, exclusionKey } from './_lib/exclusions.js';
import { handler as tickHandler } from './unknown-tick.js';
import { handler as lookupHandler } from './lark-search.js';
import { handler as exportHandler, resetExportCache } from './qa-export.js';
import { handler as retention } from './qa-retention.js';
import { handler as crosscheck } from './crosscheck.js';
import { handler as unrecorded } from './livechat-unrecorded.js';
import { handler as staleRecords } from './lark-stale-records.js';

// Fakes only: Lark is a fake fetch, KV is in memory. Nothing here reaches LiveChat, Lark, tickets or real KV.
function fakeKv({ failList = false, cutShort = false, metadataless = [] } = {}) {
  const data = new Map();
  return {
    data,
    async put(key, value, options = {}) { data.set(key, { value, metadata: options.metadata, expiration: options.expiration }); },
    async getWithMetadata(key) { return data.get(key) || { value: null, metadata: null }; },
    async get(key) { return data.get(key)?.value ?? null; },
    async delete(key) { data.delete(key); },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      if (failList) throw Error('KV list failed');
      if (cutShort) return { keys: [], list_complete: false };
      const names = [...data.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + limit);
      return { keys: page.map((name) => ({ name, metadata: metadataless.includes(name) ? undefined : data.get(name).metadata })), list_complete: start + limit >= names.length, cursor: String(start + limit) };
    },
  };
}

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
let serial = 0;
function fakeLark(t, { records = {}, pnl = 'none', caRows = [], failDelete = false } = {}) {
  const env = {
    LARK_APP_ID: `excl${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `excl-base${serial}`,
    LARK_TABLE_CUSTOMER_APPROACHING: 'cases', LARK_TABLE_PNL: 'pnl', LARK_TABLE_UNRECORDED: 'unrec',
    QA_EXPORT_KEY: 'fake-export', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', SCAN_KEY: 'fake-admin',
  };
  initEnv(env); resetExportCache();
  const calls = [];
  const store = { ...records };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || 'GET', body });
    if (url.pathname.includes('tenant_access_token')) return json({ code: 0, tenant_access_token: 'fake', expire: 3600 });
    if (url.pathname.endsWith('/fields')) return json({ code: 0, data: { items: [...CONTEXT_FIELDS, 'Username', 'Brand', 'Agent Name', 'Inquiry', 'Status', 'Released amount', 'Created Time'].map((name) => ({ field_name: name, type: name === 'Created Time' ? 1001 : 1 })) } });
    if (url.pathname.endsWith('/records/search')) {
      if (url.pathname.includes('/tables/pnl/')) {
        if (pnl === 'fail') return json({ code: 1254043, msg: 'FieldNameNotFound' });
        return json({ code: 0, data: { items: pnl === 'vvip' ? [{ record_id: 'pnl1', fields: { Tier: 'Tier 3' } }] : [], has_more: false } });
      }
      if (url.pathname.includes('/tables/cases/')) return json({ code: 0, data: { items: caRows, has_more: false } });
      return json({ code: 0, data: { items: [], has_more: false } });
    }
    if (options.method === 'POST' && url.pathname.endsWith('/records')) {
      const id = `recNew${calls.length}`;
      store[id] = { record_id: id, fields: body.fields };
      return json({ code: 0, data: { record: store[id] } });
    }
    const id = url.pathname.split('/').at(-1);
    if (options.method === 'PUT') { store[id] = { record_id: id, fields: { ...(store[id]?.fields || {}), ...body.fields } }; return json({ code: 0, data: { record: store[id] } }); }
    if (options.method === 'DELETE' && failDelete) return json({ code: 1254050, msg: 'fake delete failure' });
    if (options.method === 'DELETE') { delete store[id]; return json({ code: 0, data: { deleted: true } }); }
    if (url.pathname.includes('/records/')) return store[id] ? json({ code: 0, data: { record: store[id] } }) : json({ code: 1254043, msg: 'RecordIdNotFound' });
    throw Error(`Unexpected fake request ${url.pathname}`);
  };
  t.after(() => { globalThis.fetch = original; resetExportCache(); });
  return { env, calls, store };
}
const writes = (calls) => calls.filter((c) => ['PUT', 'DELETE'].includes(c.method) || (c.method === 'POST' && c.url.pathname.endsWith('/records')));
const result = async (promise) => { const r = await promise; return { status: r.statusCode, body: JSON.parse(r.body) }; };
const LINK = 'https://my.livechatinc.com/chats/CHAT1/THREAD1';
const lookup = (env, kv, extra = {}) => result(lookupHandler({ env: { ...env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ username: 'player1', brand: 'PP', picName: '96 Alice', link: LINK, forceVip: false, ...extra }) }));
const tick = (env, kv, extra = {}) => result(tickHandler({ env: { ...env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ agentName: '96 Alice', ticked: true, threadId: 'THREAD1', chatId: 'CHAT1', caseChatId: 'CHAT1', accountKey: 'lc1', brand: 'PP', username: '', ...extra }) }));
const exclusionKeys = (kv) => [...kv.data.keys()].filter((key) => key.startsWith('excl:'));
const exportExclusions = (env, kv, query = {}) => result(exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env: { ...env, UNKNOWN_TICKS: kv }, queryStringParameters: { from: mytDayDash(Date.now() - 86400000), to: mytDayDash(Date.now() + 86400000), account: 'all', part: 'exclusions', ...query } }));
const mytDayDash = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

test('a confirmed Non-VVIP lookup writes no VIP Status / Customer Gave ID; the auto-tick removes the fresh row and writes one exclusion that the export lists', async (t) => {
  const h = fakeLark(t, { pnl: 'none' });
  const kv = fakeKv();
  const looked = await lookup(h.env, kv);
  assert.equal(looked.body.notVip, true);
  const recordId = looked.body.caRecordId;
  assert.ok(recordId, 'the lookup created its row as before');
  const metadataWrites = writes(h.calls).filter((c) => c.method === 'PUT').flatMap((c) => Object.keys(c.body.fields));
  assert.deepEqual(metadataWrites.filter((name) => ['VIP Status', 'Customer Gave ID', 'Player Tier at Lookup'].includes(name)), [], 'no Non-VVIP or Customer Gave ID = Yes write');

  const ticked = await tick(h.env, kv, { recordId, source: 'auto', reason: 'Non-VVIP' });
  assert.equal(ticked.body.excluded, true);
  assert.equal(ticked.body.deleted, recordId);
  assert.equal(h.store[recordId], undefined, 'no CA row is left');
  assert.ok(kv.data.has('t:THREAD1:96 alice'), 'the QA tick is still written');
  const keys = exclusionKeys(kv);
  assert.deepEqual(keys, [exclusionKey(mytDay(Date.now()), 'lc1', 'THREAD1')]);
  const meta = kv.data.get(keys[0]).metadata;
  assert.deepEqual(Object.keys(meta).sort(), ['account', 'agent', 'brand', 'chatId', 'reason', 'threadId', 'time']);
  assert.equal(meta.reason, 'Non-VVIP');
  assert.ok(!JSON.stringify([...kv.data.values()]).includes('player1'), 'no username is stored anywhere in KV');
  assert.ok(kv.data.get(keys[0]).expiration * 1000 - Date.now() > RETENTION_MS - 120000, '90-day expiry');

  const exported = await exportExclusions(h.env, kv);
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.exclusions.map((e) => [e.chatId, e.threadId, e.account, e.reason, e.agent, e.brand]), [['CHAT1', 'THREAD1', 'lc1', 'Non-VVIP', '96 Alice', 'PP']]);
  assert.equal(exported.body.exclusionsIncomplete, false);
  assert.equal(exported.body.exclusionsNext, null);
});

test('an Unknown tick (no ID) removes the row without writing Customer Gave ID = No and records reason "No ID"; a repeat keeps one key', async (t) => {
  const h = fakeLark(t, { records: { recA: { record_id: 'recA', fields: { 'Agent Name': '96 Alice', Username: 'player1', Inquiry: ['Unknown'], Status: 'Done' } } } });
  const kv = fakeKv();
  const first = await tick(h.env, kv, { recordId: 'recA' });
  assert.equal(first.body.deleted, 'recA');
  assert.equal(h.store.recA, undefined);
  assert.ok(!writes(h.calls).some((c) => c.method === 'PUT'), 'no Customer Gave ID write');
  const listed = (await exportExclusions(h.env, kv)).body.exclusions;
  assert.deepEqual(listed.map((e) => [e.threadId, e.reason]), [['THREAD1', 'No ID']], 'and it appears in the export');
  await tick(h.env, kv, {});
  await tick(h.env, kv, { agentName: '96 Bob' });
  const keys = exclusionKeys(kv);
  assert.equal(keys.length, 1, 'the same chat gives one key');
  assert.equal(kv.data.get(keys[0]).metadata.reason, 'No ID');
  assert.equal(kv.data.get(keys[0]).metadata.agent, '96 Bob', 'updated in place');
});

test('a tick without a lookup (no row) still writes the exclusion; a no-link card is keyed by its chat id', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await tick(h.env, kv, { threadId: '', caseChatId: '', chatId: 'NOLINK' });
  assert.deepEqual(exclusionKeys(kv), [exclusionKey(mytDay(Date.now()), 'lc1', 'c-NOLINK')]);
  assert.equal(writes(h.calls).length, 0);
});

test('a chat with a claimed bonus keeps its row exactly as today (No ID still writes Customer Gave ID = No) and gets no exclusion', async (t) => {
  for (const [label, setup, extra] of [
    ['claim log', (kv) => kv.put('claim:THREAD1:96 bob:topPnl', '1', { metadata: { agent: '96 Bob' } }), {}],
    ['widget says claimed', () => {}, { claimed: true }],
    ['released amount on the row', () => {}, { amountOnRow: true }],
  ]) {
    const h = fakeLark(t, { records: { recC: { record_id: 'recC', fields: { 'Agent Name': '96 Alice', Username: 'player1', ...(extra.amountOnRow ? { 'Released amount': 18 } : {}) } } } });
    const kv = fakeKv();
    await setup(kv);
    const { amountOnRow, ...body } = extra;
    const kept = await tick(h.env, kv, { recordId: 'recC', staleRecordIds: ['recStale'], ...body });
    assert.equal(kept.body.kept, 'claimed', label);
    assert.ok(h.store.recC, `${label}: the row is never deleted`);
    assert.ok(!writes(h.calls).some((c) => c.method === 'DELETE'), label);
    assert.equal(h.store.recC.fields['Customer Gave ID'], 'No', label);
    assert.deepEqual(exclusionKeys(kv), [], label);
  }
  const h = fakeLark(t, { records: { recN: { record_id: 'recN', fields: { 'Agent Name': '96 Alice', Username: 'player1' } } } });
  const kv = fakeKv();
  await tick(h.env, kv, { recordId: 'recN', claimed: true, reason: 'Non-VVIP' });
  assert.deepEqual([h.store.recN.fields['VIP Status'], h.store.recN.fields['Customer Gave ID']], ['Non-VVIP', 'Yes'], 'a claimed Non-VVIP row is marked as today');
});

test('a widget that has not been refreshed (no forceVip): the server removes the Non-VVIP row itself, and a later write to it is a quiet skip', async (t) => {
  const h = fakeLark(t, { pnl: 'none' });
  const kv = fakeKv();
  const looked = await lookup(h.env, kv, { forceVip: undefined });
  assert.equal(looked.body.notVip, true);
  assert.equal(h.store[looked.body.caRecordId], undefined, 'no Non-VVIP row is left in the CA table');
  assert.ok(!writes(h.calls).some((c) => c.method === 'PUT' && 'VIP Status' in (c.body.fields || {})), 'nothing marked Non-VVIP');
  assert.ok(kv.data.has('t:THREAD1:96 alice'), 'ticked like the widget would');

  await putExclusion(kv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', reason: 'Non-VVIP' });
  const { handler: recordHandler } = await import('./lark-record.js');
  const logged = await result(recordHandler({ env: { ...h.env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ recordId: looked.body.caRecordId, agentName: '96 Alice', username: 'player1', brand: 'PP', inquiry: ['Unknown'], status: 'Done', chatLink: LINK }) }));
  assert.equal(logged.status, 200);
  assert.deepEqual([logged.body.ok, logged.body.excluded], [true, true]);
  assert.equal(Object.keys(h.store).length, 0, 'the row is not re-created');
});

const caseRow = (id, fields, ago = 60_000) => ({ record_id: id, created_time: Date.now() - ago, fields: { 'Chat ID': 'CHAT1', 'Thread ID': 'THREAD1', 'LiveChat Account': 'lc1', 'Agent Name': '96 Bob', ...fields } });
test('case then exclusion: a chat that already has a case row gets no exclusion, and an earlier one is removed', async (t) => {
  const h = fakeLark(t, { caRows: [caseRow('recBob')] });
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', reason: 'Non-VVIP' });
  const res = await tick(h.env, kv, { source: 'auto', reason: 'Non-VVIP' });
  assert.deepEqual([res.body.ok, res.body.excluded, res.body.caseExists], [true, false, true]);
  assert.deepEqual([...kv.data.keys()].filter((key) => key.startsWith('excl')), [], 'neither the record nor its pointer is left');
  const filter = h.calls.find((c) => c.body?.filter?.conjunction === 'or').body.filter;
  assert.deepEqual(filter.conditions.map((c) => [c.field_name, c.value[0]]), [['Thread ID', 'THREAD1'], ['Chat ID', 'CHAT1']]);
  assert.equal(writes(h.calls).length, 0, 'the other row is not touched');

  for (const [label, row, body] of [
    ['an earlier conversation of the same chat', caseRow('r', { 'Thread ID': 'OLDTHREAD' }), {}],
    ['the same IDs in the other account', caseRow('r', { 'LiveChat Account': 'lc2' }), {}],
    ['the row this tick just removed', caseRow('recGone'), { recordId: 'recGone' }],
    ['only the chat ID is known and the case is old', caseRow('r', {}, 3 * 86400000), { threadId: '' }],
  ]) {
    const other = fakeLark(t, { caRows: [row] });
    const kv2 = fakeKv();
    assert.equal((await tick(other.env, kv2, { reason: 'No ID', ...body })).body.excluded, true, label);
    assert.equal(exclusionKeys(kv2).length, 1, label);
  }
  const keptRow = fakeLark(t, { records: { recB: { record_id: 'recB', fields: { 'Agent Name': '96 Bob' } } } });
  const kv3 = fakeKv();
  await putExclusion(kv3, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: 'A', reason: 'No ID' });
  assert.equal((await tick(keptRow.env, kv3, { recordId: 'recB' })).body.kept, 'otherAgent');
  assert.deepEqual(exclusionKeys(kv3), [], 'a row that stays also ends the exclusion');
});

test('exclusion then case: saving the case or its link removes the exclusion; a KV problem never fails the save', async (t) => {
  const { handler: recordHandler } = await import('./lark-record.js');
  for (const extra of [{ inquiry: ['Deposit Challenge'], status: 'Given' }, { linkOnly: true }]) {
    const h = fakeLark(t, { records: { recC: { record_id: 'recC', fields: { 'Agent Name': '96 Alice', Username: 'player1' } } } });
    const save = (kv) => result(recordHandler({ env: { ...h.env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ recordId: 'recC', agentName: '96 Alice', username: 'player1', brand: 'PP', accountKey: 'lc1', chatLink: LINK, ...extra }) }));
    const kv = fakeKv();
    await putExclusion(kv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', reason: 'No ID' });
    await putExclusion(kv, { threadId: 'OTHER', chatId: 'CHAT2', account: 'lc1', agent: '96 Alice', reason: 'No ID' });
    assert.equal((await save(kv)).body.ok, true);
    assert.deepEqual([...kv.data.keys()].sort(), [exclusionKey(mytDay(Date.now()), 'lc1', 'OTHER'), 'exclref:OTHER'].sort());
    assert.equal((await save({ ...fakeKv(), get: async () => JSON.stringify({ key: 'excl:x' }), delete: async () => { throw Error('KV busy'); } })).body.ok, true);
    assert.equal((await save(undefined)).body.ok, true);
  }
});

test('export safety net: a chat in both lists stays a case only, whichever page its case is on', async (t) => {
  const rows = [caseRow('r1'), caseRow('r2', { 'Chat ID': 'CHAT2', 'Thread ID': '' }), caseRow('r3', { 'Chat ID': 'CHAT3', 'Thread ID': 'T3' }, 20 * 86400000), caseRow('r4', { 'Chat ID': 'CHAT4', 'Thread ID': 'T4', 'LiveChat Account': 'lc2' }), caseRow('r5', { 'Chat ID': 'CHAT5', 'Thread ID': 'T5-OLD' })];
  const h = fakeLark(t, { caRows: rows });
  const kv = fakeKv();
  for (const [threadId, chatId] of [['THREAD1', 'CHAT1'], ['T2', 'CHAT2'], ['T3', 'CHAT3'], ['T4', 'CHAT4'], ['T5', 'CHAT5'], ['T6', 'CHAT6']]) await putExclusion(kv, { threadId, chatId, account: 'lc1', agent: 'A', reason: 'No ID' });
  for (const query of [{}, { part: undefined }]) {
    resetExportCache();
    const { body } = await exportExclusions(h.env, kv, query);
    assert.deepEqual(body.exclusions.map((item) => item.threadId), ['T3', 'T4', 'T5', 'T6'], 'matched by thread, else chat, plus account and range');
    assert.ok(body.warnings.includes('2 exclusion(s) left out: the chat also has a case in this range.'), JSON.stringify(body.warnings));
    assert.equal(body.exclusionsIncomplete, false);
  }
  const lark = globalThis.fetch;
  resetExportCache();
  globalThis.fetch = async (input, options) => (String(input).includes('/tables/cases/records/search') ? json({ code: 1254000, msg: 'fake failure' }) : lark(input, options));
  const { body } = await exportExclusions(h.env, kv);
  assert.equal(body.exclusions.length, 6, 'a failed check never hides exclusions');
  assert.match(body.warnings.join(), /could not be compared/);
});

test('reasons: only an empty username is "No ID"; a Non-VVIP chat stays Non-VVIP; anything unknown writes nothing and warns', async (t) => {
  const cases = [
    ['new widget, no username', { reason: 'No ID' }, 'No ID'],
    ['new widget, auto-tick', { reason: 'Non-VVIP', source: 'auto', username: 'player1' }, 'Non-VVIP'],
    ['older widget, empty username', {}, 'No ID'],
    ['older widget, auto-tick after a no-match', { source: 'auto', username: 'player1' }, 'Non-VVIP'],
    ['older widget, ticked by hand with a username', { username: 'player1' }, null],
    ['no username sent at all', { username: undefined }, null],
    ['a reason nobody knows', { reason: 'Other', username: '' }, null],
  ];
  for (const [label, body, expected] of cases) {
    const h = fakeLark(t);
    const kv = fakeKv();
    const res = await tick(h.env, kv, body);
    assert.equal(res.body.reason, expected, label);
    assert.deepEqual(exclusionKeys(kv).map((key) => kv.data.get(key).metadata.reason), expected ? [expected] : [], label);
    assert.equal(res.body.excluded, !!expected, label);
    assert.equal(!!res.body.warnings?.some((w) => /reason/.test(w)), !expected, label);
    assert.ok(!JSON.stringify(res.body).includes('player1'), label);
    assert.ok(kv.data.has('t:THREAD1:96 alice'), `${label}: the QA tick is still written`);
  }
  const marked = fakeLark(t, { records: { recM: { record_id: 'recM', fields: { 'Agent Name': '96 Alice', Username: 'player1', 'VIP Status': 'Non-VVIP' } } } });
  assert.equal((await tick(marked.env, fakeKv(), { recordId: 'recM', username: 'player1' })).body.reason, 'Non-VVIP', 'the row an older widget kept says so');
  assert.deepEqual(await putExclusion(fakeKv(), { threadId: 'T', account: 'lc1', agent: 'A' }).then((r) => Object.keys(r)), ['skipped']);
});

test('an unknown reason keeps the case row and the leftover rows, marks nothing, writes no exclusion and warns; a known reason still removes them', async (t) => {
  const rows = () => ({
    recK: { record_id: 'recK', fields: { 'Agent Name': '96 Alice', Username: 'player1' } },
    recL: { record_id: 'recL', fields: { 'Agent Name': '96 Alice', Username: 'player2', link: { link: LINK } } },
  });
  const h = fakeLark(t, { records: rows() });
  const kv = fakeKv();
  const res = await tick(h.env, kv, { recordId: 'recK', staleRecordIds: ['recL'], username: 'player1' });
  assert.deepEqual([res.body.kept, res.body.excluded, res.body.deleted, res.body.staleDeleted], ['noReason', false, undefined, []]);
  assert.match(res.body.warnings[0], /reason .* not known/);
  assert.ok(h.store.recK && h.store.recL, 'both rows are still there');
  assert.equal(writes(h.calls).some((c) => c.method === 'DELETE'), false);
  assert.deepEqual([h.store.recK.fields['Chat ID'], h.store.recK.fields['Thread ID'], h.store.recK.fields['LiveChat Account']], ['CHAT1', 'THREAD1', 'lc1'], 'the chat is saved on the row');
  assert.deepEqual([h.store.recK.fields['VIP Status'], h.store.recK.fields['Customer Gave ID']], [undefined, undefined], 'nothing says Non-VVIP or No ID');
  assert.deepEqual(exclusionKeys(kv), []);
  assert.ok(kv.data.has('t:THREAD1:96 alice'), 'the QA tick is still written');

  for (const reason of ['No ID', 'Non-VVIP']) {
    const known = fakeLark(t, { records: rows() });
    const knownKv = fakeKv();
    const removed = await tick(known.env, knownKv, { recordId: 'recK', staleRecordIds: ['recL'], reason });
    assert.deepEqual([removed.body.deleted, removed.body.staleDeleted, removed.body.excluded], ['recK', ['recL'], true], reason);
    assert.deepEqual(Object.keys(known.store), [], reason);
  }
});

test('a later tick by hand does not turn a Non-VVIP chat into "No ID"; after an untick it can', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  const reasons = () => exclusionKeys(kv).map((key) => kv.data.get(key).metadata.reason);
  await tick(h.env, kv, { source: 'auto', reason: 'Non-VVIP', username: 'player1' });
  for (const body of [{}, { username: 'player1' }, { reason: 'No ID', agentName: '96 Bob' }]) {
    await tick(h.env, kv, body);
    assert.deepEqual(reasons(), ['Non-VVIP'], JSON.stringify(body));
  }
  await tick(h.env, kv, { ticked: false });
  await tick(h.env, kv, { reason: 'No ID' });
  assert.deepEqual(reasons(), ['No ID']);
  await tick(h.env, kv, { source: 'auto', reason: 'Non-VVIP', username: 'player1' });
  assert.deepEqual(reasons(), ['Non-VVIP'], 'the customer gave an ID after all');
});

test('the server-side tick for an older widget (no forceVip) writes "Non-VVIP"', async (t) => {
  const h = fakeLark(t, { pnl: 'none' });
  initLiveChat({ LIVECHAT_PAT: 'fake-pat' });
  const lark = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/v2/info')) return json({ account_id: 'alice@example.com', client_id: 'client' });
    if (url.endsWith('/get_chat')) return json({ users: [{ id: 'c', type: 'customer' }, { id: 'alice@example.com', type: 'agent', visibility: 'all', present: true }], thread: { id: 'THREAD1', active: true, events: [{ type: 'message', author_id: 'c', visibility: 'all' }] } });
    return lark(input, options);
  };
  const kv = fakeKv();
  const looked = await lookup({ ...h.env, LIVECHAT_CLIENT_ID: 'client' }, kv, { forceVip: undefined, chatAccess: { accountKey: 'lc1', agentToken: 'fake' } });
  assert.deepEqual([looked.body.notVip, looked.body.readOnly], [true, false]);
  assert.deepEqual(exclusionKeys(kv).map((key) => kv.data.get(key).metadata.reason), ['Non-VVIP']);
  // That widget's own box is not ticked, so its agent ticks it by hand next, without a reason.
  await tick(h.env, kv, { username: 'player1' });
  assert.deepEqual(exclusionKeys(kv).map((key) => kv.data.get(key).metadata.reason), ['Non-VVIP']);
});

test('a forced lookup (Force lookup) still keeps the row as a VIP', async (t) => {
  const h = fakeLark(t, { pnl: 'none' });
  const looked = await lookup(h.env, fakeKv(), { forceVip: true });
  assert.ok(h.store[looked.body.caRecordId], 'the row is kept');
});

test('a repeated tick whose row is already gone still writes the exclusion; a row that cannot be deleted is kept, marked and not excluded', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  const again = await tick(h.env, kv, { recordId: 'recGone' });
  assert.equal(again.body.deleted, 'recGone');
  assert.equal(exclusionKeys(kv).length, 1);

  const stuck = fakeLark(t, { failDelete: true, records: { recS: { record_id: 'recS', fields: { 'Agent Name': '96 Alice', Username: 'player1' } } } });
  const kv2 = fakeKv();
  const res = await tick(stuck.env, kv2, { recordId: 'recS' });
  assert.equal(res.body.kept, 'error');
  assert.equal(stuck.store.recS.fields['Customer Gave ID'], 'No');
  assert.deepEqual(exclusionKeys(kv2), []);
});

test('an untick removes the exclusion even when KV does not return its pointer yet', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await tick(h.env, kv, {});
  kv.data.delete('exclref:THREAD1');
  await tick(h.env, kv, { ticked: false });
  assert.deepEqual(exclusionKeys(kv), []);
});

test('another agent\'s row is kept and the chat is not excluded; leftover rows are removed only when blank, this agent\'s and this chat\'s', async (t) => {
  const h = fakeLark(t, { records: {
    recB: { record_id: 'recB', fields: { 'Agent Name': '96 Bob', Username: 'player1' } },
    s1: { record_id: 's1', fields: { 'Agent Name': '96 Alice', Username: 'p', link: { link: LINK } } },
    s2: { record_id: 's2', fields: { 'Agent Name': '96 Alice', Username: 'p', link: { link: 'https://my.livechatinc.com/chats/X/OTHER' } } },
    s3: { record_id: 's3', fields: { 'Agent Name': '96 Alice', Username: 'p', Status: 'Done', link: { link: LINK } } },
    s4: { record_id: 's4', fields: { 'Agent Name': '96 Bob', Username: 'p', link: { link: LINK } } },
  } });
  const kv = fakeKv();
  const other = await tick(h.env, kv, { recordId: 'recB' });
  assert.equal(other.body.kept, 'otherAgent');
  assert.ok(h.store.recB);
  assert.deepEqual(exclusionKeys(kv), []);
  const cleaned = await tick(h.env, kv, { recordId: '', staleRecordIds: ['s1', 's2', 's3', 's4'] });
  assert.deepEqual(cleaned.body.staleDeleted, ['s1']);
  assert.deepEqual(Object.keys(h.store).sort(), ['recB', 's2', 's3', 's4']);
  assert.equal(cleaned.body.excluded, true);
});

test('training guards: a training username, record id or leftover id writes and deletes nothing in Lark or KV', async (t) => {
  const h = fakeLark(t, { records: { recT: { record_id: 'recT', fields: { 'Agent Name': '96 Alice', Username: 'edwintest' } }, recS: { record_id: 'recS', fields: { 'Agent Name': '96 Alice', Username: 'edwintest', link: { link: LINK } } } } });
  for (const extra of [{ username: 'edwintest' }, { recordId: 'rectrainingcase' }, { recordId: 'recT' }, { readOnly: true }, { preview: true }]) {
    const kv = fakeKv();
    const res = await tick(h.env, kv, extra);
    assert.equal(res.body.ok, true, JSON.stringify(extra));
    assert.equal(kv.data.size, 0, `${JSON.stringify(extra)}: no KV write`);
  }
  const kv = fakeKv();
  await tick(h.env, kv, { recordId: '', staleRecordIds: ['rectrainingx', 'recS'] });
  assert.ok(h.store.recT && h.store.recS);
  assert.ok(!writes(h.calls).length, 'no Lark write or delete at all');
  // Un-ticking a training chat touches nothing either.
  const untick = fakeKv();
  await untick.put('exclref:THREAD1', JSON.stringify({ key: 'excl:x', time: Date.now() }));
  await tick(h.env, untick, { ticked: false, username: 'edwintest' });
  assert.ok(untick.data.has('exclref:THREAD1'));
  // The training lookup never creates rows or touches exclusions.
  const lookupKv = fakeKv();
  await putExclusion(lookupKv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: 'A', reason: 'No ID' });
  const before = h.calls.length;
  await result(lookupHandler({ env: { ...h.env, UNKNOWN_TICKS: lookupKv }, body: JSON.stringify({ username: 'edwintest', brand: 'LPK', picName: '96 Alice', link: LINK }) }));
  assert.equal(h.calls.length, before);
  assert.equal(exclusionKeys(lookupKv).length, 1);
});

test('a failed P&L lookup keeps the row with VIP Status Unknown; a later VVIP match or an untick removes the exclusion', async (t) => {
  const failed = fakeLark(t, { pnl: 'fail' });
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', brand: 'PP', reason: 'Non-VVIP' });
  const res = await lookup(failed.env, kv);
  assert.equal(res.body.notVip, false);
  assert.equal(failed.store[res.body.caRecordId].fields['VIP Status'], 'Unknown');
  assert.equal(failed.store[res.body.caRecordId].fields['Customer Gave ID'], 'Yes');
  assert.deepEqual(exclusionKeys(kv), [], 'the chat now keeps a row, so it is no longer excluded');

  const vvip = fakeLark(t, { pnl: 'vvip' });
  const kv2 = fakeKv();
  await putExclusion(kv2, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', brand: 'PP', reason: 'No ID' });
  const found = await lookup(vvip.env, kv2);
  assert.equal(vvip.store[found.body.caRecordId].fields['VIP Status'], 'VVIP');
  assert.deepEqual([...kv2.data.keys()], [], 'exclusion and its ref are gone');

  const forced = fakeLark(t, { pnl: 'none' });
  const kv3 = fakeKv();
  await putExclusion(kv3, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', reason: 'Non-VVIP' });
  const kept = await lookup(forced.env, kv3, { forceVip: true });
  assert.ok(forced.store[kept.body.caRecordId], 'a forced lookup keeps its row');
  assert.deepEqual(exclusionKeys(kv3), []);

  const h = fakeLark(t);
  const kv4 = fakeKv();
  await tick(h.env, kv4, {});
  assert.equal(exclusionKeys(kv4).length, 1);
  await tick(h.env, kv4, { ticked: false });
  assert.deepEqual([...kv4.data.keys()].filter((k) => k.startsWith('excl') || k.startsWith('t:')), []);
});

test('an unforced Non-VVIP lookup does not clear an existing exclusion; preview lookups touch nothing', async (t) => {
  const h = fakeLark(t, { pnl: 'none' });
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'THREAD1', chatId: 'CHAT1', account: 'lc1', agent: '96 Alice', reason: 'Non-VVIP' });
  await lookup(h.env, kv);
  assert.equal(exclusionKeys(kv).length, 1);
  const p = fakeLark(t, { pnl: 'vvip' });
  await lookup(p.env, kv, { preview: true });
  assert.equal(exclusionKeys(kv).length, 1);
  assert.equal(writes(p.calls).length, 0);
});

test('without a known account no exclusion key is written, and the response says so', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  const res = await tick(h.env, kv, { accountKey: '' });
  assert.equal(res.body.excluded, false);
  assert.match(res.body.warnings.join(' '), /account/);
  assert.deepEqual(exclusionKeys(kv), []);
});

test('export pages exclusions with their own cursor, filters by account and range, and never reports a failed or partial listing as complete', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  for (let i = 0; i < 5; i += 1) await putExclusion(kv, { threadId: `T${i}`, account: i % 2 ? 'lc2' : 'lc1', agent: 'A', reason: 'No ID' });
  const seen = [];
  let cursor;
  for (let page = 0; page < 5; page += 1) {
    const res = await exportExclusions(h.env, kv, { limit: '2', ...(cursor ? { exclusionsCursor: cursor } : {}) });
    assert.equal(res.status, 200);
    assert.equal(res.body.exclusionsIncomplete, false, 'more pages is not the same as missing records');
    seen.push(...res.body.exclusions.map((e) => e.threadId));
    cursor = res.body.exclusionsNext;
    if (!cursor) break;
  }
  assert.deepEqual(seen.sort(), ['T0', 'T1', 'T2', 'T3', 'T4']);
  const lc2 = await exportExclusions(h.env, kv, { account: 'lc2' });
  assert.deepEqual(lc2.body.exclusions.map((e) => e.threadId).sort(), ['T1', 'T3']);
  const past = await exportExclusions(h.env, kv, { from: '2026-01-01', to: '2026-01-02' });
  assert.deepEqual(past.body.exclusions, []);
  assert.equal(past.body.exclusionsIncomplete, false);

  const failing = await exportExclusions(h.env, fakeKv({ failList: true }));
  assert.equal(failing.body.exclusionsIncomplete, true);
  assert.equal(failing.body.exclusions, null, 'a failure is never an empty list');
  assert.equal((await exportExclusions(h.env, kv)).body.exclusions.length, 5, 'a failed answer is not cached: the retry reads again');
  resetExportCache();
  const cut = await exportExclusions(h.env, fakeKv({ cutShort: true }));
  assert.equal(cut.body.exclusionsIncomplete, true, 'more keys but no cursor');
  assert.match(failing.body.warnings.join(' '), /exclusion/i);
  const missing = await result(exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env: h.env, queryStringParameters: { from: '2026-12-01', to: '2026-12-04', account: 'all', part: 'exclusions' } }));
  assert.equal(missing.body.exclusionsIncomplete, true);
  assert.equal(missing.body.exclusions, null);
  const damaged = fakeKv({ metadataless: [] });
  await putExclusion(damaged, { threadId: 'TD', account: 'lc1', agent: 'A', reason: 'No ID' });
  const dkey = exclusionKeys(damaged)[0];
  damaged.data.get(dkey).metadata = undefined;
  const partial = await exportExclusions(h.env, damaged);
  assert.equal(partial.body.exclusionsIncomplete, true, 'a key without readable metadata makes the list incomplete');
  assert.equal(writes(h.calls).length, 0, 'export writes nothing to Lark');
  assert.equal((await exportExclusions(h.env, kv, { exclusionsCursor: 'not-a-cursor' })).status, 400);
});

test('a full retention range with quiet days is paged to the end, and a failed list never hides the cases', async (t) => {
  const h = fakeLark(t, { caRows: [{ record_id: 'r1', created_time: Date.now() - 1000, fields: { Username: 'u', 'LiveChat Account': 'lc1' } }] });
  const kv = fakeKv();
  for (const days of [40, 21, 0]) await putExclusion(kv, { threadId: `D${days}`, account: 'lc1', agent: 'A', reason: 'No ID' }, Date.now() - days * 86400000);
  const seen = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const { body } = await exportExclusions(h.env, kv, { from: mytDayDash(Date.now() - 50 * 86400000), ...(cursor ? { exclusionsCursor: cursor } : {}) });
    assert.equal(body.exclusionsIncomplete, false);
    seen.push(...body.exclusions.map((e) => e.threadId));
    cursor = body.exclusionsNext;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.deepEqual(seen, ['D40', 'D21', 'D0']);
  const failing = await exportExclusions(h.env, fakeKv({ failList: true }), { part: undefined });
  assert.deepEqual([failing.status, failing.body.rows.length, failing.body.exclusions, failing.body.exclusionsIncomplete], [200, 1, null, true]);
});

test('the default export still returns the same case rows and now adds the exclusion list', async (t) => {
  const h = fakeLark(t, { caRows: [{ record_id: 'r1', created_time: Date.now() - 1000, fields: { Username: 'u', 'Agent Name': 'A', 'LiveChat Account': 'lc1' } }] });
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'T9', account: 'lc1', agent: 'A', reason: 'Non-VVIP' });
  const res = await result(exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env: { ...h.env, UNKNOWN_TICKS: kv }, queryStringParameters: { from: mytDayDash(Date.now() - 86400000), to: mytDayDash(Date.now() + 86400000), account: 'all' } }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.rows.map((r) => r.recordId), ['r1']);
  assert.equal(res.body.next, null);
  assert.deepEqual(res.body.exclusions.map((e) => e.threadId), ['T9']);
  const casesOnly = await result(exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env: { ...h.env, UNKNOWN_TICKS: kv }, queryStringParameters: { from: mytDayDash(Date.now() - 86400000), to: mytDayDash(Date.now() + 86400000), account: 'all', part: 'cases' } }));
  assert.equal(casesOnly.body.exclusions, undefined);
});

test('the exclusion list is an allowlist: anything else stored on a record never leaves the export', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'TP', chatId: 'CP', account: 'lc2', agent: 'A', brand: 'PP', reason: 'No ID', username: 'secret-user', playerName: 'secret-name', dob: 'secret-dob', notes: 'secret-note', token: 'secret-token' });
  assert.ok(!JSON.stringify([...kv.data.values()]).includes('secret-'), 'nothing private is stored');
  const key = exclusionKeys(kv)[0];
  Object.assign(kv.data.get(key).metadata, { username: 'secret-user', dob: 'secret-dob', remarks: 'secret-remark' });
  const res = await exportExclusions(h.env, kv);
  assert.deepEqual(Object.keys(res.body.exclusions[0]), ['chatId', 'threadId', 'account', 'agent', 'brand', 'reason', 'time']);
  assert.ok(!JSON.stringify(res.body).includes('secret-'));
});

test('retention leaves exclusion keys to their TTL and does not fail on them', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'T1', account: 'lc1', agent: 'A', reason: 'No ID' });
  await kv.put('excl:20260101:lc1:OLD', '1', { metadata: { reason: 'No ID', account: 'lc1', time: Date.now() - RETENTION_MS - 1000 } });
  for (const apply of [false, true]) {
    const res = await result(retention({ httpMethod: 'POST', headers: { 'x-scan-key': 'fake-admin' }, env: { ...h.env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ apply, scopes: ['logs'] }) }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.warnings, []);
    assert.equal(res.body.eligible.kv, 0);
  }
  assert.equal(exclusionKeys(kv).length, 2);
});

test('many exclusion records do not use up the maintenance run: expired logs after them are still reached', async (t) => {
  const { maintain } = await import('../scripts/qa-maintenance.mjs');
  const h = fakeLark(t);
  const kv = fakeKv();
  for (let i = 0; i < 400; i += 1) await putExclusion(kv, { threadId: `M${i}`, account: 'lc1', agent: 'A', reason: 'No ID' });
  const old = Date.now() - RETENTION_MS - 1000;
  await kv.put('claim:OLD:a:x', '1', { metadata: { at: old } });
  await kv.put('t:OLD:a', '1', { metadata: { at: old } });
  await kv.put('t:NEW:a', '1', { metadata: { at: Date.now() } });
  const env = { ...h.env, LARK_TABLE_BONUS_CLAIM_LOG: 'claims', UNKNOWN_TICKS: kv };
  const fetcher = async (url, options) => { const r = await retention({ httpMethod: 'POST', headers: options.headers, env, body: options.body }); return { ok: r.statusCode === 200, status: r.statusCode, json: async () => JSON.parse(r.body) }; };
  const done = await maintain({ origin: 'http://localhost', key: 'fake-admin', apply: true, fetcher, maxPages: 6, pause: async () => {} });
  assert.equal(done.counts.kv, 2);
  assert.ok(!kv.data.has('claim:OLD:a:x') && !kv.data.has('t:OLD:a') && kv.data.has('t:NEW:a'));
  assert.equal(exclusionKeys(kv).length, 400);
});

test('QA chat check, the ticks step and the exclusions step recognise excluded chats', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'THREADX', account: 'lc1', agent: '96 Alice', reason: 'Non-VVIP' });
  const env = { ...h.env, UNKNOWN_TICKS: kv };
  const ask = async (body) => JSON.parse((await crosscheck({ body: JSON.stringify(body), env, headers: { 'x-scan-key': 'fake-admin' } })).body);
  const log = await ask({ step: 'chatlog', threadId: 'THREADX' });
  assert.equal(log.exclusion.reason, 'Non-VVIP');
  const listed = await ask({ step: 'exclusions' });
  assert.deepEqual(listed.exclusions.map((e) => e.threadId), ['THREADX']);
  assert.equal(listed.next, '');
  assert.equal((await chatExclusion(kv, { threadId: 'THREADX' })).source, 'exclusion');
  await kv.put('t:THREADY:96 bob', '1', { metadata: { threadId: 'THREADY', agent: '96 Bob' } });
  assert.equal((await chatExclusion(kv, { threadId: 'THREADY' })).source, 'tick', 'an Unknown tick (any agent) also counts');
  assert.equal(await chatExclusion(kv, { threadId: 'THREADZ' }), null);
  await clearExclusion(kv, { threadId: 'THREADX' });
  assert.equal(await chatExclusion(kv, { threadId: 'THREADX' }), null);
});

test('stale-records (Needs attention) skips rows of excluded chats and chats this agent ticked; another agent\'s tick hides nothing', async (t) => {
  const old = Date.now() - 3600000;
  const row = (id, thread) => ({ record_id: id, created_time: old, fields: { 'Agent Name': '96 Alice', Username: 'p', Brand: 'PP', link: { link: `https://my.livechatinc.com/chats/C${id}/${thread}` } } });
  const h = fakeLark(t, { pnl: 'vvip', caRows: [row('a', 'TEX'), row('b', 'TTICK'), row('c', 'TOPEN'), row('d', 'TOTHER')] });
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'TEX', account: 'lc1', agent: '96 Alice', reason: 'No ID' });
  await kv.put('t:TTICK:96 alice', '1', { metadata: { threadId: 'TTICK', agent: '96 Alice' } });
  await kv.put('t:TOTHER:96 bob', '1', { metadata: { threadId: 'TOTHER', agent: '96 Bob' } });
  const res = await result(staleRecords({ env: { ...h.env, UNKNOWN_TICKS: kv }, body: JSON.stringify({ agentName: '96 Alice' }) }));
  assert.deepEqual(res.body.records.map((r) => r.recordId).sort(), ['c', 'd']);
});

test('the agent\'s unrecorded list (Needs attention) leaves out excluded or ticked chats', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'TEX1', account: 'lc1', agent: 'A', reason: 'Non-VVIP' });
  await kv.put('t:TTICK1:96 bob', '1', { metadata: { threadId: 'TTICK1', agent: '96 Bob' } });
  const { filterExcludedChats } = await import('./livechat-unrecorded.js');
  const chats = [{ threadId: 'TEX1' }, { threadId: 'TTICK1' }, { threadId: 'TOPEN1' }];
  assert.deepEqual((await filterExcludedChats(kv, chats)).map((c) => c.threadId), ['TOPEN1']);
  assert.deepEqual((await filterExcludedChats(undefined, chats)).length, 3, 'without KV nothing is hidden');
  assert.equal(typeof unrecorded, 'function');
});

test('the crosscheck write step refuses to add an excluded or ticked chat to the Unrecorded Chats table', async (t) => {
  const h = fakeLark(t);
  const kv = fakeKv();
  await putExclusion(kv, { threadId: 'TEX', account: 'lc1', agent: 'A', reason: 'No ID' });
  await kv.put('t:TTICK:96 bob', '1', { metadata: { threadId: 'TTICK', agent: '96 Bob' } });
  const res = JSON.parse((await crosscheck({ body: JSON.stringify({ step: 'write', entries: ['TEX', 'TTICK', 'TOPEN'].map((threadId) => ({ threadId, chatId: `C${threadId}`, email: 'a@x', account: 'lc1' })) }), env: { ...h.env, UNKNOWN_TICKS: kv }, headers: { 'x-scan-key': 'fake-admin' } })).body);
  assert.equal(res.created, 1);
  assert.equal(res.skippedExcluded, 2);
  assert.deepEqual(writes(h.calls).map((c) => c.body.fields['Thread ID'] ?? Object.values(c.body.fields)[0]), ['TOPEN']);
});
