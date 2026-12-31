// The profile Worker's Lark calls. They use the widget's own Lark client, so they wait in the same shared queue.
import { batchUpdateRecords, createRecord, getRecord, initEnv, listFields, runWithRequestStart, searchPage, searchRecords, toDisplay, updateRecord } from "../../functions/_lib/lark.js";
import { stableToken } from "../../functions/_lib/idempotency.js";
import { centsIn, checkWritable, cleanName, PF, pickRow, playerOf } from "../../functions/_lib/player-profile.js";

const TIMEOUT_MS = 20_000;
const LEFT = "Left Secret Wallet", WALLET = "Secret Wallet", MONTHLY = "Left SW (old monthly formula)";
export const isMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
const rowOf = (record) => ({ recordId: record.record_id, createdAt: Number(record.created_time) || 0, fields: record.fields || {} });

export function profileLark(env) {
  initEnv(env);
  const tables = { TC: env.LARK_TABLE_PROFILE_TC, ZYRA: env.LARK_TABLE_PROFILE_ZYRA };
  const tableOf = (group) => { if (!tables[group]) throw new Error(`LARK_TABLE_PROFILE_${group} is not set.`); return tables[group]; };
  const call = (job) => runWithRequestStart(job);
  return {
    // The player's row, or the rows when there are several. Always with a filter, never the whole table.
    find: (player) => call(async () => {
      const read = async (operator) => pickRow(await searchRecords(tableOf(player.group), [
        { field_name: PF.username, operator, value: [player.username] },
        { field_name: PF.brand, operator: "is", value: [player.brand] },
      ], undefined, { automaticFields: true, timeoutMs: TIMEOUT_MS }), player);
      let found = await read("is");
      if (!found.row && !found.several) found = await read("contains"); // spaces around the name, or other capital letters
      return { row: found.row ? rowOf(found.row) : null, several: found.several?.map(rowOf) || null };
    }),
    get: (player, recordId) => call(async () => (await getRecord(tableOf(player.group), recordId)).fields || {}),
    update: (player, recordId, fields) => call(() => updateRecord(tableOf(player.group), recordId, checkWritable(fields))),
    create: (player, fields, token) => call(async () => rowOf(await createRecord(tableOf(player.group), checkWritable(fields, { newRow: true }), undefined, { clientToken: await stableToken(["player-profile", token]) }))),
    // For a new profile row: the name, the wallet and, only to compare, what the old monthly formula takes off (cents, below 0).
    // monthly null: the column is empty, not worked out yet (0), or not there any more. P&L is only ever read.
    inPnl: (player) => call(async () => {
      const read = async (operator) => pickRow(await searchRecords(env.LARK_TABLE_PNL, [
        { field_name: "Username", operator, value: [player.username] },
        { field_name: "Brand", operator: "is", value: [player.brand] },
      ], undefined, { timeoutMs: TIMEOUT_MS }), player);
      let found = await read("is");
      if (!found.row && !found.several) found = await read("contains");
      if (found.several) throw new Error("A number in P&L is unclear: 2 or more rows for this player.");
      if (!found.row) return { found: false };
      const f = found.row.fields;
      const wallet = centsIn(f[WALLET]) || 0;
      let monthly = null;
      try { monthly = centsIn(f[MONTHLY]) || null; } catch (_) { }
      return { found: true, wallet, monthly: monthly === null ? null : monthly - wallet, username: toDisplay(f.Username).trim(), name: cleanName(toDisplay(f["Title name"]) || toDisplay(f["Tittle name"])) };
    }),
    // The record IDs of the player's rows in Customer Approaching (the tables of the daily check). "contains": a name with other
    // capital letters or a space is the same player. A very short name can be in too many other names: then the exact name.
    casesOf: (player) => call(async () => {
      const ids = [];
      for (const table of String(env.DAILY_CHECK_TABLES || "").split(",").map((name) => name.trim()).filter(Boolean)) {
        const read = (operator) => searchRecords(table, [
          { field_name: "Username", operator, value: [player.username] },
          { field_name: "Brand", operator: "is", value: [player.brand] },
        ], undefined, { fieldNames: ["Username", "Brand"], timeoutMs: TIMEOUT_MS });
        const rows = await read("contains").catch((error) => { if (!/refusing to return a partial result/.test(error?.message)) throw error; return read("is"); });
        ids.push(...rows.filter((row) => playerOf(toDisplay(row.fields?.Username), toDisplay(row.fields?.Brand))?.key === player.key).map((row) => row.record_id));
      }
      return ids;
    }),
    // For the top-up script: one page of the Customer Approaching table or of the Bonus Claim Log. Only read.
    cases: (table, pageToken) => call(async () => {
      const { items, next } = await searchPage(table, [], { pageSize: 500, pageToken, automaticFields: true, fieldNames: ["Username", "Brand", "Inquiry", "Released amount", "Claim Secret"] });
      return { next, rows: items.map((item) => ({ caseId: item.record_id, createdAt: Number(item.created_time) || 0, modifiedAt: Number(item.last_modified_time) || 0,
        username: toDisplay(item.fields?.Username).trim(), brand: toDisplay(item.fields?.Brand).trim(), inquiry: item.fields?.Inquiry ?? [], amount: item.fields?.["Released amount"] ?? null, claimSecret: item.fields?.["Claim Secret"] === true })) };
    }),
    // For scripts/bonus-dates.mjs: the cases with the status "Activated". `column`: where a table of an older month has the time.
    activated: (table, pageToken, column) => call(async () => {
      const { items, next } = await searchPage(table, [], { pageSize: 500, pageToken, automaticFields: true, fieldNames: ["Username", "Brand", "Inquiry", "Status", ...(column ? [column] : [])] });
      return { next, read: items.length, rows: items.filter((item) => toDisplay(item.fields?.Status).trim().toLowerCase() === "activated").map((item) => ({ caseId: item.record_id, createdAt: Number(item.created_time) || 0,
        username: toDisplay(item.fields?.Username).trim(), brand: toDisplay(item.fields?.Brand).trim(), inquiry: [].concat(item.fields?.Inquiry ?? []).map((name) => toDisplay(name).trim()), ...(column ? { made: toDisplay(item.fields?.[column]).trim() } : {}) })) };
    }),
    claimLog: (pageToken) => call(async () => {
      if (!env.LARK_TABLE_BONUS_CLAIM_LOG) throw new Error("LARK_TABLE_BONUS_CLAIM_LOG is not set in the profile Worker.");
      const { items, next } = await searchPage(env.LARK_TABLE_BONUS_CLAIM_LOG, [], { pageSize: 500, pageToken, fieldNames: ["CA Record ID", "Claim Time", "Program", "Amount", "Brand"] });
      return { next, rows: items.map(({ fields: f = {} }) => ({ caseId: toDisplay(f["CA Record ID"]).trim(), at: Number(toDisplay(f["Claim Time"])) || 0, program: toDisplay(f.Program).trim(), brand: toDisplay(f.Brand).trim(), amount: Number(toDisplay(f.Amount)) || 0 })) };
    }),
    // P&L for the script's check: what "Left Secret Wallet" takes off for each player, in cents. null: empty; bad: not a number.
    wallets: (pageToken) => call(async () => {
      const { items, next } = await searchPage(env.LARK_TABLE_PNL, [], { pageSize: 500, pageToken, fieldNames: ["Username", "Brand", WALLET, LEFT] });
      return { next, rows: items.map(({ record_id: recordId, fields: f = {} }) => {
        const row = { recordId, username: toDisplay(f.Username).trim(), brand: toDisplay(f.Brand).trim(), taken: null };
        try { const left = centsIn(f[LEFT]), wallet = centsIn(f[WALLET]); if (left !== null || wallet !== null) row.taken = (left ?? 0) - (wallet ?? 0); if ((left === null) !== (wallet === null)) row.bad = true; } catch (_) { row.bad = true; }
        return row;
      }) };
    }),
    // When a Customer Approaching row was made; 0 when the row is deleted.
    caseCreatedAt: (table, recordId) => call(async () => {
      try { return Number((await getRecord(table, recordId, { automaticFields: true }))?.created_time) || 0; }
      catch (error) { if (isMissing(error)) return 0; throw error; }
    }),
    page: (group, pageToken) => call(async () => {
      const { items, next } = await searchPage(tableOf(group), [], { pageSize: 500, pageToken, automaticFields: true });
      return { rows: items.map(rowOf), next };
    }),
    // The columns of a profile table as they are in Lark now, not from a copy.
    columns: (group) => call(() => listFields(tableOf(group), undefined, { force: true, allowStale: false })),
    updateMany: (group, updates) => call(() => batchUpdateRecords(tableOf(group), updates.map(({ recordId, fields }) => ({ record_id: recordId, fields: checkWritable(fields) })))),
  };
}
