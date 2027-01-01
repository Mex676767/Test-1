// The clean-up's Lark calls. They use the widget's own Lark client, so they wait in the same shared queue as all others.
// Only Customer Approaching is ever deleted from; the two profile tables are read.
import { batchDeleteRecords, batchGetRecords, countRecords, initEnv, runWithRequestStart, searchPage, toDisplay } from "../../functions/_lib/lark.js";

const rowOf = (record) => ({ id: record.record_id, createdAt: Number(record.created_time) || 0, modifiedAt: Number(record.last_modified_time) || 0, fields: record.fields || {} });

export function caseLark(env) {
  initEnv(env);
  const cases = () => { if (!/^tbl[A-Za-z0-9]{6,30}$/.test(env.CLEANUP_TABLE || "")) throw new Error("CLEANUP_TABLE is not set."); return env.CLEANUP_TABLE; };
  const profiles = { TC: env.LARK_TABLE_PROFILE_TC, ZYRA: env.LARK_TABLE_PROFILE_ZYRA };
  const call = (job) => runWithRequestStart(job);
  // Every row asked for is either there or gone. Anything else is no answer.
  const get = (table, ids) => call(async () => {
    const { records, gone } = await batchGetRecords(table, ids), rows = new Map(records.map((record) => [record.record_id, rowOf(record)])), missing = new Set(gone);
    if (ids.some((id) => rows.has(id) === missing.has(id))) throw new Error("Lark did not answer for every row.");
    return { rows, gone: missing };
  });
  return {
    count: () => call(() => countRecords(cases())),
    // One page of all rows, only what says whose they are and how old.
    list: (pageToken) => call(async () => {
      const { items, next } = await searchPage(cases(), [], { pageSize: 500, pageToken, automaticFields: true, fieldNames: ["Username", "Brand"] });
      return { next, rows: items.map((item) => { const { id, createdAt, modifiedAt, fields } = rowOf(item); return { id, createdAt, modifiedAt, username: toDisplay(fields.Username).trim(), brand: toDisplay(fields.Brand).trim() }; }) };
    }),
    get: (ids) => get(cases(), ids),
    profiles: async (group, ids) => { if (!profiles[group]) throw new Error(`LARK_TABLE_PROFILE_${group} is not set.`); return (await get(profiles[group], ids)).rows; },
    remove: (ids) => call(() => batchDeleteRecords(cases(), ids)),
  };
}
