// The clean-up Worker ("rtn-case-cleanup", cleanup-server/): it deletes old rows of Customer Approaching that are proven to be
// saved, and keeps a copy of each. The lists that go back in time also read these copies. Not set up (CLEANUP_SERVER_URL,
// CLEANUP_SECRET) = off: nothing was deleted, so the table has all.
import { claimAddress as address } from './claim-server.js';

const secret = (env) => String(env?.CLEANUP_SECRET || '').trim();
export const cleanupServerOn = (env) => Boolean(address(env?.CLEANUP_SERVER_URL) && secret(env));
// A list goes on with the copies when the table is finished: its cursor then begins with this.
const COPIES = 'copy:';
export const copiesCursor = (cursor) => (String(cursor || '').startsWith(COPIES) ? String(cursor).slice(COPIES.length) : null);
export const nextCopies = (cursor = '') => `${COPIES}${cursor}`;

// Null when it cannot be reached. A list then says so: it must never look complete without the deleted rows.
export async function askCleanupServer(env, what, body = {}, timeout = 10_000) {
  if (!cleanupServerOn(env)) return null;
  try {
    const response = await fetch(`${address(env.CLEANUP_SERVER_URL)}/${what}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret(env)}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    return response.ok && data?.ok ? data : null;
  } catch (_) { return null; }
}
// One page of the deleted rows made from `from` until before `to`: { rows, next }. Full rows are as Lark gave them.
export async function copiesPage(env, { from, to, after = '', limit, slim = false }) {
  const page = await askCleanupServer(env, 'cases', { from, to, after, limit, slim });
  if (!page) throw new Error('The copies of deleted cases could not be read.');
  return page;
}
// All of them, only who, when, chat, account and ticket. Empty when the clean-up is not set up.
const MOST_PAGES = 40;
export async function deletedCases(env, { from, to }) {
  const rows = [];
  if (!cleanupServerOn(env)) return rows;
  for (let after = '', page = 0; page < MOST_PAGES; page += 1) {
    const got = await copiesPage(env, { from, to, after, limit: 5_000, slim: true });
    rows.push(...got.rows);
    if (!got.next) return rows;
    after = got.next;
  }
  throw new Error('Too many deleted cases for one answer.');
}
