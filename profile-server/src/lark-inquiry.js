// The Lark table "Player Inquiry" and the Lark Sheet with every single inquiry. The table's calls wait in the shared queue
// like all others. The sheet has its own limit at Lark (100 calls a second, one at a time for one file), so it is asked directly.
import { batchCreateRecords, batchUpdateRecords, getTenantToken, initEnv, resetTokenCache, runWithRequestStart, scrubSecrets, searchPage, searchRecords, TOKEN_INVALID_CODES } from "../../functions/_lib/lark.js";
import { stableToken } from "../../functions/_lib/idempotency.js";
import { INQUIRY_COLUMNS } from "../../functions/_lib/inquiry-groups.js";
import { pickRow } from "../../functions/_lib/player-profile.js";

export const IF = { username: "Username", brand: "Brand", total: "Total Inquiries", last: "Last Inquiry", lastAt: "Last Inquiry Time" };
const WRITABLE = new Set([IF.total, IF.last, IF.lastAt, ...INQUIRY_COLUMNS]);
function checked(fields, newRow = false) {
  for (const name of Object.keys(fields)) if (!WRITABLE.has(name) && !(newRow && [IF.username, IF.brand].includes(name))) throw new Error(`The app never writes the inquiry column "${name}".`);
  return fields;
}
const rowOf = (record) => ({ recordId: record.record_id, fields: record.fields || {} });

export function inquiryTable(env) {
  initEnv(env);
  const table = () => { if (!env.LARK_TABLE_PLAYER_INQUIRY) throw new Error("LARK_TABLE_PLAYER_INQUIRY is not set in the profile Worker."); return env.LARK_TABLE_PLAYER_INQUIRY; };
  return {
    find: (player) => runWithRequestStart(async () => {
      const read = async (operator) => pickRow(await searchRecords(table(), [
        { field_name: IF.username, operator, value: [player.username] },
        { field_name: IF.brand, operator: "is", value: [player.brand] },
      ], undefined, { timeoutMs: 20_000 }), player);
      let found = await read("is");
      if (!found.row && !found.several) found = await read("contains");
      return { row: found.row ? rowOf(found.row) : null, several: found.several?.map(rowOf) || null };
    }),
    page: (pageToken) => runWithRequestStart(async () => { const { items, next } = await searchPage(table(), [], { pageSize: 500, pageToken }); return { rows: items.map(rowOf), next }; }),
    updateMany: (updates) => runWithRequestStart(() => batchUpdateRecords(table(), updates.map(({ recordId, fields }) => ({ record_id: recordId, fields: checked(fields) })))),
    // One call for all of them: a row for each { username, brand, fields }.
    createMany: (rows, token) => runWithRequestStart(async () => (await batchCreateRecords(table(), rows.map(({ username, brand, fields }) => ({ fields: checked({ [IF.username]: username, [IF.brand]: brand, ...fields }, true) })), { clientToken: await stableToken(["player-inquiry", token]) })).map(rowOf)),
  };
}

export const HEADER = ["Date", "Time", "Brand", "Username", "Inquiry", "Count", "Case ID"];
export const READ_ROWS = 5_000; // the most rows Lark takes in one call
const LAST_COLUMN = "G";

export function inquirySheet(env) {
  initEnv(env);
  let calls = 0;
  // The setting may be the whole link of the sheet.
  const token = () => /\/sheets\/([A-Za-z0-9]+)/.exec(env.LARK_SHEET_INQUIRY_TOKEN)?.[1] || String(env.LARK_SHEET_INQUIRY_TOKEN).trim();
  const call = async (path, method = "GET", body = undefined) => {
    if (!env.LARK_SHEET_INQUIRY_TOKEN) throw new Error("LARK_SHEET_INQUIRY_TOKEN is not set in the profile Worker.");
    for (let attempt = 0; ; attempt++) {
      const access = await runWithRequestStart(() => getTenantToken());
      calls += 1;
      const response = await fetch(`https://open.larksuite.com/open-apis/sheets/v2/spreadsheets/${token()}/${path}`, {
        method, headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${access}` }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json().catch(() => ({ code: -1, msg: `HTTP ${response.status}` }));
      if (data.code === 0) return data.data || {};
      if (attempt === 0 && TOKEN_INVALID_CODES.has(Number(data.code))) { resetTokenCache(); continue; }
      throw Object.assign(new Error(scrubSecrets(`Lark Sheet: ${String(data.msg || "no answer").slice(0, 120)} (code ${data.code})`)), { code: Number(data.code) });
    }
  };
  const lines = (tab, from, to) => `${tab}!A${from}:${LAST_COLUMN}${to}`;
  const render = "valueRenderOption=UnformattedValue"; // dates as numbers, text as text
  return {
    calls: () => calls,
    firstTab: () => String(env.LARK_SHEET_INQUIRY_TAB || "").trim(),
    tabs: async () => ((await call("metainfo")).sheets || []).map(({ sheetId, title, index, rowCount, columnCount }) => ({ id: sheetId, title: String(title || ""), index: Number(index) || 0, rows: Number(rowCount) || 0, columns: Number(columnCount) || 0 })),
    // Always as many rows as asked for, each with 7 cells.
    read: async (tab, from, to) => {
      const values = (await call(`values/${encodeURIComponent(lines(tab, from, to))}?${render}`)).valueRange?.values || [];
      return Array.from({ length: to - from + 1 }, (_, i) => Array.from({ length: 7 }, (_cell, j) => values[i]?.[j] ?? null));
    },
    readLines: async (tab, numbers) => {
      const ranges = numbers.map((n) => lines(tab, n, n)).join(",");
      const found = (await call(`values_batch_get?ranges=${encodeURIComponent(ranges)}&${render}`)).valueRanges || [];
      return new Map(numbers.map((n, i) => [n, Array.from({ length: 7 }, (_, j) => found[i]?.values?.[0]?.[j] ?? null)]));
    },
    // Real dates, and everything else that is not the count as text: a username such as 0123 must keep its 0.
    format: (tab, from, to) => call("styles_batch_update", "PUT", { data: [
      { ranges: [`${tab}!A${from}:A${to}`], style: { formatter: "yyyy/MM/dd" } },
      { ranges: [`${tab}!B${from}:E${to}`, `${tab}!G${from}:G${to}`], style: { formatter: "@" } },
    ] }),
    write: (tab, from, rows) => call("values_batch_update", "POST", { valueRanges: [{ range: lines(tab, from, from + rows.length - 1), values: rows }] }),
    // Corrections: [{ line, cells: { C: brand, ... } }], only the cells that change.
    correct: (tab, changes) => call("values_batch_update", "POST", { valueRanges: changes.flatMap(({ line, cells }) => Object.entries(cells).map(([column, value]) => ({ range: `${tab}!${column}${line}:${column}${line}`, values: [[value]] }))) }),
    addRows: (tab, count) => call("dimension_range", "POST", { dimension: { sheetId: tab, majorDimension: "ROWS", length: count } }),
    addTab: async (title, index) => (await call("sheets_batch_update", "POST", { requests: [{ addSheet: { properties: { title, index } } }] })).replies?.[0]?.addSheet?.properties?.sheetId || "",
    // Only for a tab that was made a moment ago and is still empty: its cells count towards Lark's limit of 2 million.
    dropColumns: (tab, from, to) => call("dimension_range", "DELETE", { dimension: { sheetId: tab, majorDimension: "COLUMNS", startIndex: from, endIndex: to } }),
  };
}
