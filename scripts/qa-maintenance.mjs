// Deletes app records past the retention period (90 days) through POST /qa-retention. Dry-run unless --apply is supplied.
// Run every day at 04:00 Malaysia time by .github/workflows/retention-cleanup.yml.
// Credentials and the app origin come only from the scheduler environment.
import { pathToFileURL } from 'node:url';
export async function maintain({ origin, key, apply = false, fetcher = fetch, maxPages = 100, pause = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (!origin || !key) throw Error('QA_APP_BASE_URL and SCAN_KEY are required.');
  const url = new URL('/qa-retention', origin);
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw Error('Use HTTPS for maintenance.');
  let scopes = ['cases', 'claims', 'logs', 'blast', 'images'];
  let cursor = {};
  const counts = {};
  for (let page = 0; page < maxPages && scopes.length; page++) {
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
  if (scopes.length) throw Error('Maintenance page budget reached; continue in the next scheduled run.');
  return { dryRun: !apply, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await maintain({ origin: process.env.QA_APP_BASE_URL, key: process.env.SCAN_KEY, apply: process.argv.includes('--apply') }))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
