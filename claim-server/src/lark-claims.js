// The two Lark places of the claim log: the old Base table (its calls wait in the shared queue like all others) and the Lark
// Sheet, which has its own limit at Lark (100 calls a second, one at a time for one file) and is asked directly.
// Nothing here can change or delete a row of the Base table: it is read, and new lines are added.
import { getTenantToken, initEnv, resetTokenCache, runWithRequestStart, scrubSecrets, searchPage, TOKEN_INVALID_CODES } from "../../functions/_lib/lark.js";
import { appendClaim, CLAIM_FIELDS } from "../../functions/_lib/claim-history.js";
import { CLAIM_ATL_FIELD } from "../../functions/_lib/atl.js";

export const COLUMNS = [...CLAIM_FIELDS, CLAIM_ATL_FIELD]; // the same columns, in the same order, in all three places
export const READ_ROWS = 5_000; // the most rows Lark takes in one call
export const OLD_COLUMNS = [...COLUMNS, "Username", "Source Table", "Note"]; // the tab of the old claims (old-claims.js)
const DAY_MS = 86_400_000;

export function claimBase(env) {
  initEnv(env);
  const table = () => { if (!env.LARK_TABLE_BONUS_CLAIM_LOG) throw new Error("LARK_TABLE_BONUS_CLAIM_LOG is not set in the claim log Worker."); return env.LARK_TABLE_BONUS_CLAIM_LOG; };
  const read = (conditions, pageToken, pageSize = 100) => runWithRequestStart(async () => {
    const { items, next } = await searchPage(table(), conditions, { pageSize, pageToken, automaticFields: true });
    return { next, rows: items.map((item) => ({ recordId: item.record_id, createdAt: Number(item.created_time) || 0, fields: item.fields || {} })) };
  });
  return {
    configured: () => !!env.LARK_TABLE_BONUS_CLAIM_LOG,
    page: (pageToken = "", pageSize) => read([], pageToken, pageSize),
    // Lark compares whole days, so a day more than asked for.
    since: (at, pageToken = "") => read([{ field_name: "Claim Time", operator: "isGreater", value: ["ExactDate", String(at - DAY_MS)] }], pageToken),
    ofCase: (caseId, pageToken = "") => read([{ field_name: "CA Record ID", operator: "is", value: [caseId] }], pageToken),
    // Searched first, and with a fixed token, so a line that is sent again is not added again. -> its record ID
    append: (line) => runWithRequestStart(async () => (await appendClaim(env,
      { chatId: line.chat, threadId: line.thread, accountKey: line.account, agentName: line.agent, brand: line.brand, caRecordId: line.case_id, eventTime: line.at },
      { program: line.program, inquiry: line.inquiry, amount: line.amount, atlApprovedBy: line.atl }, { anyAge: true })).recordId),
  };
}

// The link of the sheet, or only its token.
export function sheetToken(value) {
  const text = String(value || "").trim(), found = /\/sheets\/([A-Za-z0-9]+)/.exec(text);
  if (found) return found[1];
  if (/^https?:/i.test(text)) throw new Error("LARK_SHEET_CLAIM_LOG must be a link with /sheets/ in it. Open the sheet itself and copy its link.");
  return text;
}

export function claimSheet(env, columns = COLUMNS) {
  const last = String.fromCharCode(64 + columns.length);
  initEnv(env);
  const call = async (path, method = "GET", body = undefined) => {
    const file = sheetToken(env.LARK_SHEET_CLAIM_LOG);
    if (!file) throw new Error("LARK_SHEET_CLAIM_LOG is not set in the claim log Worker.");
    for (let attempt = 0; ; attempt++) {
      const token = await runWithRequestStart(() => getTenantToken());
      const response = await fetch(`https://open.larksuite.com/open-apis/sheets/v2/spreadsheets/${file}/${path}`, {
        method, headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json().catch(() => ({ code: -1, msg: `HTTP ${response.status}` }));
      if (data.code === 0) return data.data || {};
      if (attempt === 0 && TOKEN_INVALID_CODES.has(Number(data.code))) { resetTokenCache(); continue; }
      throw new Error(scrubSecrets(`Lark Sheet: ${String(data.msg || "no answer").slice(0, 120)} (code ${data.code})`));
    }
  };
  const lines = (tab, from, to) => `${tab}!A${from}:${last}${to}`;
  return {
    configured: () => !!String(env.LARK_SHEET_CLAIM_LOG || "").trim(),
    tabs: async () => ((await call("metainfo")).sheets || []).map(({ sheetId, title, index, rowCount, columnCount }) => ({ id: sheetId, title: String(title || ""), index: Number(index) || 0, rows: Number(rowCount) || 0, columns: Number(columnCount) || 0 })),
    // Always as many rows as asked for, each with all its cells.
    read: async (tab, from, to) => {
      const values = (await call(`values/${encodeURIComponent(lines(tab, from, to))}?valueRenderOption=UnformattedValue`)).valueRange?.values || [];
      return Array.from({ length: to - from + 1 }, (_, i) => columns.map((_name, j) => values[i]?.[j] ?? null));
    },
    column: async (tab, letter, from, to) => ((await call(`values/${encodeURIComponent(`${tab}!${letter}${from}:${letter}${to}`)}?valueRenderOption=UnformattedValue`)).valueRange?.values || []).map((row) => row?.[0] ?? null),
    // Everything is text, except the amount and the time.
    format: (tab, from, to) => call("styles_batch_update", "PUT", { data: [
      { ranges: [`${tab}!A${from}:G${to}`, `${tab}!J${from}:${last}${to}`], style: { formatter: "@" } },
      { ranges: [`${tab}!H${from}:H${to}`], style: { formatter: "#,##0.00" } },
      { ranges: [`${tab}!I${from}:I${to}`], style: { formatter: "yyyy/MM/dd HH:mm:ss" } },
    ] }),
    write: (tab, from, rows) => call("values_batch_update", "POST", { valueRanges: [{ range: lines(tab, from, from + rows.length - 1), values: rows }] }),
    addRows: (tab, count) => call("dimension_range", "POST", { dimension: { sheetId: tab, majorDimension: "ROWS", length: count } }),
    addTab: async (title, index) => (await call("sheets_batch_update", "POST", { requests: [{ addSheet: { properties: { title, index } } }] })).replies?.[0]?.addSheet?.properties?.sheetId || "",
    // Only for a tab the app made a moment ago and that is still empty: its cells count towards Lark's limit of 2 million.
    dropColumns: (tab, from, to) => call("dimension_range", "DELETE", { dimension: { sheetId: tab, majorDimension: "COLUMNS", startIndex: from, endIndex: to } }),
  };
}
