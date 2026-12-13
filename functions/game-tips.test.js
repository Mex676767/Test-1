import test from 'node:test';
import assert from 'node:assert/strict';
import { handler } from './game-tips.js';
import { applyChange, GAME_TIPS_KEY, nextMytDay } from './_lib/game-tips.js';

function fakeKv() {
  const store = new Map();
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } };
}
const call = async (kv, method, body) => {
  const res = await handler({ httpMethod: method, body: body ? JSON.stringify(body) : '', env: kv ? { UNKNOWN_TICKS: kv } : {} });
  return { status: res.statusCode, data: JSON.parse(res.body) };
};
const ADD = { action: 'add', brand: 'TC', name: 'Super Bingo', provider: 'jl', type: 'a', familiar: true };

test('GET returns an empty list before anything is added', async () => {
  const { status, data } = await call(fakeKv(), 'GET');
  assert.equal(status, 200);
  assert.deepEqual([data.games, data.providers], [[], {}]);
});

test('GET without the KV binding still answers', async () => {
  const { status, data } = await call(null, 'GET');
  assert.equal(status, 200);
  assert.equal(data.notConfigured, true);
});

test('a new game is saved and joins from the next Malaysia day', async () => {
  const kv = fakeKv();
  const { status, data } = await call(kv, 'POST', ADD);
  assert.equal(status, 200);
  assert.equal(data.games.length, 1);
  assert.deepEqual({ ...data.games[0], addedAt: undefined, from: undefined }, { brand: 'TC', name: 'Super Bingo', provider: 'JL', type: 'A', familiar: true, addedAt: undefined, from: undefined });
  assert.equal(data.games[0].from, nextMytDay(Date.parse(data.games[0].addedAt)));
  assert.equal(JSON.parse(kv.store.get(GAME_TIPS_KEY)).games[0].name, 'Super Bingo');
});

test('the next Malaysia day follows UTC+8', () => {
  assert.equal(nextMytDay(Date.parse('2026-12-13T15:59:00Z')), '2026-12-14');
  assert.equal(nextMytDay(Date.parse('2026-12-13T16:00:00Z')), '2026-12-15');
});

test('a game is not added twice for the same brand, but may be added for the other', async () => {
  const kv = fakeKv();
  await call(kv, 'POST', ADD);
  const again = await call(kv, 'POST', { ...ADD, name: 'super bingo' });
  assert.equal(again.status, 400);
  assert.equal((await call(kv, 'POST', { ...ADD, brand: 'zyra' })).status, 200);
});

test('bad input is refused and nothing is saved', async () => {
  const kv = fakeKv();
  for (const bad of [{ brand: 'XX' }, { name: '' }, { name: '<script>' }, { provider: '' }, { type: 'Q' }]) {
    const { status } = await call(kv, 'POST', { ...ADD, ...bad });
    assert.equal(status, 400, JSON.stringify(bad));
  }
  assert.equal((await call(kv, 'POST', { action: 'nope' })).status, 400);
  assert.equal(kv.store.size, 0);
});

test('a game can be removed, and a provider name set', async () => {
  const kv = fakeKv();
  await call(kv, 'POST', ADD);
  const removed = await call(kv, 'POST', { action: 'remove', brand: 'TC', name: 'Super Bingo' });
  assert.deepEqual(removed.data.games, []);
  assert.equal((await call(kv, 'POST', { action: 'remove', brand: 'TC', name: 'Super Bingo' })).status, 400);
  const prov = await call(kv, 'POST', { action: 'provider', code: 'aa', name: 'Advant Play' });
  assert.deepEqual(prov.data.providers, { AA: 'Advant Play' });
  assert.equal((await call(kv, 'POST', { action: 'provider', code: 'TOO-LONG-1', name: 'X' })).status, 400);
});

test('only the listed fields are stored', () => {
  const next = applyChange({ games: [], providers: {} }, { ...ADD, username: 'player1', chatId: 'C1' }, Date.parse('2026-12-13T02:00:00Z'));
  assert.deepEqual(Object.keys(next.games[0]).sort(), ['addedAt', 'brand', 'familiar', 'from', 'name', 'provider', 'type']);
});

test('POST without the KV binding says saving is not set up', async () => {
  assert.equal((await call(null, 'POST', ADD)).status, 503);
});
