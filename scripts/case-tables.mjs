// Reads the Customer Approaching tables for scripts/profile-topup.mjs and scripts/inquiry-import.mjs. There can be more than one
// (a new table for a new month). A backup copy has other record IDs, so a case that is in two tables is recognised by its
// created time, brand and username, and used once: the row of the table that comes first in the list. The inquiry is not part
// of it on purpose: a case that was edited after the copy was made is still the same case.
// A script that needs every row asks this first. Once the automatic clean-up (cleanup-server/) has deleted rows of Customer
// Approaching, its numbers would be wrong: it stops before it reads or writes anything. Both Workers know it: url and secret are
// the ones the script uses. 404 = a Worker from before the clean-up: then nothing was deleted either.
export async function stopWhenCleaned({ url, secret, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  for (let attempt = 0; ; attempt++) {
    let response, data;
    try {
      response = await fetcher(`${String(url).replace(/\/+$/, "")}/casescleaned`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: "{}", signal: AbortSignal.timeout(30_000) });
      data = await response.json();
    } catch (_) { /* asked again */ }
    if (response?.status === 401) return; // the script says itself that the secret is wrong
    if (response?.status === 404) return;
    if (response?.ok && data?.ok) {
      if (!data.at) return;
      throw new Error(`STOPPED: the automatic clean-up has deleted rows of Customer Approaching since ${new Date(data.at + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ")}. This script needs every row, so its numbers would be wrong. Nothing was read and nothing was written. Ask Claude before you go on.`);
    }
    if (attempt >= 3) throw new Error("There was no answer to the question if rows of Customer Approaching were deleted. Nothing was written. Try again.");
    await pause(2_000 * (attempt + 1));
  }
}
export const COPY_ROWS_A_MINUTE = 100;
const nameOf = (row) => `${row.brand}|${row.username}`.toLowerCase();

// Rows that all got their created time in the same minute were copied, not made by agents.
export function madeAtOnce(rows) {
  const minutes = new Map();
  for (const { createdAt } of rows) { const minute = Math.floor(createdAt / 60_000); minutes.set(minute, (minutes.get(minute) || 0) + 1); }
  return Math.max(0, ...minutes.values());
}

export async function readCaseTables({ tables, readAll, log = console.log }) {
  const cases = new Map(), seen = new Map(), leftOut = [];
  let twice = 0;
  for (const table of new Set(tables)) {
    const rows = await readAll(`Customer Approaching ${table}`, { what: "cases", table });
    const burst = madeAtOnce(rows);
    if (burst >= COPY_ROWS_A_MINUTE) {
      // Its own created times are the time of the copy: old cases would look like new ones and be counted again.
      leftOut.push(table);
      log(`LEFT OUT: ${table} is a copy (${burst} rows were made in the same minute), so its created times cannot be used.`);
      continue;
    }
    for (const row of rows) {
      if (cases.has(row.caseId)) continue;
      const key = row.username && row.createdAt ? `${nameOf(row)}|${Math.floor(row.createdAt / 1_000)}` : "";
      if (key && seen.has(key) && seen.get(key) !== table) { twice += 1; continue; }
      if (key) seen.set(key, table);
      cases.set(row.caseId, { ...row, table });
    }
  }
  if (twice) log(`${twice} cases are in more than one table. Each is used once.`);
  return { cases, twice, leftOut };
}
