// Lark for the jobs Worker (jobs-server/): it has no keys, so it reads the tables through this Worker. Only reading, one page at
// a time, in the same shared queue as all other calls. An error goes back as an answer: on its way to another Worker it would
// lose its code.
import { initEnv, listFields, runWithRequestStart, searchPage } from "../../functions/_lib/lark.js";

// What the scripts look at in a cell (toDisplay, a link, a person's name). The rest would only take memory: June alone has 19,000
// rows, and a Worker has 128 MB. A cell with one plain text is that text; in the column "link" (plain =
// false) a link that shows itself is only the link. A text stays as it is there: the scripts ask for its .link, and every text in
// JavaScript has a .link.
const KEYS = ["value", "text", "en_name", "name", "link"];
export function lean(value, plain = true) {
  if (Array.isArray(value)) {
    const list = value.map((one) => lean(one, plain)), [only] = list;
    return plain && list.length === 1 && only && typeof only === "object" && typeof only.text === "string" && Object.keys(only).length === 1 ? only.text : list;
  }
  if (!value || typeof value !== "object") return value;
  const kept = KEYS.filter((key) => key in value && !(!plain && key === "text" && value.link && value.text === value.link));
  return kept.length ? Object.fromEntries(kept.map((key) => [key, lean(value[key], plain)])) : value;
}
const leanRow = ({ record_id, created_time, last_modified_time, fields = {} }) => ({
  record_id, ...(created_time === undefined ? {} : { created_time }), ...(last_modified_time === undefined ? {} : { last_modified_time }),
  fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== "").map(([name, value]) => [name, lean(value, name !== "link")])),
});

export function larkInside(env) {
  initEnv(env);
  const safe = async (table, job) => {
    if (!/^tbl[A-Za-z0-9]{6,30}$/.test(table || "")) return { error: { message: "This is not a table ID.", code: 0 } };
    try { return await runWithRequestStart(job); }
    catch (error) { return { error: { message: String(error?.message || error).slice(0, 200), ...(Number.isFinite(error?.code) ? { code: error.code } : {}), retryable: error?.retryable === true } }; }
  };
  return {
    fields: (table) => safe(table, async () => ({ fields: (await listFields(table, undefined, { force: true, allowStale: false })).map(({ field_name }) => ({ field_name })) })),
    page: (table, { pageToken = "", pageSize = 500, automaticFields = false, fieldNames } = {}) => safe(table, async () => {
      const { items, next } = await searchPage(table, [], { pageToken: String(pageToken), pageSize: Math.min(500, Number(pageSize) || 500), automaticFields: automaticFields === true, fieldNames });
      return { items: items.map(leanRow), next };
    }),
  };
}
