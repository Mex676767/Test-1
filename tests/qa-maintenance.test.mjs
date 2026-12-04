import test from 'node:test';
import assert from 'node:assert/strict';
import { maintain } from '../scripts/qa-maintenance.mjs';

test('maintenance is dry-run by default and only continues unfinished cursors', async () => {
  const calls = [];
  const output = await maintain({ origin: 'https://app.invalid', key: 'fake', pause: async () => {}, fetcher: async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true, eligible: { cases: 1 }, warnings: [], next: calls.length === 1 ? { cases: 'next', claims: null } : {} }) };
  } });
  assert.equal(calls.length, 2); assert.equal(calls[0].body.apply, false);
  assert.deepEqual(calls[1].body.scopes, ['cases']);
  assert.equal(calls[1].body.cursor.cases, 'next'); assert.equal(output.counts.cases, 2);
});

test('maintenance refuses missing configuration and stops on warnings without leaking credentials', async () => {
  await assert.rejects(maintain({}), /required/);
  await assert.rejects(maintain({ origin: 'https://app.invalid', key: 'never-print-this', fetcher: async () => ({ ok: true, json: async () => ({ ok: true, eligible: {}, warnings: ['configuration missing'] }) }) }), error => !error.message.includes('never-print-this') && /review/.test(error.message));
});
