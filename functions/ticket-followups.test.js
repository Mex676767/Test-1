import test from 'node:test';
import assert from 'node:assert/strict';
import { mytDay } from './_lib/exclusions.js';
import { putFollowUp } from './_lib/followups.js';
import { handler, recentFollowUps, RECENT_MS } from './ticket-followups.js';

// Fakes only: KV is in memory.
const HOUR = 3_600_000;
function fakeKv({ failList = false, pageSize = 1000 } = {}) {
  const data = new Map();
  const lists = [];
  return {
    data, lists,
    async put(key, value, options = {}) { data.set(key, { value, metadata: options.metadata }); },
    async get(key) { return data.get(key)?.value ?? null; },
    async list({ prefix = '', cursor } = {}) {
      if (failList) throw Error('KV list failed');
      lists.push(prefix);
      const names = [...data.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = Number(cursor || 0);
      return { keys: names.slice(start, start + pageSize).map((name) => ({ name, metadata: data.get(name).metadata })), list_complete: start + pageSize >= names.length, cursor: String(start + pageSize) };
    },
  };
}
const record = (ticketRef, threadId, agent = '96 Alice', account = 'lc1') => ({ chatId: 'CHAT1', threadId, account, agent, ticketRef, ticketId: '7' });
const get = (kv) => handler({ httpMethod: 'GET', env: kv ? { UNKNOWN_TICKS: kv } : {} });

test('lists the tickets followed up in the last 24 hours, from both workspaces, and nothing older', async () => {
  const kv = fakeKv();
  const now = Date.now();
  await putFollowUp(kv, record('TK2612150001', 'T1'), now - 2 * HOUR);
  await putFollowUp(kv, record('TK2612150002', 'T2', '12 Bob', 'lc2'), now - 23 * HOUR);
  await putFollowUp(kv, record('TK2612150003', 'T3'), now - 25 * HOUR);
  await putFollowUp(kv, record('TK2612150004', 'T4'), now - 3 * 24 * HOUR);
  const res = await get(kv);
  const body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.equal(body.windowMs, RECENT_MS);
  assert.deepEqual(body.items.map((item) => [item.ref, item.agent]), [['TK2612150001', '96 Alice'], ['TK2612150002', '12 Bob']]);
  assert.equal(body.items[0].time, now - 2 * HOUR);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ['agent', 'ref', 'time'], 'no chat ids leave the server');
  assert.ok(kv.lists.every((prefix) => /^followup:\d{8}:$/.test(prefix)) && kv.lists.length <= 2, 'only the days the window touches are listed');
});

test('a ticket followed up twice shows its newest follow-up', async () => {
  const kv = fakeKv();
  const now = Date.now();
  await putFollowUp(kv, record('TK2612150001', 'T1', '96 Alice'), now - 20 * HOUR);
  await putFollowUp(kv, record('TK2612150001', 'T2', '12 Bob'), now - 1 * HOUR);
  const items = await recentFollowUps(kv, now);
  assert.deepEqual(items, [{ ref: 'TK2612150001', time: now - HOUR, agent: '12 Bob' }]);
});

test('the window follows the Malaysia-day keys across midnight and reads every page of a day', async () => {
  const kv = fakeKv({ pageSize: 2 });
  // 00:30 Malaysia time: the window reaches back into the previous Malaysia day.
  const now = Date.UTC(2026, 11, 15, 16, 30);
  for (let n = 1; n <= 5; n += 1) await putFollowUp(kv, record(`TK261215000${n}`, `T${n}`), now - n * 4 * HOUR);
  assert.notEqual(mytDay(now), mytDay(now - 4 * HOUR));
  const items = await recentFollowUps(kv, now);
  assert.deepEqual(items.map((item) => item.ref), ['TK2612150001', 'TK2612150002', 'TK2612150003', 'TK2612150004', 'TK2612150005']);
});

test('records that are not follow-ups are left out; a failed read or a missing store never breaks the ticket list', async () => {
  const kv = fakeKv();
  const now = Date.now();
  await kv.put(`followup:${mytDay(now)}:lc1:broken`, '1', { metadata: { account: 'lc1', ticketRef: 'not-a-ticket', time: now } });
  await kv.put(`followup:${mytDay(now)}:lc1:future`, '1', { metadata: { account: 'lc1', ticketRef: 'TK2612150009', time: now + HOUR } });
  assert.deepEqual(await recentFollowUps(kv, now), []);
  assert.deepEqual(JSON.parse((await get(null)).body), { ok: true, items: [], windowMs: RECENT_MS });
  const failed = await get(fakeKv({ failList: true }));
  assert.equal(failed.statusCode, 200);
  assert.equal(JSON.parse(failed.body).ok, false);
  assert.equal((await handler({ httpMethod: 'POST', env: { UNKNOWN_TICKS: kv } })).statusCode, 405);
});
