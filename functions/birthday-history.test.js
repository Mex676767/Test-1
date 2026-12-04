import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { BF, birthdayClaimHistoryFrom, readBirthdayClaimHistory, requireBirthdayHistoryFields } from './_lib/birthday.js';
import { initEnv } from './_lib/lark.js';
import { handler } from './birthday-bonus.js';
import { handler as lookup } from './lark-search.js';

const at = text => Date.parse(`${text}+08:00`);
const now = at('2027-01-01T00:00:00');
const row = (time, claimed = 1, username = 'fakeplayer', brand = 'PP') => ({ record_id: 'recFakeBirthday', fields: {
  [BF.username]: username, [BF.brand]: brand, [BF.inspected]: time, [BF.claimed]: claimed,
} });
const check = rows => birthdayClaimHistoryFrom(rows, 'fakeplayer', 'PP', now);

test('birthday source requires matching player, brand and Claimed=1, including Lark wrappers', () => {
  for (const value of [1, '1', true, [1], { value: [1] }]) assert.equal(check([row(now, value)]).claimed, true);
  for (const value of [0, '0', false, null, undefined, '']) assert.equal(check([row(now, value === undefined ? null : value)]).claimed, false);
  assert.equal(check([row(now, 1, 'other'), row(now, 1, 'fakeplayer', 'OTHER')]).claimed, false);
  assert.equal(check([row(now, 1, 'FAKEPLAYER', 'pp')]).claimed, true);
});

test('birthday source uses Malaysia year and keeps the three-day New Year protection', () => {
  assert.equal(check([row(at('2026-12-31T20:00:00'))]).claimed, true);
  assert.equal(check([row(at('2026-12-29T00:00:00'))]).claimed, false, 'exactly three days expires');
  assert.equal(check([row(at('2026-01-01T00:00:00'))]).claimed, false);
  assert.equal(check([row(now)]).claimed, true, 'Malaysia new year starts before UTC new year');
  assert.equal(birthdayClaimHistoryFrom([row(now)], 'fakeplayer', 'PP', at('2027-12-04T12:00:00')).claimed, true, 'claim older than retention remains blocked');
});

test('missing or invalid inspection on a claimed row blocks verification; unclaimed checks do not', () => {
  assert.deepEqual(check([row(null)]), { claimed: false, unavailable: true });
  assert.deepEqual(check([{ ...row(null), created_time: now }]), { claimed: false, unavailable: true });
  assert.deepEqual(check([row(null, 0)]), { claimed: false, unavailable: false });
  assert.throws(() => requireBirthdayHistoryFields([]), /Time of Inspection/);
  assert.throws(() => requireBirthdayHistoryFields([{ field_name: BF.inspected }]), /Claimed/);
});

test('fake birthday reads block duplicates before writes and allow unclaimed amount checks; training stays isolated', async () => {
  initEnv({ LARK_APP_ID: 'fake-app', LARK_APP_SECRET: 'fake-secret', LARK_BASE_APP_TOKEN: 'fake-base', LARK_TABLE_BIRTHDAY: 'fake-birthday' });
  const original = globalThis.fetch;
  let rows = [row(Date.now())];
  const calls = [];
  const json = data => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    calls.push(path);
    if (path.includes('tenant_access_token')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake-token', expire: 3600 }));
    if (path.includes('/fields')) return json({ items: [BF.inspected, BF.claimed].map(field_name => ({ field_name, type: 2 })), has_more: false });
    if (path.includes('/records/search')) return json({ items: rows, has_more: false });
    if (path.endsWith('/records/recFakeBirthday') && (!options.method || options.method === 'GET')) return json({ record: { fields: { [BF.amount]: 120 } } });
    throw new Error('Unexpected fake request (writes forbidden)');
  };
  const request = username => {
    const formData = new FormData();
    formData.set('username', username); formData.set('brand', 'PP');
    return handler({ httpMethod: 'POST', formData });
  };
  try {
    assert.equal((await readBirthdayClaimHistory('fakeplayer', 'PP')).claimed, true, 'no CA history required');
    const duplicate = await request('fakeplayer');
    assert.equal(duplicate.statusCode, 409);
    assert.equal(JSON.parse(duplicate.body).alreadyClaimed, true);
    rows = [row(Date.now(), 0)];
    assert.equal(JSON.parse((await request('fakeplayer')).body).amount, 120);
    rows = [row(null)];
    assert.equal((await request('fakeplayer')).statusCode, 503);
    const count = calls.length;
    assert.equal(JSON.parse((await request('edwintest')).body).training, true);
    const training = await handler({ httpMethod: 'POST', body: JSON.stringify({ action: 'approve', recordId: 'rectrainingbirthday', username: 'edwintest', atl: 'Fake ATL' }) });
    assert.equal(JSON.parse(training.body).training, true);
    assert.equal(calls.length, count, 'training never reads or writes Lark');
  } finally { globalThis.fetch = original; }
});

test('lookup uses Birthday history even with no CA rows, without creating a row in preview', async () => {
  initEnv({ LARK_APP_ID: 'fake-app', LARK_APP_SECRET: 'fake-secret', LARK_BASE_APP_TOKEN: 'fake-base', LARK_TABLE_BIRTHDAY: 'fake-history-lookup', LARK_TABLE_CUSTOMER_APPROACHING: 'fake-empty-ca' });
  const original = globalThis.fetch;
  let inspected = Date.now();
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    const data = path.includes('/fields') ? { items: [BF.inspected, BF.claimed].map(field_name => ({ field_name })) }
      : path.includes('fake-history-lookup') ? { items: [row(inspected)], has_more: false }
      : { items: [], has_more: false };
    assert.ok(!options.method || options.method === 'GET' || path.includes('/search') || path.includes('tenant_access_token'), 'no writes');
    return new Response(JSON.stringify({ code: 0, data, tenant_access_token: 'fake-token', expire: 3600 }));
  };
  try {
    const response = await lookup({ body: JSON.stringify({ username: 'fakeplayer', brand: 'PP', preview: true }), env: {} });
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.row.birthdayGivenThisYear, true);
    assert.equal(body.row.birthdayHistoryUnavailable, false);
    assert.equal(body.caRecordId, null);
    inspected = null;
    const unavailable = JSON.parse((await lookup({ body: JSON.stringify({ username: 'fakeplayer', brand: 'PP', preview: true }), env: {} })).body);
    assert.equal(unavailable.row.birthdayHistoryUnavailable, true);
  } finally { globalThis.fetch = original; }
});

test('widget rejects stale positive amounts when history is unavailable, claimed, or check failed', () => {
  const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fn = source.match(/function birthdayReady\(s\) \{[\s\S]*?\n\}/)[0];
  const ready = vm.runInNewContext(`${fn}; birthdayReady`, { birthdayGivenThisYear: s => !!s.matchedRow?.birthdayGivenThisYear });
  const state = { matchedRow: {}, birthdayCheck: { picture: true, amount: 120 } };
  assert.equal(ready(state), true);
  for (const flags of [{ birthdayGivenThisYear: true }, { birthdayHistoryUnavailable: true }]) assert.equal(ready({ ...state, matchedRow: flags }), false);
  assert.equal(ready({ ...state, birthdayCheck: { ...state.birthdayCheck, error: 'Check failed' } }), false);
});
