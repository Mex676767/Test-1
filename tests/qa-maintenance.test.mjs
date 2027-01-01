import test from 'node:test';
import assert from 'node:assert/strict';
import { maintain } from '../scripts/qa-maintenance.mjs';

test('maintenance is dry-run by default and only continues unfinished cursors', async () => {
  const calls = [];
  const output = await maintain({ origin: 'https://app.invalid', key: 'fake', pause: async () => {}, fetcher: async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true, eligible: { kv: 1 }, warnings: [], next: calls.length === 1 ? { logs: 'next', blast: null } : {} }) };
  } });
  assert.equal(calls.length, 2); assert.equal(calls[0].body.apply, false);
  assert.deepEqual(calls[0].body.scopes, ['logs', 'blast', 'images'], 'never the cases');
  assert.deepEqual(calls[1].body.scopes, ['logs']);
  assert.equal(calls[1].body.cursor.logs, 'next'); assert.equal(output.counts.kv, 2);
});

test('maintenance refuses missing configuration and stops on warnings without leaking credentials', async () => {
  await assert.rejects(maintain({}), /required/);
  await assert.rejects(maintain({ origin: 'https://app.invalid', key: 'never-print-this', fetcher: async () => ({ ok: true, json: async () => ({ ok: true, eligible: {}, warnings: ['configuration missing'] }) }) }), error => !error.message.includes('never-print-this') && /review/.test(error.message));
});

test('reaching the page budget is not an error: the counts so far and the unfinished scopes are returned', async () => {
  let calls = 0;
  const output = await maintain({ origin: 'https://app.invalid', key: 'fake', maxPages: 3, pause: async () => {}, fetcher: async () => {
    calls++;
    return { ok: true, json: async () => ({ ok: true, eligible: { cases: 2, kv: 5 }, warnings: [], next: { cases: null, logs: 'more' } }) };
  } });
  assert.equal(calls, 3);
  assert.deepEqual(output, { dryRun: true, counts: { cases: 6, kv: 15 }, pages: 3, unfinished: ['logs'] });
});

test('a run that finishes reports no unfinished scope, and the default budget is 300 pages', async () => {
  const done = await maintain({ origin: 'https://app.invalid', key: 'fake', apply: true, pause: async () => {}, fetcher: async () => ({ ok: true, json: async () => ({ ok: true, deleted: { claims: 4 }, warnings: [], next: {} }) }) });
  assert.deepEqual(done, { dryRun: false, counts: { claims: 4 }, pages: 1, unfinished: [] });
  let calls = 0;
  const endless = await maintain({ origin: 'https://app.invalid', key: 'fake', pause: async () => {}, fetcher: async () => { calls++; return { ok: true, json: async () => ({ ok: true, eligible: {}, warnings: [], next: { logs: 'more' } }) }; } });
  assert.deepEqual([calls, endless.pages, endless.unfinished], [300, 300, ['logs']]);
});
