// Deletes app records past the retention period (90 days) through POST /qa-retention: logs and pictures, never a row of Customer
// Approaching (cleanup-server/ does that) or of the Bonus Claim Log. Dry-run unless --apply is supplied.
// Run every day at 04:00 Malaysia time by .github/workflows/retention-cleanup.yml.
// Credentials and the app origin come only from the scheduler environment.
import { pathToFileURL } from 'node:url';
// A run that reaches its page budget is not an error: it reports what it counted or deleted and which scopes are
// unfinished. What was deleted is gone, so the next day's run carries on from there.
export async function maintain({ origin, key, apply = false, fetcher = fetch, maxPages = 300, pause = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (!origin || !key) throw Error('QA_APP_BASE_URL and SCAN_KEY are required.');
  const url = new URL('/qa-retention', origin);
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw Error('Use HTTPS for maintenance.');
  let scopes = ['logs', 'blast', 'images'];
  let cursor = {};
  const counts = {};
  let pages = 0;
  for (; pages < maxPages && scopes.length; pages++) {
    const response = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-scan-key': key }, body: JSON.stringify({ apply, scopes, cursor }), signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw Error(`Maintenance stopped with HTTP ${response.status}.`);
    const data = await response.json();
    if (!data.ok) throw Error('Maintenance refused the operation.');
    for (const [name, count] of Object.entries(apply ? data.deleted : data.eligible)) counts[name] = (counts[name] || 0) + count;
    if (data.warnings?.length) throw Error('Maintenance needs configuration or reconciliation review; see the protected endpoint warnings.');
    cursor = data.next || {};
    scopes = scopes.filter(name => cursor[name]);
    if (scopes.length) await pause(1000);
  }
  return { dryRun: !apply, counts, pages, unfinished: scopes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await maintain({ origin: process.env.QA_APP_BASE_URL, key: process.env.SCAN_KEY, apply: process.argv.includes('--apply') });
    console.log(JSON.stringify(result));
    // Shown as a warning on the GitHub Actions run; the counts above are for the part that was covered.
    if (result.unfinished.length) console.log(`::warning::Cleanup page budget reached after ${result.pages} pages; not finished: ${result.unfinished.join(', ')}. ${result.dryRun ? 'The counts are partial.' : 'The next run continues.'}`);
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
