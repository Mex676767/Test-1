import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { initEnv } from './_lib/lark.js';
import { RETENTION_MS } from './_lib/case-context.js';
import { mytDay } from './_lib/exclusions.js';
import { putFollowUp, parseFollowUpComment, followUpItem } from './_lib/followups.js';
import { resetTicketRateLimit, resetTicketReadCache } from './_lib/tickets.js';
import { handler as commentHandler } from './ticket-comment.js';
import { handler as exportHandler, resetExportCache } from './qa-export.js';
import { handler as retention } from './qa-retention.js';
import { retryDelay } from './_lib/maintenance-tracking.js';

retryDelay.ms = 0;

// Fakes only: the ticket system and Lark are a fake fetch, KV is in memory.
const REF = 'TK2612120001';
const DAY = 86_400_000;
const myt = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
function fakeKv({ failList = false, cutShort = false, failPuts = 0 } = {}) {
  const data = new Map();
  return {
    data,
    async put(key, value, options = {}) { if (failPuts-- > 0) throw Error('KV busy'); data.set(key, { value, metadata: options.metadata, expiration: options.expiration }); },
    async get(key) { return data.get(key)?.value ?? null; },
    async delete(key) { data.delete(key); },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      if (failList) throw Error('KV list failed');
      if (cutShort) return { keys: [], list_complete: false };
      const names = [...data.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = Number(cursor || 0);
      return { keys: names.slice(start, start + limit).map((name) => ({ name, metadata: data.get(name).metadata })), list_complete: start + limit >= names.length, cursor: String(start + limit) };
    },
  };
}
const keys = (kv) => [...kv.data.keys()].filter((key) => key.startsWith('followup:'));
const metaOf = (kv) => kv.data.get(keys(kv)[0])?.metadata;

// The real text the widget writes, taken from app.js, so a change there that the server cannot read fails here.
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const followUpComment = vm.runInNewContext(`${app.match(/function followUpComment\(entry, when\) \{[\s\S]*?\n\}/)[0]}; followUpComment`);
const comment = (entry = {}) => followUpComment({ agent: '96 Alice', title: 'DP NOT CREDITED', url: 'https://my.livechatinc.com/chats/CHAT1/THREAD1', ...entry }, '12 Dec 2026, 15:30');

function tickets(t, { fields = { username: 'player1' }, readFails = false, refuse = false } = {}) {
  const original = globalThis.fetch;
  resetTicketRateLimit(); resetTicketReadCache();
  t.after(() => { globalThis.fetch = original; resetTicketRateLimit(); resetTicketReadCache(); });
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = options.method || 'GET';
    calls.push(`${method} ${url.pathname.replace('/api/v1', '')}`);
    const answer = (status, body) => new Response(JSON.stringify(body), { status });
    if (method === 'POST') return refuse ? answer(422, { ok: false, error: 'refused' }) : answer(201, { ok: true, comment: { id: 9 } });
    return readFails ? answer(500, { ok: false, error: 'down' }) : answer(200, { ok: true, ticket: { id: 4321, ref: REF, fields } });
  };
  return calls;
}
const send = async (kv, body, extra = {}) => {
  const res = await commentHandler({ httpMethod: 'POST', env: { TICKETS_API_KEY: 'fake', UNKNOWN_TICKS: kv }, body: JSON.stringify({ ref: REF, body, author: { accountKey: 'lc1', agentToken: 'fake' }, ...extra }) });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};

let serial = 0;
function exportWorld(t) {
  const env = { LARK_APP_ID: `fu${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `fu-base${serial}`, LARK_TABLE_CUSTOMER_APPROACHING: 'cases', QA_EXPORT_KEY: 'fake-export', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', SCAN_KEY: 'fake-admin' };
  initEnv(env); resetExportCache();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetExportCache(); });
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    const ok = (data) => new Response(JSON.stringify({ code: 0, ...data }));
    if (path.includes('tenant_access_token')) return ok({ tenant_access_token: 'fake', expire: 3600 });
    if (path.endsWith('/fields')) return ok({ data: { items: ['Username', 'LiveChat Account', 'Created Time'].map((name) => ({ field_name: name, type: name === 'Created Time' ? 1001 : 1 })) } });
    if (path.endsWith('/records/search')) return ok({ data: { items: [{ record_id: 'r1', created_time: Date.now() - 1000, fields: { Username: 'u', 'LiveChat Account': 'lc1' } }], has_more: false } });
    throw Error(`unexpected ${path}`);
  };
  return env;
}
const read = async (env, kv, query = {}) => {
  const res = await exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env: { ...env, UNKNOWN_TICKS: kv }, queryStringParameters: { from: myt(Date.now() - DAY), to: myt(Date.now() + DAY), account: 'all', part: 'followUps', ...query } });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};

test('a follow-up comment saves one 90-day record without player data, and the export lists it', async (t) => {
  const kv = fakeKv();
  const calls = tickets(t);
  const res = await send(kv, comment({ remark: 'Told player1 RM50 is credited' }));
  assert.deepEqual(res, { status: 201, body: { ok: true, parentId: null, comment: { id: 9 }, images: 0 } }, 'the answer to the widget is unchanged');
  assert.deepEqual(calls, [`POST /tickets/${REF}/comments`, `GET /tickets/${REF}`], 'one comment, one small read');
  assert.deepEqual(keys(kv), [`followup:${mytDay(Date.now())}:lc1:THREAD1`]);
  assert.ok(!JSON.stringify([...kv.data]).includes('player1'), 'neither the remark nor the player is stored');
  const expires = kv.data.get(keys(kv)[0]).expiration * 1000 - Date.now();
  assert.ok(expires > RETENTION_MS - 120_000 && expires <= RETENTION_MS);
  const { time, lastTime, times, ...rest } = (await read(exportWorld(t), kv)).body.followUps[0];
  assert.deepEqual(rest, { chatId: 'CHAT1', threadId: 'THREAD1', account: 'lc1', agent: '96 Alice', ticketRef: REF, ticketId: '4321', timesTruncated: false }, 'the chat and thread come from the comment\'s chat link');
  assert.deepEqual([lastTime, times], [time, [time]]);
  assert.ok(Math.abs(Date.now() - time) < 60_000);
});

test('the server reads exactly the comment the widget writes; other comments save nothing', async (t) => {
  assert.deepEqual(parseFollowUpComment(comment()), { agent: '96 Alice', chatId: 'CHAT1', threadId: 'THREAD1' });
  assert.equal(parseFollowUpComment(comment({ agent: '' })).agent, '');
  assert.deepEqual(parseFollowUpComment(comment({ remark: 'ok\nAgent: Someone\nChat: https://my.livechatinc.com/chats/BAD/BAD' })), { agent: '96 Alice', chatId: 'CHAT1', threadId: 'THREAD1' }, 'a remark cannot change the chat or agent');
  const kv = fakeKv();
  const calls = tickets(t);
  for (const body of ['Customer confirmed.', 'See https://my.livechatinc.com/chats/CHAT1/THREAD1', comment({ url: 'https://evil.test/chats/A/B' }), `${comment()}\nthanks`]) assert.equal((await send(kv, body)).status, 201);
  assert.equal(kv.data.size, 0);
  assert.ok(calls.every((call) => call.startsWith('POST')), 'and the ticket is not read');
});

test('a refused comment saves nothing; a storage or ticket-read problem never fails the comment', async (t) => {
  const refused = fakeKv();
  tickets(t, { refuse: true });
  assert.equal((await send(refused, comment())).status, 422);
  assert.equal(refused.data.size, 0);
  tickets(t, { readFails: true });
  const unread = fakeKv();
  assert.equal((await send(unread, comment())).status, 201);
  assert.deepEqual([metaOf(unread).ticketRef, metaOf(unread).ticketId], [REF, ''], 'saved without the id');
  tickets(t);
  const flaky = fakeKv({ failPuts: 1 });
  assert.equal((await send(flaky, comment())).status, 201);
  assert.equal(keys(flaky).length, 1, 'one storage failure is retried');
  const down = fakeKv({ failPuts: 99 });
  assert.equal((await send(down, comment())).status, 201);
  assert.equal((await send(undefined, comment())).status, 201, 'no KV binding');
});

test('a second follow-up in the same chat updates the one record, even on a later day', async () => {
  const kv = fakeKv();
  const first = Date.now() - 3 * DAY;
  const base = { chatId: 'CHAT1', threadId: 'THREAD1', account: 'lc1' };
  await putFollowUp(kv, { ...base, agent: 'A', ticketRef: REF, ticketId: 1 }, first);
  const second = Date.now();
  await putFollowUp(kv, { ...base, agent: 'B', ticketRef: 'TK2612120002', ticketId: 2 }, second);
  assert.equal(keys(kv).length, 1);
  assert.deepEqual(metaOf(kv), { ...base, agent: 'B', ticketRef: 'TK2612120002', ticketId: '2', time: first, lastTime: second, times: [first, second] });
  await putFollowUp(kv, { chatId: 'CHATONLY', account: 'lc2', ticketRef: REF });
  assert.ok(keys(kv).some((key) => key.endsWith(':lc2:c-CHATONLY')), 'without a thread the chat id is the key');
  for (const bad of [{ account: 'lc3' }, { ticketRef: 'nope' }, { threadId: '', chatId: '' }, { threadId: 'a:b' }]) assert.deepEqual(await putFollowUp(kv, { ...base, ticketRef: REF, ...bad }), { skipped: true });
});

test('every follow-up time is kept: the first stays, the last moves, and 21 keep the newest 20', async () => {
  const kv = fakeKv();
  const start = Date.now() - 2 * DAY, hour = 3_600_000;
  const record = { chatId: 'CHAT1', threadId: 'THREAD1', account: 'lc1', agent: 'A', ticketRef: REF, ticketId: 1 };
  const item = () => followUpItem({ metadata: metaOf(kv) });
  await putFollowUp(kv, record, start);
  assert.deepEqual([item().time, item().lastTime, item().times, item().timesTruncated], [start, start, [start], false]);
  await putFollowUp(kv, record, start + 5 * hour);
  assert.deepEqual([item().time, item().lastTime, item().times, item().timesTruncated], [start, start + 5 * hour, [start, start + 5 * hour], false]);
  for (let n = 6; n <= 24; n += 1) await putFollowUp(kv, record, start + n * hour);
  assert.deepEqual([item().time, item().lastTime, item().times.length, item().times[0], item().timesTruncated], [start, start + 24 * hour, 20, start + 5 * hour, true]);
  await putFollowUp(kv, record, start + 25 * hour);
  assert.deepEqual([item().time, item().times.length, item().times.at(-1)], [start, 20, start + 25 * hour]);
  assert.equal(keys(kv).length, 1);
});

test('oversized metadata never goes over the KV metadata limit; the newest times stay', async () => {
  const kv = fakeKv();
  const start = Date.now() - 2 * DAY;
  const record = { chatId: 'C'.repeat(80), threadId: 'T'.repeat(80), account: 'lc1', agent: '\u0001'.repeat(90) /* six bytes each in JSON */, ticketRef: REF, ticketId: '9'.repeat(40) };
  for (let n = 0; n < 20; n += 1) await putFollowUp(kv, record, start + n * 60_000);
  const meta = metaOf(kv);
  assert.ok(Buffer.byteLength(JSON.stringify(meta)) <= 1024);
  assert.equal(meta.timesTruncated, true);
  assert.ok(meta.times.length > 1 && meta.times.length < 20);
  assert.deepEqual([meta.time, meta.lastTime, meta.times.at(-1)], [start, start + 19 * 60_000, start + 19 * 60_000]);
});

test('an expired record starts again; one saved before all times were kept still counts its first time', async () => {
  const record = { chatId: 'CHAT1', threadId: 'THREAD1', account: 'lc1', agent: 'A', ticketRef: REF, ticketId: 1 };
  const now = Date.now(), old = now - 91 * DAY, recent = now - DAY;
  const expired = fakeKv();
  await expired.put('followupref:lc1:THREAD1', JSON.stringify({ key: 'followup:x', time: old, times: [old], timesTruncated: true }));
  await putFollowUp(expired, record, now);
  assert.deepEqual([metaOf(expired).time, metaOf(expired).times, metaOf(expired).timesTruncated], [now, [now], undefined]);
  const legacy = fakeKv();
  await legacy.put('followupref:lc1:THREAD1', JSON.stringify({ key: 'followup:x', time: recent }));
  await putFollowUp(legacy, record, now);
  assert.deepEqual([metaOf(legacy).time, metaOf(legacy).lastTime, metaOf(legacy).times], [recent, now, [recent, now]]);
  const { time, lastTime, times } = followUpItem({ metadata: { account: 'lc1', ticketRef: REF, time: recent } });
  assert.deepEqual([time, lastTime, times], [recent, recent, [recent]]);
});

test('training: a follow-up on the training player or a training record writes nothing', async (t) => {
  const kv = fakeKv();
  tickets(t, { fields: { member: ' EdwinTest ' } });
  assert.equal((await send(kv, comment())).status, 201);
  tickets(t);
  await send(kv, comment(), { username: 'edwintest' });
  await send(kv, comment(), { recordId: 'rectrainingcase1' });
  assert.deepEqual(await putFollowUp(kv, { threadId: 'T', account: 'lc1', ticketRef: REF, username: 'edwintest' }), { training: true });
  assert.equal(kv.data.size, 0);
});

test('export: pages to the end, filters by account and days, and keeps exclusions and cases as they were', async (t) => {
  const env = exportWorld(t);
  const kv = fakeKv();
  for (let i = 0; i < 5; i += 1) await putFollowUp(kv, { threadId: `T${i}`, account: i % 2 ? 'lc2' : 'lc1', agent: 'A', ticketRef: REF });
  await putFollowUp(kv, { threadId: 'OLD', account: 'lc1', ticketRef: REF }, Date.now() - 30 * DAY);
  const all = async (query) => {
    const seen = [];
    for (let cursor, page = 0; page < 12; page += 1) {
      const { body } = await read(env, kv, { ...query, ...(cursor ? { followUpsCursor: cursor } : {}) });
      assert.equal(body.followUpsIncomplete, false, 'more pages is not the same as missing records');
      seen.push(...body.followUps.map((item) => item.threadId));
      cursor = body.followUpsNext;
      if (!cursor) return seen;
    }
    throw Error('paging did not end');
  };
  assert.deepEqual((await all({ limit: '2' })).sort(), ['T0', 'T1', 'T2', 'T3', 'T4']);
  assert.deepEqual((await all({ account: 'lc2', limit: '1' })).sort(), ['T1', 'T3']);
  assert.equal((await all({ from: myt(Date.now() - 50 * DAY) }))[0], 'OLD', 'the full range, quiet days included');
  const only = (await read(env, kv)).body;
  assert.deepEqual(Object.keys(only), ['ok', 'followUps', 'followUpsNext', 'followUpsIncomplete', 'warnings', 'retentionDays']);
  const full = (await read(env, kv, { part: undefined })).body;
  assert.deepEqual([full.rows.length, full.exclusions, full.exclusionsIncomplete, full.followUps.length], [1, [], false, 5]);
  const cases = (await read(env, kv, { part: 'cases' })).body;
  assert.deepEqual([cases.rows.length, cases.followUps, cases.exclusions], [1, undefined, undefined]);
  assert.equal((await read(env, kv, { part: 'exclusions' })).body.followUps, undefined);
  for (const query of [{ followUpsCursor: 'nope' }, { part: 'other' }]) assert.equal((await read(env, kv, query)).status, 400);
});

test('export: a failed, cut short or damaged list is marked incomplete, never silently empty, and extra data never leaves', async (t) => {
  const env = exportWorld(t);
  for (const kv of [fakeKv({ failList: true }), undefined]) {
    const { body } = await read(env, kv);
    assert.deepEqual([body.followUps, body.followUpsIncomplete], [null, true]);
    assert.match(body.warnings[0], /follow-up/i);
  }
  assert.equal((await read(env, fakeKv({ cutShort: true }))).body.followUpsIncomplete, true);
  const withCases = (await read(env, fakeKv({ failList: true }), { part: undefined })).body;
  assert.deepEqual([withCases.rows.length, withCases.followUps, withCases.followUpsIncomplete], [1, null, true], 'the cases still come through');
  resetExportCache();
  const kv = fakeKv();
  await putFollowUp(kv, { threadId: 'T1', account: 'lc1', ticketRef: REF, username: 'secret-user', remark: 'secret-remark', token: 'secret-token' });
  assert.ok(!JSON.stringify([...kv.data]).includes('secret-'));
  Object.assign(metaOf(kv), { dob: 'secret-dob' });
  await kv.put(`followup:${mytDay(Date.now())}:lc1:DAMAGED`, '1');
  const { body } = await read(env, kv);
  assert.deepEqual([body.followUps.length, body.followUpsIncomplete], [1, true]);
  assert.ok(!JSON.stringify(body).includes('secret-'));
});

test('maintenance leaves follow-up records to their expiry and still reaches old logs after many of them', async (t) => {
  const { maintain } = await import('../scripts/qa-maintenance.mjs');
  const env = { ...exportWorld(t), LARK_TABLE_BONUS_CLAIM_LOG: 'claims', UNKNOWN_TICKS: fakeKv() };
  const kv = env.UNKNOWN_TICKS;
  for (let i = 0; i < 300; i += 1) await putFollowUp(kv, { threadId: `M${i}`, account: 'lc1', ticketRef: REF });
  await kv.put('t:OLD:a', '1', { metadata: { at: Date.now() - RETENTION_MS - 1000 } });
  const fetcher = async (url, options) => { const r = await retention({ httpMethod: 'POST', headers: options.headers, env, body: options.body }); return { ok: r.statusCode === 200, status: r.statusCode, json: async () => JSON.parse(r.body) }; };
  const done = await maintain({ origin: 'http://localhost', key: 'fake-admin', apply: true, fetcher, maxPages: 4, pause: async () => {} });
  assert.equal(done.counts.kv, 1);
  assert.equal(keys(kv).length, 300);
});
