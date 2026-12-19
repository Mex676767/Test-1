import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initEnv } from './_lib/lark.js';
import { RETENTION_DAYS, RETENTION_MS, RETENTION_SECONDS } from './_lib/case-context.js';
import { handler as retention, expiredRecord } from './qa-retention.js';
import { RETENTION_SECONDS as BLAST_RETENTION_SECONDS } from './blast-audit.js';
import { CLAIM_TTL_SECONDS } from './claim-log.js';
import { TICK_TTL_SECONDS } from './unknown-tick.js';

// Records are kept 90 days and a daily scheduled run deletes older ones. Fakes only: no Lark, KV, R2 or network.
const DAY = 86400000;
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('one retention period, 90 days, for Lark rows, KV logs and the Blast audit log', () => {
  assert.equal(RETENTION_DAYS, 90);
  assert.equal(RETENTION_MS, 90 * DAY);
  assert.deepEqual([RETENTION_SECONDS, BLAST_RETENTION_SECONDS, CLAIM_TTL_SECONDS, TICK_TTL_SECONDS], [7776000, 7776000, 7776000, 7776000]);
});

test('a record 46 or 89 days old is kept; one 90 days old is expired', () => {
  const now = Date.now();
  assert.deepEqual([46, 89, 90, 120].map(days => expiredRecord({ created_time: now - days * DAY }, now)), [false, false, true, true]);
});

test('the widget keeps its local case cache and follow-up list for the same 90 days', () => {
  const app = read('../app.js');
  assert.doesNotMatch(app, /45 \* 86_?400_?000/);
  assert.equal((app.match(/90 \* 86400000/g) || []).length, 3);
  assert.match(app, /const FOLLOW_UP_KEEP_MS = 90 \* 86_400_000;/);
});

const json = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
let serial = 0;
function fakeLark(t, tables) {
  const env = { LARK_APP_ID: `fake-ret${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `fake-ret-base${serial}`, LARK_TABLE_CUSTOMER_APPROACHING: 'cases', LARK_TABLE_BONUS_CLAIM_LOG: 'claims', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', SCAN_KEY: 'fake-admin' };
  initEnv(env);
  const deleted = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname.includes('tenant_access_token')) return json({ code: 0, tenant_access_token: 'fake', expire: 1000 });
    const table = url.pathname.includes('/tables/claims/') ? 'claims' : 'cases';
    if (url.pathname.endsWith('/records/search')) return json({ code: 0, data: { items: tables[table], has_more: false } });
    const id = url.pathname.split('/').at(-1);
    if (options.method === 'DELETE') { deleted.push(`${table}:${id}`); return json({ code: 0, data: { deleted: true } }); }
    if (url.pathname.includes('/records/')) return json({ code: 0, data: { record: tables[table].find(row => row.record_id === id) } });
    throw Error(`Unexpected fake request ${url.pathname}`);
  };
  t.after(() => { globalThis.fetch = original; });
  return { env, deleted };
}
const run = async (env, body) => { const r = await retention({ env, headers: { 'x-scan-key': 'fake-admin' }, httpMethod: 'POST', body: JSON.stringify(body) }); return JSON.parse(r.body); };

test('cleanup deletes only rows older than 90 days, from both Lark tables, and a preview deletes nothing', async t => {
  const now = Date.now();
  const row = (id, days, fields = {}) => ({ record_id: id, created_time: now - days * DAY, fields });
  const h = fakeLark(t, {
    cases: [row('case60', 60), row('case91', 91), row('case200', 200)],
    claims: [row('claim89', 89, { 'CA Record ID': 'case60' }), row('claim91', 91, { 'CA Record ID': 'case91', 'ATL Approved By': 'Siti' })],
  });
  const preview = await run(h.env, { scopes: ['cases', 'claims'] });
  assert.deepEqual([preview.ok, preview.dryRun, preview.retentionDays, preview.eligible.cases, preview.eligible.claims], [true, true, 90, 2, 1]);
  assert.deepEqual(h.deleted, [], 'a preview deletes nothing');
  const applied = await run(h.env, { apply: true, scopes: ['cases', 'claims'] });
  assert.deepEqual([applied.dryRun, applied.deleted.cases, applied.deleted.claims], [false, 2, 1]);
  assert.deepEqual(h.deleted, ['cases:case91', 'cases:case200', 'claims:claim91']);
});

test('the scheduled workflow: daily at 04:00 Malaysia time it deletes, a manual run previews unless apply is ticked, and the key is a secret', () => {
  const workflow = read('../.github/workflows/retention-cleanup.yml');
  assert.match(workflow, /schedule:\n\s+- cron: '0 20 \* \* \*'/, '20:00 UTC = 04:00 Asia/Kuala_Lumpur');
  assert.match(workflow, /workflow_dispatch:\n\s+inputs:\n\s+apply:[\s\S]*?type: boolean\n\s+default: false/);
  assert.match(workflow, /APPLY: \$\{\{ github\.event_name == 'schedule' \|\| inputs\.apply == true \}\}/);
  assert.match(workflow, /if \[ "\$APPLY" = "true" \]; then node scripts\/qa-maintenance\.mjs --apply; else node scripts\/qa-maintenance\.mjs; fi/);
  assert.match(workflow, /SCAN_KEY: \$\{\{ secrets\.SCAN_KEY \}\}/);
  assert.match(workflow, /QA_APP_BASE_URL: https:\/\/test-1-7wp\.pages\.dev\n/);
  assert.match(workflow, /permissions:\n\s+contents: read/);
  assert.match(workflow, /concurrency:\n\s+group: retention-cleanup\n\s+cancel-in-progress: false/);
});

test('the scheduled run asks for all five scopes', () => {
  assert.match(read('../scripts/qa-maintenance.mjs'), /let scopes = \['cases', 'claims', 'logs', 'blast', 'images'\];/);
});

test('a preview reads the largest pages (it only counts); applying keeps each request small', async t => {
  const sizes = async (apply) => {
    const h = fakeLark(t, { cases: [], claims: [] });
    const seen = { lark: [], kv: {}, images: null };
    const base = globalThis.fetch;
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/records/search')) seen.lark.push(Number(url.searchParams.get('page_size')));
      return base(input, options);
    };
    const kv = { async list({ prefix, limit }) { seen.kv[prefix] = limit; return { keys: [], list_complete: true }; } };
    const images = { async list({ limit }) { seen.images = limit; return { objects: [], truncated: false }; } };
    let cursor = {};
    // The KV scope hands out one prefix per request; follow it to the end like the runner does.
    for (let page = 0; page < 10; page++) {
      const reply = await run({ ...h.env, UNKNOWN_TICKS: kv, TICKET_IMAGES: images }, { apply, scopes: page ? ['logs'] : ['cases', 'claims', 'logs', 'images'], cursor });
      assert.equal(reply.ok, true);
      if (!reply.next.logs) break;
      cursor = { logs: reply.next.logs };
    }
    return seen;
  };
  const preview = await sizes(false);
  assert.deepEqual(preview.lark, [500, 500]);
  assert.deepEqual(preview.kv, { 't:': 1000, 'claim:': 1000, 'blast-audit:': 1000, 'qa-ticket-link:': 1000, 'qa-claim-warning:': 1000, 'qa-claim-pending:': 1000 });
  assert.equal(preview.images, 1000);
  const applied = await sizes(true);
  assert.deepEqual(applied.lark, [100, 100]);
  assert.deepEqual(applied.kv, { 't:': 500, 'claim:': 500, 'blast-audit:': 500, 'qa-ticket-link:': 100, 'qa-claim-warning:': 500, 'qa-claim-pending:': 100 });
  assert.equal(applied.images, 100);
});
