// A fake Base table and a fake Lark Sheet with the real claim log Worker and the site's real endpoints on top. Never calls anything real.
import { DatabaseSync } from "node:sqlite";
import { initEnv, resetTokenCache } from "../functions/_lib/lark.js";
import { handler as claimHandler } from "../functions/claim-log.js";
import { handler as exportHandler, resetExportCache } from "../functions/qa-export.js";
import { ClaimBookWithOld } from "../claim-server/src/old-claims.js";
import { claimBase, claimSheet, COLUMNS, OLD_COLUMNS } from "../claim-server/src/lark-claims.js";
import { answer, handleRequest } from "../claim-server/src/routes.js";
import { claimLog } from "../scripts/claim-log.mjs";

export const SECRET = "test-claim-secret-0123456789-0123456789";
export const URL_ = "https://claims.test";
export const NOW = Date.parse("2026-12-30T10:00:00+08:00");
const LOG = "tblClaimLog1", CASES = "tblCustomer1";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

class Storage {
  constructor() {
    this.map = new Map(); this.alarmAt = null; this.writes = 0; this.plans = new Map();
    const db = new DatabaseSync(":memory:");
    this.sql = { exec: (query, ...values) => {
      if (values.length > 100) throw new Error("too many SQL variables");
      if (!this.plans.has(query)) this.plans.set(query, /^\s*(SELECT|UPDATE)/i.test(query) ? db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...values).map((row) => row.detail).join("; ") : "");
      const statement = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) { const rows = statement.all(...values).map((row) => ({ ...row })); return { toArray: () => rows }; }
      this.writes += Number(statement.run(...values).changes);
      return { toArray: () => [] };
    } };
  }
  async get(key) { return structuredClone(this.map.get(key)); }
  async put(key, value) { this.map.set(key, structuredClone(value)); }
  async getAlarm() { return this.alarmAt; }
  async setAlarm(at) { this.alarmAt = at; }
}
export class Kv {
  constructor() { this.map = new Map(); this.fail = false; }
  async get(key) { return this.map.get(key) ?? null; }
  async getWithMetadata(key) { return { value: this.map.get(key) ?? null, metadata: null }; }
  async put(key, value) { if (this.fail) throw new Error("kv down"); this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", limit = 1000 } = {}) { return { keys: [...this.map.keys()].filter((key) => key.startsWith(prefix)).sort().slice(0, limit).map((name) => ({ name })), list_complete: true }; }
  names(prefix) { return [...this.map.keys()].filter((key) => key.startsWith(prefix)); }
}
// Cells keep text as text only when they have the text format, like Lark.
class Sheet {
  constructor() { this.tabs = [this.tab("inq001", "Inquiry Log 1", 0, 200, 7), this.tab("claim1", "Claim Log 1", 1, 200, 20)]; this.tabs[0].lines = [["Date", "Time"], ["01/12/2026", "10:00"]]; this.fail = null; this.busy = 0; this.overlap = 0; this.calls = []; }
  tab(id, title, index, rows, columns) { return { id, title, index, rows, columns, lines: [], formats: new Map() }; }
  named(title) { return this.tabs.find((tab) => tab.title === title); }
  rows(title = "Claim Log 1") { return (this.named(title)?.lines || []).slice(1).filter((line) => line?.some((value) => value !== null && value !== "")); }
  parse(range) { const [, id, c1, r1, c2, r2] = range.match(/^(\w+)!([A-Z])(\d+):([A-Z])(\d+)$/); return { tab: this.tabs.find((tab) => tab.id === id), c1: c1.charCodeAt(0) - 65, c2: c2.charCodeAt(0) - 65, r1: Number(r1), r2: Number(r2) }; }
  answer(path, method, body) {
    if (path === "metainfo") return { sheets: this.tabs.map((tab) => ({ sheetId: tab.id, title: tab.title, index: tab.index, rowCount: tab.rows, columnCount: tab.columns })) };
    if (path.startsWith("values/")) {
      const { tab, c1, c2, r1, r2 } = this.parse(decodeURIComponent(path.slice(7).split("?")[0])); if (r1 > tab.rows || r2 - r1 >= 5000) throw new Error("bad range");
      return { valueRange: { values: Array.from({ length: Math.min(r2, tab.rows) - r1 + 1 }, (_, i) => Array.from({ length: c2 - c1 + 1 }, (_c, j) => tab.lines[r1 - 1 + i]?.[c1 + j] ?? null)) } };
    }
    if (path === "styles_batch_update") { for (const { ranges, style } of body.data) for (const range of ranges) { const { tab, c1, c2, r1, r2 } = this.parse(range); if (r2 > tab.rows) throw new Error("bad range"); for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) tab.formats.set(`${c}:${r}`, style.formatter); } return {}; }
    if (path === "values_batch_update") {
      for (const { range, values } of body.valueRanges) {
        const { tab, c1, r1, r2 } = this.parse(range); if (r2 > tab.rows || values.length !== r2 - r1 + 1) throw new Error("bad range");
        values.forEach((row, i) => row.forEach((value, j) => { (tab.lines[r1 - 1 + i] ||= [])[c1 + j] = typeof value === "string" && /^\d+$/.test(value) && tab.formats.get(`${c1 + j}:${r1 + i}`) !== "@" ? Number(value) : value; }));
      }
      return {};
    }
    const tab = this.tabs.find((one) => one.id === body.dimension?.sheetId);
    if (path === "dimension_range" && method === "POST") { tab.rows += body.dimension.length; return {}; }
    if (path === "dimension_range") { if (body.dimension.majorDimension !== "COLUMNS" || tab.lines.length) throw new Error("only columns of an empty tab"); tab.columns -= body.dimension.endIndex - body.dimension.startIndex + 1; return {}; }
    if (path === "sheets_batch_update") { const { title, index } = body.requests[0].addSheet.properties; const made = this.tab(`tab${this.tabs.length + 1}`, title, index, 200, 20); this.tabs.push(made); return { replies: [{ addSheet: { properties: { sheetId: made.id } } }] }; }
    throw new Error(`unknown sheet call ${path}`);
  }
}

export function world(t, { tabRows, atlColumn = true } = {}) {
  const realNow = Date.now, realFetch = globalThis.fetch, warn = console.warn, error = console.error;
  const w = { now: NOW, base: new Map(), cases: new Map(), sheet: new Sheet(), kv: new Kv(), baseCalls: [], down: {}, onBase: null, log: [], monthly: new Map() };
  Date.now = () => w.now;
  console.warn = console.error = () => {};
  t.after(() => { Date.now = realNow; globalThis.fetch = realFetch; Object.assign(console, { warn, error }); resetExportCache(); });
  let ids = 0;
  // A row of the Base table: by the Worker, by another site, or by hand.
  w.row = (fields, { id = `rec${String(++ids).padStart(8, "0")}`, createdAt = w.now, table = w.base } = {}) => { table.set(id, { record_id: id, created_time: createdAt, fields: { ...fields } }); return id; };
  w.old = (over = {}, options) => w.row({ "Chat ID": `CHAT${ids}`, "Thread ID": `TH${ids}`, "LiveChat Account": "lc1", "Agent Name": "Amy", Brand: "RM", Program: "ltvTest", Inquiry: "LTV", Amount: 18, "Claim Time": w.now - (5000 - ids) * 60_000, "CA Record ID": `recCase${ids}`, ...over }, options);
  const word = (value) => (value === null || value === undefined ? "" : String(value));
  const baseTable = (url, method, body) => {
    const { pathname, searchParams } = new URL(url), [, table, rest] = pathname.match(/tables\/([^/]+)\/(.*)$/), rows = table === LOG ? w.base : w.monthly.get(table)?.rows || w.cases;
    const kind = rest === "fields" ? "fields" : rest.endsWith("search") ? "search" : method === "POST" ? "create" : method;
    w.baseCalls.push({ table, kind, body });
    if (table === LOG && !["fields", "search", "create"].includes(kind)) throw new Error(`the claim table may never see ${kind}`);
    const month = w.monthly.get(table);
    if (month) {
      if (!month.code && !(kind === "fields" || kind === "search")) throw new Error(`a monthly table may never see ${kind}`);
      if (month.code) return json({ code: month.code, msg: "secret text of Lark" });
      if (kind === "fields") return json({ code: 0, data: { items: month.columns.map((name) => ({ field_name: name, type: 1 })) } });
      if (body.field_names?.some((name) => !month.columns.includes(name))) return json({ code: 1254045, msg: "FieldNameNotFound" });
    }
    const run = () => {
      if (kind === "fields") return json({ code: 0, data: { items: table === LOG ? COLUMNS.filter((name) => atlColumn || name !== "ATL Approved By").map((name) => ({ field_name: name, type: 1 })) : ["Username", "Brand", "Agent Name", "Inquiry", "Status", "Released amount", "Chat ID", "Thread ID", "LiveChat Account"].map((name) => ({ field_name: name, type: 1 })).concat({ field_name: "Created Time", type: 1001 }) } });
      if (kind === "search") {
        const { conditions = [], conjunction } = body.filter || {};
        const meets = (row) => ({ field_name: name, operator, value }) => {
          const has = row.fields[name];
          if (operator === "isEmpty") return word(has) === "";
          if (value[0] === "ExactDate") return operator === "is" ? word(has) === value[1] : name === "Created Time" ? true : operator === "isGreater" ? has > Number(value[1]) : has < Number(value[1]);
          return word(has) === value[0];
        };
        const found = [...rows.values()].filter((row) => (conjunction === "or" ? conditions.some(meets(row)) : conditions.every(meets(row))));
        const from = Number(searchParams.get("page_token")) || 0, size = Number(searchParams.get("page_size"));
        return json({ code: 0, data: { items: structuredClone(found.slice(from, from + size)), has_more: found.length > from + size, page_token: String(from + size) } });
      }
      const token = searchParams.get("client_token"), again = [...rows.values()].find((row) => token && row.token === token);
      const id = again ? again.record_id : w.row(body.fields, { table: rows });
      rows.get(id).token = token;
      return json({ code: 0, data: { record: { record_id: id, fields: body.fields } } });
    };
    if (w.down.base && table === LOG) return json({ code: 1254291, msg: "write conflict" }, 200);
    return w.onBase?.(kind, run) || run();
  };
  const larkKeys = { LARK_APP_ID: `app${Math.random()}`, LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base", LARK_TABLE_BONUS_CLAIM_LOG: LOG };
  const site = { ...larkKeys, LARK_TABLE_CUSTOMER_APPROACHING: CASES, UNKNOWN_TICKS: w.kv, QA_EXPORT_KEY: "export-key", QA_EXPORT_CREATED_TIME_FIELD: "Created Time" };
  w.env = { ...site, CLAIM_LOG_URL: URL_, CLAIM_LOG_SECRET: SECRET };
  w.secondSite = { ...site, UNKNOWN_TICKS: new Kv() }; // the same Base table, none of the new settings
  // The case table is only here because the site and the Worker share one Lark client in this test.
  w.workerEnv = { ...larkKeys, LARK_TABLE_CUSTOMER_APPROACHING: CASES, CLAIM_LOG_SECRET: SECRET, LARK_SHEET_CLAIM_LOG: "https://x.larksuite.com/sheets/shtTest01?sheet=first1" };
  resetTokenCache(); initEnv(w.env); resetExportCache();
  const storage = w.storage = new Storage();
  w.restart = () => { w.book = new ClaimBookWithOld({ storage, base: claimBase(w.workerEnv), sheet: claimSheet(w.workerEnv), oldSheet: claimSheet(w.workerEnv, OLD_COLUMNS), ...(tabRows ? { tabRows } : {}) }); };
  w.restart();
  w.workerEnv.CLAIM_LOG = { idFromName: (name) => name, get: () => ({ ask: async (what, input) => structuredClone(await answer(w.book, what, input)) }) };
  // The clean-up Worker: nothing was deleted yet.
  w.workerEnv.CASE_CLEANUP_OBJECT = { idFromName: (name) => name, get: () => ({ ask: async () => ({ ok: true, rows: [], next: "" }) }) };
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    if (url.startsWith(URL_)) {
      if (w.down.worker) throw new TypeError("fetch failed");
      const response = await handleRequest(new Request(url, options), w.workerEnv);
      if (w.down.answers) throw new TypeError("the answer was lost");
      return response;
    }
    if (url.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/sheets/v2/")) {
      const path = url.split("/shtTest01/")[1], method = options.method || "GET", { sheet } = w;
      sheet.calls.push({ path, method, body });
      if (w.down.sheet) return json({ code: 90235, msg: "busy" });
      if (sheet.busy++) sheet.overlap += 1;
      try { await new Promise((resolve) => setImmediate(resolve)); return await sheet.fail?.(path, () => json({ code: 0, data: sheet.answer(path, method, body) })) || json({ code: 0, data: sheet.answer(path, method, body) }); } finally { sheet.busy -= 1; }
    }
    if (url.startsWith("https://open.larksuite.com/")) return baseTable(url, options.method || "GET", body);
    throw new Error(`unexpected call: ${url}`);
  };

  // ---- what happens ----
  w.pass = async (ms) => { const end = w.now + ms; while (storage.alarmAt !== null && storage.alarmAt <= end) { w.now = Math.max(w.now, storage.alarmAt); storage.alarmAt = null; await w.book.run(); } w.now = end; };
  const post = async (body, env) => { const response = await claimHandler({ httpMethod: "POST", env, headers: {}, body: JSON.stringify(body) }); return { status: response.statusCode, ...JSON.parse(response.body) }; };
  const event = (over) => ({ agentName: "Amy", username: "player1", brand: "RM", caRecordId: "recCaseA", accountKey: "lc1", eventTime: w.now += 1_000, chatId: "CHATA", caseChatId: "CHATA", threadId: "THA", ...over });
  w.claim = (amount = 18, { program = "ltvTest", atl, env = w.env, ...over } = {}) => post(event({ claim: { program, label: "x", source: "x", inquiry: "LTV", amount: String(amount), ...(atl ? { atlApprovedBy: atl } : {}) }, ...over }), env);
  w.undo = ({ env = w.env, ...over } = {}) => post(event({ remove: true, ...over }), env);
  w.send = post;
  w.lines = () => w.book.all("SELECT * FROM lines ORDER BY at, seq");
  w.short = (rows) => rows.map((row) => `${row.program}:${row.amount}`);
  w.baseShort = () => [...w.base.values()].map(({ fields: f }) => `${f.Program}:${f.Amount}`);
  w.script = async (mode = "check", yes = "YES") => { w.log = []; w.asked = 0; return claimLog({ url: URL_, secret: SECRET, mode, pause: async (ms) => { w.now += ms; }, log: (text) => w.log.push(text), question: async () => { w.asked += 1; return yes; } }); };
  w.export = async (env = w.env) => { resetExportCache(); const r = await exportHandler({ httpMethod: "GET", headers: { "x-export-key": "export-key" }, env, queryStringParameters: { from: "2026-12-01", to: "2026-12-31", account: "all", part: "cases" } }); return JSON.parse(r.body); };
  w.case = (chatId = "CHATA", over = {}) => w.row({ Username: "player1", Brand: "RM", "Agent Name": "Amy", Inquiry: ["LTV"], Status: "Given", "Chat ID": chatId, "Thread ID": "THA", "LiveChat Account": "lc1", ...over }, { id: chatId === "CHATA" ? "recCaseA" : undefined, table: w.cases });
  return w;
}
