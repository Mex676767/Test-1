import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv, expiryEpoch, bonusDatesEligible } from './_lib/lark.js';
import { clearBonusConfigCache } from './_lib/bonus-config.js';
import { handler } from './lark-search.js';

const sources = {
  topPnl: ['LARK_TABLE_TOP_PNL_NIGHT', 'SW Check'],
  ltvTest: ['LARK_TABLE_LTV_DAY', 'SW Checker'],
  gracePeriod: ['LARK_TABLE_GRACE_PERIOD', 'SW Check'],
  riskPlayer: ['LARK_TABLE_RISK_PLAYER', 'Status'],
  vipBooster: ['LARK_TABLE_VIP_BOOSTER', 'Status'],
  specialReload: ['LARK_TABLE_SPECIAL_RELOAD', 'Status'],
  telegram28: ['LARK_TABLE_TELEGRAM28', 'Status'],
  redeemCode: ['LARK_TABLE_REDEEM_CODE', 'Status'],
  christmas: ['LARK_TABLE_CHRISTMAS', 'Status'],
  mooncake: ['LARK_TABLE_MOONCAKE', 'Status'],
  vs96Feedback: ['LARK_TABLE_VS96_FEEDBACK', 'Status'],
  'custom-bonus': ['CUSTOM_TABLE', 'Offer'],
};
const aliases = ['Expired', 'Expried', 'Date Expired', 'Expiry Date', 'Expiration Date'];

const oldestExpiry = { 'no-expiry': () => null, 'all-expired': now => now - 1, 'oldest-expired': now => now - 1, 'unreadable-expiry': () => 'not-a-date' };
for (const scenario of ['oldest-active', 'oldest-expired', 'all-expired', 'no-expiry', 'unreadable-expiry', 'status-rejected', 'only-future']) {
  test(`every bonus source: ${scenario}, including projection, pagination and read-only behavior`, async t => {
    const now = Date.parse('2026-12-11T12:00:00+08:00');
    const originalNow = Date.now, originalFetch = globalThis.fetch;
    Date.now = () => now;
    t.after(() => { Date.now = originalNow; globalThis.fetch = originalFetch; clearBonusConfigCache(); });
    clearBonusConfigCache();
    initEnv({ LARK_APP_ID: 'expiry-fake-app', LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: 'fake-base',
      LARK_TABLE_CUSTOMER_APPROACHING: 'cases', LARK_TABLE_BONUS_CONFIG: 'config',
      ...Object.fromEntries(Object.entries(sources).map(([key, [env]]) => [env, key])),
    });
    const reads = new Map();
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      const response = data => new Response(JSON.stringify({ code: 0, data }));
      if (url.pathname.includes('tenant_access_token')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake', expire: 3600 }));
      assert.ok(!['PUT', 'DELETE'].includes(options.method), 'no mutations');
      assert.ok(options.method !== 'POST' || url.pathname.endsWith('/records/search'), 'POST is read-only search');
      const table = url.pathname.match(/\/tables\/([^/]+)/)?.[1];
      if (table === 'config') return response({ items: [{ record_id: 'config1', fields: {
        Key: 'custom-bonus', Label: 'Custom', Active: true, 'Source Table ID': 'custom-bonus',
        'Display Field': 'Offer', 'Date Field': 'Inspection', Inquiry: 'Custom',
      } }] });
      if (!sources[table]) return response({ items: [] });
      const body = JSON.parse(options.body);
      assert.equal(body.field_names, undefined, 'expiry columns cannot be omitted by projection');
      reads.set(table, (reads.get(table) || 0) + 1);
      const field = sources[table][1];
      const dateField = table === 'riskPlayer' ? 'Date' : table === 'custom-bonus' ? 'Inspection' : 'Time of Inspection';
      const expiryField = aliases[Object.keys(sources).indexOf(table) % aliases.length];
      const row = (id, daysOld, expiry, status = 'Pass RM18') => ({
        record_id: `${table}-${id}`, created_time: now - (10 - daysOld) * 86400000,
        fields: { [field]: status, [dateField]: { value: [now - daysOld * 86400000] },
          ...(expiry === null ? {} : { [expiryField]: expiry }) },
      });
      if (!url.searchParams.get('page_token')) return response({ items: [
        ...(scenario === 'only-future' ? [] : [row('newer', 1, scenario === 'all-expired' ? now - 1 : now + 86400000, 'Pass RM88')]),
        row('future', -1, now + 86400000, 'Pass RM666'),
        row('claimed', 7, now + 86400000, 'Claimed'),
        ...['Fail', 'Failed', 'Expired', 'Not eligible', 'Pass - Failed', 'Pass - Expired', 'No bonus'].map((status, i) => row(`negative-${i}`, 8, now + 86400000, status)),
      ], has_more: true, page_token: 'page2' });
      return response({ items: [row('oldest', 3, (oldestExpiry[scenario] || (at => at + 3600000))(now),
        ['status-rejected', 'only-future'].includes(scenario) ? 'Pass - Failed' : 'Pass RM18')] });
    };
    const result = await handler({ body: JSON.stringify({ username: 'fake-user', brand: 'PP', preview: true }) });
    assert.equal(result.statusCode, 200, result.body);
    const body = JSON.parse(result.body);
    assert.deepEqual(body.lookupWarnings, []);
    if (scenario === 'oldest-expired') {
      assert.deepEqual([body.row.graceExpiryMs, body.row.riskExpiryMs], [now + 86400000, now + 86400000], 'the date on the card is the chosen row\'s own');
    }
    for (const key of Object.keys(sources)) {
      // The status decides: neither a row's age nor its expiry date hides it. Only a future inspection date does.
      // Among several, one that is known not to have expired goes first; an unreadable expiry date does not count as that.
      const expected = scenario === 'only-future' ? null
        : ['status-rejected', 'oldest-expired', 'unreadable-expiry'].includes(scenario) ? 'newer' : 'oldest';
      assert.equal(reads.get(key), 2, `${key}: all pages read`);
      if (['specialReload', 'telegram28', 'redeemCode', 'christmas'].includes(key)) {
        assert.equal(body.row[key]?.recordId ?? null, expected && `${key}-${expected}`, key);
      } else {
        assert.equal(body.row[key], !expected ? '' : key === 'vipBooster' ? 'Eligible' : expected === 'newer' ? 'Pass RM88' : 'Pass RM18', key);
      }
    }
  });
}

test('expiry dates use Malaysia time and accept existing wrapped/typo columns', () => {
  const expected = Date.parse('2026-12-11T23:59:00+08:00');
  for (const name of aliases) {
    for (const value of [expected, String(expected), [expected], { value: [expected] }, { text: '2026-12-11 23:59' }]) {
      assert.equal(expiryEpoch({ [name]: value }), expected);
    }
  }
});

test('a formula expiry sent as a day count is read as the Malaysia date it shows in Lark', () => {
  const end = Date.parse('2026-12-11T23:59:00+08:00');
  const serial = 46367 + (23 * 60 + 59) / 1440;
  for (const value of [serial, String(serial), [serial], { value: [serial] }, { type: 5, value: [serial] }]) {
    assert.equal(expiryEpoch({ 'Expired date': value }), end);
    assert.equal(bonusDatesEligible({ 'Expired date': value }, undefined, end - 1), true, 'claimable until it expires');
    assert.equal(bonusDatesEligible({ 'Expired date': value }, undefined, end), false, 'not after');
  }
  assert.equal(expiryEpoch({ 'Expired date': 46367 }), Date.parse('2026-12-11T23:59:59.999+08:00'), 'no time: through that day');
});

test('date-only and ISO expiry are parsed in Malaysia; invalid dates fail closed, empty dates remain optional', () => {
  const now = Date.parse('2026-12-11T12:00:00+08:00');
  assert.equal(expiryEpoch({ Expired: '2026-12-10' }), Date.parse('2026-12-10T23:59:59.999+08:00'), 'a date with no time lasts through that day');
  assert.equal(expiryEpoch({ Expired: Date.parse('2026-12-11T00:00:00+08:00') }), Date.parse('2026-12-11T23:59:59.999+08:00'));
  assert.equal(bonusDatesEligible({ Expired: true }, undefined, now), false);
  assert.equal(bonusDatesEligible({ Expired: false }, undefined, now), true);
  assert.equal(expiryEpoch({ Expired: '2026-12-11T23:59:00' }), Date.parse('2026-12-11T23:59:00+08:00'));
  for (const expiry of ['2026-12-10', '2026-12-11 11:59', '2026-02-30', 'bad-date', { text: 'bad-date' }]) {
    assert.equal(bonusDatesEligible({ Expired: expiry }, undefined, now), false);
  }
  for (const expiry of [undefined, null, '', ' ', [], { value: [] }, '2026-12-11', '2026-12-12', '2026-12-11T23:59:00']) {
    assert.equal(bonusDatesEligible({ Expired: expiry }, undefined, now), true);
  }
});
