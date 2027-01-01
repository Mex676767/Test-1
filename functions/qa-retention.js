import { timingSafeEqual } from 'node:crypto';
import { adapt } from './_lib/adapt.js';
import { RETENTION_MS, RETENTION_DAYS, saveCaseContext } from './_lib/case-context.js';
import { isTrainingWrite, isTrainingRecord } from './_lib/training.js';
import { persistClaimHistory } from './_lib/claim-history.js';
import { IMAGE_KEY } from './_lib/ticket-images.js';

// Listed one prefix at a time: the store also holds exclusion records (excl:, exclref:) and ticket follow-ups
// (followup:, followupref:) that expire by themselves, and
// walking through those could use up the maintenance run's page budget before the keys below are reached.
const LOG_PREFIXES = ['t:', 'claim:', 'blast-audit:', 'qa-ticket-link:', 'qa-claim-warning:', 'qa-claim-pending:'];
// Page sizes. A preview only counts, so it reads the largest pages the stores give and a whole run fits the runner's
// page budget. Applying keeps the writes of one request bounded: every Lark row costs a re-read and a delete, and every
// receipt (qa-ticket-link:, qa-claim-pending:) is read back, so those stay at 100; other keys are deleted only once
// past retention, which their own expiry nearly always does first.
const RECEIPT_PREFIXES = ['qa-ticket-link:', 'qa-claim-pending:'];
const kvPageSize = (prefix, apply) => (!apply ? 1000 : RECEIPT_PREFIXES.includes(prefix) ? 100 : 500);
async function nextLogPage(kv, cursor, apply = true) {
  const at = /^(\d+)\|([\s\S]*)$/.exec(String(cursor || ''));
  let index = at ? Number(at[1]) : 0;
  let inner = at ? at[2] : '';
  let keys = [];
  while (index < LOG_PREFIXES.length && !keys.length) {
    const page = await kv.list({ prefix: LOG_PREFIXES[index], limit: kvPageSize(LOG_PREFIXES[index], apply), ...(inner ? { cursor: inner } : {}) });
    keys = page.keys;
    if (!page.list_complete && page.cursor) inner = page.cursor;
    else { index++; inner = ''; }
  }
  return { keys, next: index < LOG_PREFIXES.length ? `${index}|${inner}` : null };
}

const reply = (statusCode, body) => ({ statusCode, headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
function authorized(event) {
  const key = event.env?.SCAN_KEY;
  const value = Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'x-scan-key')?.[1];
  if (!key || typeof value !== 'string') return false;
  const a = Buffer.from(key), b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Explicit admin maintenance operation. Never called by GET /qa-export or agent polling.
// Invoked by the daily scheduled run of scripts/qa-maintenance.mjs (.github/workflows/retention-cleanup.yml).
export async function handler(event) {
  if (!authorized(event)) return reply(401, { ok: false, error: 'Unauthorized' });
  if (event.httpMethod !== 'POST') return reply(405, { ok: false, error: 'Method not allowed' });
  const env = event.env;
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (_) { return reply(400, { ok: false, error: 'Invalid JSON' }); }
  const apply = body.apply === true;
  const scopes = body.scopes || ['cases', 'claims', 'logs', 'blast', 'images'];
  if (!Array.isArray(scopes) || scopes.some(s => !['cases', 'claims', 'logs', 'blast', 'images'].includes(s))) return reply(400, { ok: false, error: 'Invalid maintenance scopes' });
  const now = Date.now();
  const cutoff = now - RETENTION_MS;
  // claims stays 0: the Bonus Claim Log is kept for good (owner decision, 29/12/2026). cases stays 0 too: only the clean-up
  // Worker (cleanup-server/) deletes rows of Customer Approaching, after it has copied and proven each one. Both scopes are
  // still accepted, and do nothing.
  const deleted = { cases: 0, claims: 0, kv: 0 };
  const eligible = { cases: 0, claims: 0, kv: 0 };
  const warnings = [];
  const next = {};
  try {
    const stores = [['logs', env.UNKNOWN_TICKS], ['blast', env.BLAST_AUDIT]];
    for (const [name, kv] of stores) {
      if (!scopes.includes(name)) continue;
      if (!kv || (name === 'blast' && kv === env.UNKNOWN_TICKS)) continue;
      const page = await nextLogPage(kv, body.cursor?.[name], apply);
      next[name] = page.next;
      for (const key of page.keys) {
        if (!LOG_PREFIXES.some(prefix => key.name.startsWith(prefix))) continue;
        if (isTrainingWrite(key.metadata) || isTrainingRecord(key.metadata?.caRecordId)) continue;
        const at = Number(key.metadata?.createdAt || key.metadata?.at);
        if (at > 0 && at <= cutoff) {
          eligible.kv++;
          if (apply) { await kv.delete(key.name); deleted.kv++; }
          continue;
        }
        if (apply && key.name.startsWith('qa-claim-pending:')) {
          try {
            const pending = JSON.parse(await kv.get(key.name) || 'null');
            if (pending && !pending.done && !isTrainingWrite(pending.body) && !isTrainingRecord(pending.body?.caRecordId)) {
              warnings.push(...await persistClaimHistory(env, { ...pending.body, claim: pending.claims?.[0] }));
            }
          } catch (_) { warnings.push('A pending claim still needs reconciliation.'); }
        }
        if (apply && key.name.startsWith('qa-ticket-link:')) {
          try {
            const pending = JSON.parse(await kv.get(key.name) || 'null');
            if (!pending || isTrainingWrite(pending)) continue;
            if (Number(pending.createdAt) <= cutoff) { await kv.delete(key.name); continue; }
            const result = await saveCaseContext(pending, { ticketLine: pending.ticketLine });
            // Keep the receipt until expiry: reconciliation repairs concurrent append races too.
            warnings.push(...result);
          } catch (_) { warnings.push('A pending ticket link still needs reconciliation.'); }
        }
      }
    }
    if (scopes.includes('images') && env.TICKET_IMAGES) {
      const page = await env.TICKET_IMAGES.list({ prefix: 'tickets/', limit: apply ? 100 : 1000, ...(body.cursor?.images ? { cursor: body.cursor.images } : {}) });
      next.images = page.truncated ? page.cursor : null;
      eligible.images = 0; deleted.images = 0;
      for (const object of page.objects) {
        if (!IMAGE_KEY.test(object.key)) continue;
        if (new Date(object.uploaded).getTime() > cutoff || !Number.isFinite(new Date(object.uploaded).getTime())) continue;
        eligible.images++;
        if (apply) { await env.TICKET_IMAGES.delete(object.key); deleted.images++; }
      }
    }
    return reply(200, { ok: true, dryRun: !apply, eligible, deleted, next, warnings, retentionDays: RETENTION_DAYS });
  } catch (_) { return reply(503, { ok: false, eligible, deleted, warnings: [...warnings, 'Maintenance stopped; retry after checking configuration.'], next }); }
}
export const onRequest = adapt(handler);
