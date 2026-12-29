// The Bonus Claim Log Worker ("rtn-claim-log", claim-server/): the main record of every claim and undo. Not set up
// (CLAIM_LOG_URL, CLAIM_LOG_SECRET) = off: the site reads and writes the Base table as before.
//   KV claim-out:<time>:<token> -> a line the Worker could not be told about; sent again with the next claim on this site
import { RETENTION_SECONDS } from './case-context.js';
import { stableToken } from './idempotency.js';

const OUTBOX = 'claim-out:';
const WAITING = 'Claim is waiting to be sent to the claim database.';
const warningKey = (body) => `qa-claim-warning:${body.accountKey}:${body.caRecordId}`; // like claimWarningKey: /qa-export then says the case is not complete
// "https://name.workers.dev", also when it was pasted without https://, with quotes or with a path. '' = not an address: off.
export function claimAddress(value) {
  const text = String(value || '').replace(/^["'\s]+|["'\s]+$/g, '');
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`), here = ['127.0.0.1', 'localhost'].includes(url.hostname);
    return here || (url.protocol === 'https:' && url.hostname.includes('.')) ? url.origin : '';
  } catch (_) { return ''; }
}
const address = (env) => claimAddress(env?.CLAIM_LOG_URL);
const secret = (env) => String(env?.CLAIM_LOG_SECRET || '').trim();
export const claimServerOn = (env) => Boolean(address(env) && secret(env));

// The answer; { refused } when the Worker will never take this request; null when it cannot be reached.
export async function askClaimServer(env, what, body = {}, timeout = 8_000) {
  try {
    const response = await fetch(`${address(env)}/${what}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret(env)}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    if (response.ok && data?.ok) return data;
    return response.status === 400 ? { refused: true } : null;
  } catch (_) { return null; }
}

// One claim or undo -> "saved" (in the database, or kept here to be sent), "refused", or "no" when it is not safe anywhere yet.
export async function sendClaim(env, { eventTime, caRecordId, accountKey, chatId, threadId, agentName, brand, remove, claim }) {
  const body = { eventTime, caRecordId, accountKey, chatId, threadId: threadId || '', agentName, brand: brand || '', ...(remove === true ? { remove: true }
    : { claim: { program: claim?.program, inquiry: claim?.inquiry, amount: claim?.amount, atlApprovedBy: claim?.atlApprovedBy } }) };
  // The same event is one line, however often it is sent.
  const answer = await askClaimServer(env, 'save', body) || await askClaimServer(env, 'save', body);
  if (answer?.refused) return 'refused';
  const kv = env.UNKNOWN_TICKS;
  if (answer) { await sendWaiting(env); return 'saved'; }
  if (!kv) return 'no';
  try {
    const token = await stableToken([accountKey, chatId, body.threadId, caRecordId, agentName, eventTime, body.remove ? 'undo' : body.claim.program]);
    await kv.put(`${OUTBOX}${eventTime}:${token}`, JSON.stringify(body), { expirationTtl: RETENTION_SECONDS });
  } catch (_) { return 'no'; }
  try { if (!(await kv.get(warningKey(body)))) await kv.put(warningKey(body), WAITING, { expirationTtl: RETENTION_SECONDS }); } catch (_) { }
  return 'saved';
}

// The lines that had to wait, oldest first. It stops at the first one that cannot be told; the next claim tries again.
export async function sendWaiting(env) {
  const kv = env.UNKNOWN_TICKS;
  if (!kv) return;
  try {
    const { keys } = await kv.list({ prefix: OUTBOX, limit: 20 });
    const lines = [];
    for (const { name } of keys) { const body = JSON.parse((await kv.get(name)) || 'null'); if (body) lines.push({ name, body }); }
    while (lines.length) {
      const [{ name, body }] = lines, key = warningKey(body);
      const answer = await askClaimServer(env, 'save', body);
      if (!answer) return;
      await kv.delete(name);
      lines.shift();
      if (answer.refused) await kv.put(key, 'A claim line was refused by the claim database.', { expirationTtl: RETENTION_SECONDS });
      else if (!lines.some((line) => warningKey(line.body) === key) && (await kv.get(key)) === WAITING) await kv.delete(key);
    }
  } catch (error) { console.warn('Waiting claims not sent', String(error?.message || error).slice(0, 120)); }
}
