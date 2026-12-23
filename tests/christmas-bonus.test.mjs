import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initEnv } from '../functions/_lib/lark.js';
import { handler } from '../functions/lark-search.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

test('Christmas Bonus is recorded under the existing Christmas Promotion inquiry', () => {
  assert.match(app, /christmas: "Christmas Promotion"/);
});

for (const table of ['christmas', undefined]) {
  test(`lookup with the Christmas table ${table ? 'set: finds the player row by Username/UID' : 'unset: no Lark call, no warning'}`, async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    initEnv({ LARK_APP_ID: `xmas-fake-${table}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: 'fake-base', LARK_TABLE_CUSTOMER_APPROACHING: 'cases',
      ...Object.fromEntries(['PNL', 'REDEEM_CODE', 'GRACE_PERIOD', 'TOP_PNL_NIGHT', 'LTV_DAY', 'RISK_PLAYER', 'SPECIAL_RELOAD', 'VIP_BOOSTER', 'TELEGRAM28', 'MOONCAKE', 'VS96_FEEDBACK'].map((key) => ['LARK_TABLE_' + key, 'other'])),
      LARK_TABLE_CHRISTMAS: table });
    const searches = [];
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url.includes('tenant_access_token')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake', expire: 3600 }));
      assert.ok(!url.includes('/tables/undefined/'), 'an unset table is never searched');
      const isChristmas = url.includes('/tables/christmas/');
      if (isChristmas) searches.push(options.body);
      const items = isChristmas ? [{ record_id: 'x1', fields: { 'Username/UID': 'fake-user', Brand: 'PP', Status: 'XMAS-88', 'Time of Inspection': Date.now() - 60000 } }] : [];
      return new Response(JSON.stringify({ code: 0, data: { items } }));
    };
    const body = JSON.parse((await handler({ body: JSON.stringify({ username: 'fake-user', brand: 'PP', preview: true }) })).body);
    assert.deepEqual(body.lookupWarnings, []);
    assert.deepEqual(body.row.christmas, table ? { recordId: 'x1', status: 'XMAS-88' } : null);
    assert.equal(searches.length, table ? 1 : 0);
    if (table) assert.match(searches[0], /Username\/UID/);
  });
}
