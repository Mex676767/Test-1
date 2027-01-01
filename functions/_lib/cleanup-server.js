// The clean-up Worker ("rtn-case-cleanup", cleanup-server/): it deletes old rows of Customer Approaching that are proven to be
// saved, and keeps a copy of each. The lists that go back in time also read these copies. They come through the claim Worker, so
// there is no setting of its own: without CLAIM_LOG_URL and CLAIM_LOG_SECRET it is off.
import { askClaimServer, claimServerOn } from './claim-server.js';

export const cleanupServerOn = claimServerOn;
// A list goes on with the copies when the table is finished: its cursor then begins with this.
const COPIES = 'copy:';
export const copiesCursor = (cursor) => (String(cursor || '').startsWith(COPIES) ? String(cursor).slice(COPIES.length) : null);
export const nextCopies = (cursor = '') => `${COPIES}${cursor}`;

// Null when it cannot be reached, also when the claim Worker is too old to know this. A list then says so: it must never look
// complete without the deleted rows.
export async function askCleanupServer(env, what, body = {}, timeout = 10_000) {
  if (!cleanupServerOn(env)) return null;
  const answer = await askClaimServer(env, `cleanup${what}`, body, timeout);
  return answer?.ok ? answer : null;
}
// One page of the deleted rows made from `from` until before `to`: { rows, next }. Full rows are as Lark gave them.
export async function copiesPage(env, { from, to, after = '', limit, slim = false, tickets = false }) {
  const page = await askCleanupServer(env, 'cases', { from, to, after, limit, slim, tickets });
  if (!page) throw new Error('The copies of deleted cases could not be read.');
  return page;
}
// All of them, only who, when, chat, account and ticket. tickets: only those with a ticket. Empty when it is not set up.
const MOST_PAGES = 40;
export async function deletedCases(env, { from, to, tickets = false }) {
  const rows = [];
  if (!cleanupServerOn(env)) return rows;
  for (let after = '', page = 0; page < MOST_PAGES; page += 1) {
    const got = await copiesPage(env, { from, to, after, limit: 5_000, slim: true, tickets });
    rows.push(...got.rows);
    if (!got.next) return rows;
    after = got.next;
  }
  throw new Error('Too many deleted cases for one answer.');
}
