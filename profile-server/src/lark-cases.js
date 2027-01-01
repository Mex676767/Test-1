// The Lark calls of the clean-up of Customer Approaching (cleanup-server/). They are here because this Worker has the Lark keys;
// the clean-up Worker has none. Offered as the private entry LarkCases (index.js): only another Worker of this account can use it,
// there is no address for it. They wait in the same shared queue as all others. Only CLEANUP_TABLE is ever deleted from, and not
// before the clean-up said that it begins to delete (hub: casesCleaned).
import { batchDeleteRecords, batchGetRecords, countRecords, initEnv, runWithRequestStart, searchPage, toDisplay } from "../../functions/_lib/lark.js";
import { hubOf } from "./routes.js";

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
    remove: async (ids) => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => !/^rec[A-Za-z0-9]+$/.test(String(id)))) throw new Error("Between 1 and 100 record IDs.");
      if (!(await hubOf(env).casesCleaned()).at) throw new Error("The clean-up did not say that it begins to delete.");
      await call(() => batchDeleteRecords(cases(), ids));
    },
  };
}
