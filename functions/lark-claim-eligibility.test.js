import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv } from './_lib/lark.js';
import { handler } from './lark-claim.js';

test('unknown source names never read or write a bonus table', async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw Error('must not access network'); };
  t.after(() => { globalThis.fetch = original; });
  for (const source of ['constructor', '__proto__', 'unknown']) {
    assert.equal((await handler({ body: JSON.stringify({ source, recordId: 'fake' }) })).statusCode, 400);
  }
});

for (const source of ['telegram28', 'redeemCode', 'specialReload', 'christmas']) {
  test(`${source}: reread current status/expiry before writing, with no writes on rejection`, async t => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    initEnv({ LARK_APP_ID: `claim-fake-${source}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: 'fake',
      LARK_TABLE_TELEGRAM28: 'telegram28', LARK_TABLE_REDEEM_CODE: 'redeemCode', LARK_TABLE_SPECIAL_RELOAD: 'specialReload', LARK_TABLE_CHRISTMAS: 'christmas' });
    let fields, readFailure = false;
    const calls = [];
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url.includes('tenant_access_token')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake', expire: 3600 }));
      calls.push(options.method || 'GET');
      assert.ok(url.includes(`/tables/${source}/records/fake-record`));
      if (readFailure) return new Response(JSON.stringify({ code: 999, msg: 'fake read failed' }), { status: 400 });
      return new Response(JSON.stringify({ code: 0, data: { record: { record_id: 'fake-record', fields } } }));
    };
    const call = (extra = {}) => handler({ body: JSON.stringify({ source, recordId: 'fake-record', ...extra }) });
    for (const invalid of [
      { Status: 'Eligible', Expired: 1 }, { Status: 'Pass', Expired: 'bad-date' },
      { Status: 'Pass - Failed' }, { Status: 'Fail' }, { Status: 'Claimed' },
      { Status: 'Expired' }, { Status: 'Not eligible' }, {},
      { Status: 'Eligible', 'Time of Inspection': Date.now() + 86400000 },
    ]) {
      fields = invalid; calls.length = 0;
      const response = await call();
      assert.equal(response.statusCode, 409, JSON.stringify(invalid));
      assert.deepEqual(calls, ['GET']);
    }
    for (const [row, reason] of [
      [{ Status: 'Claimed' }, /already claimed/], [{ Status: 'Fail' }, /status in Lark is now "Fail"/], [{}, /now blank/],
      [{ Status: 'Pass', Expired: Date.parse('2026-01-02T15:30:00+08:00') }, /expired on 2026-01-02 15:30/],
      [{ Status: 'Pass', Expired: 'bad-date' }, /date in Lark is not valid/],
    ]) {
      fields = row;
      assert.match(JSON.parse((await call()).body).error, reason);
    }
    fields = { Status: 'Pass', 'Expired date': 1 };
    assert.match(JSON.parse((await call()).body).error, /could not be read \(Lark sent 1\)/);
    const dayCount = (ms) => (ms + 8 * 3600000) / 86400000 + 25569;
    fields = { Status: 'Pass', 'Expired date': dayCount(Date.now() - 3600000) }; calls.length = 0;
    assert.match(JSON.parse((await call()).body).error, /This bonus expired on 20/);
    assert.deepEqual(calls, ['GET'], 'a really expired bonus is still refused');
    for (const expiry of [undefined, Date.now() + 86400000, dayCount(Date.now() + 3600000)]) {
      fields = { Status: source === 'redeemCode' || source === 'christmas' ? 'SUNNY-88' : 'Eligible', Expired: expiry };
      calls.length = 0;
      assert.equal(JSON.parse((await call()).body).ok, true);
      assert.deepEqual(calls, ['GET', 'PUT']);
    }
    // Claim, unclaim, claim again in the same chat: the row already says Claimed.
    fields = { Status: 'Claimed' }; calls.length = 0;
    assert.equal(JSON.parse((await call({ reclaim: true })).body).ok, true);
    assert.deepEqual(calls, ['GET', 'PUT']);
    for (const invalid of [{ Status: 'Claimed', Expired: 1 }, { Status: 'Failed' }, { Status: 'Expired' }]) {
      fields = invalid; calls.length = 0;
      assert.equal((await call({ reclaim: true })).statusCode, 409, JSON.stringify(invalid));
      assert.deepEqual(calls, ['GET']);
    }
    readFailure = true; calls.length = 0;
    assert.equal(JSON.parse((await call()).body).ok, false);
    assert.deepEqual(calls, ['GET']);
  });
}
