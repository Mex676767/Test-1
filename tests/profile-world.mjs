// A fake Lark (tables in memory) with the real widget endpoints and the real profile Worker on top. Never calls anything real.
import { DatabaseSync } from "node:sqlite";
import { initEnv } from "../functions/_lib/lark.js";
import { resetTokenCache } from "../functions/_lib/lark.js";
import { initEnv as initLiveChat } from "../functions/_lib/livechat.js";
import { handler as record } from "../functions/lark-record.js";
import { forgetAdminLogins } from "../functions/_lib/admin-login.js";
import { forgetProfileAccess } from "../functions/_lib/profile-access.js";
import { forgetSwitches } from "../functions/_lib/profile-server.js";
import { PlayerLedger } from "../profile-server/src/ledger.js";
import { ProfileHub } from "../profile-server/src/hub.js";
import { profileLark } from "../profile-server/src/lark-profile.js";
import { inquirySheet, inquiryTable } from "../profile-server/src/lark-inquiry.js";
import { INQUIRY_COLUMNS } from "../functions/_lib/inquiry-groups.js";
import { dailyOf } from "../profile-server/src/daily-check.js";
import { ClaimBookWithOld } from "../claim-server/src/old-claims.js";
import { answer as claimAnswer } from "../claim-server/src/routes.js";
import { handleRequest } from "../profile-server/src/routes.js";
import { datesOn } from "../profile-server/src/date-check.js";
import { claimSource } from "../profile-server/src/start-total.js";

export const SECRET = "test-profile-secret-0123456789-0123456789";
const SERVER = "https://profile.test";
export const T = { ca: "tblCustomer1", pnl: "tblPnl00001", TC: "tblProfileTC", ZYRA: "tblProfileZY", log: "tblClaimLog1", logins: "tblLogins001", inquiry: "tblInquiry01" };
const HOUR = 3_600_000;
export const AT = Date.parse("2026-12-30T10:00:00+08:00");
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class Storage {
  constructor() {
    this.map = new Map(); this.alarmAt = null; this.sqlWrites = 0;
    // A Durable Object's SQL is SQLite; so is this one.
    const db = new DatabaseSync(":memory:");
    this.sql = { exec: (query, ...values) => {
      if (values.length > 100) throw new Error("too many SQL variables");
      const statement = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) { const rows = statement.all(...values).map((row) => ({ ...row })); return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 }; }
      const { changes } = statement.run(...values); if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) this.sqlWrites += Number(changes);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(changes) || 0 };
    } };
  }
  async get(key) { if (!Array.isArray(key)) return structuredClone(this.map.get(key)); return new Map(key.filter((k) => this.map.has(k)).map((k) => [k, structuredClone(this.map.get(k))])); }
  async put(key, value) { const all = typeof key === "string" ? { [key]: value } : key; if (Object.keys(all).length > 128) throw new Error("too many keys"); for (const [k, v] of Object.entries(all)) this.map.set(k, structuredClone(v)); }
  async delete(key) { if (Array.isArray(key) && key.length > 128) throw new Error("too many keys"); for (const k of [].concat(key)) this.map.delete(k); }
  async list({ prefix = "", limit = Infinity } = {}) { return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit).map(([k, v]) => [k, structuredClone(v)])); }
  async setAlarm(at) { this.alarmAt = at; }
  async getAlarm() { return this.alarmAt; }
  async deleteAlarm() { this.alarmAt = null; }
}
export class Kv {
  constructor() { this.map = new Map(); this.fail = false; }
  async get(key) { return this.map.get(key) ?? null; }
  async getWithMetadata(key) { return { value: this.map.get(key) ?? null, metadata: null }; }
  async put(key, value) { if (this.fail) throw new Error("kv down"); this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", limit = 1000 } = {}) { const names = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit); return { keys: names.map((name) => ({ name })), list_complete: true }; }
}

// A fake Lark Sheet: tabs with lines of cells. A cell keeps text as text and numbers as numbers, like Lark does with a value
// in quotes; a number-like text on a cell without the text format loses its zeros, which is what the app has to prevent.
export const HEADER = ["Date", "Time", "Brand", "Username", "Inquiry", "Count", "Case ID"];
class Sheet {
  constructor() { this.tabs = [this.tab("0pqEcv", "Inquiry Log 1", 0, 200, 7)]; this.tabs[0].lines[0] = [...HEADER]; this.calls = []; this.fail = null; this.busy = 0; this.overlap = 0; }
  tab(id, title, index, rows, columns) { return { id, title, index, rows, columns, lines: [], formats: new Map() }; }
  // An old row, as the owner filled it in.
  old(day, time, brand, username, inquiry, count = 1, caseId = null) { const line = [Date.parse(`${day}T00:00:00Z`) / 86_400_000 + 25_569, time, brand, username, inquiry, count, caseId]; const { lines } = this.tabs[0]; lines.push(line); return lines.length; }
  rows(title = "Inquiry Log 1") { return (this.tabs.find((tab) => tab.title === title)?.lines || []).slice(1).map((line) => [...(line || [])]); }
  parse(range) { const [, id, c1, r1, c2, r2] = range.match(/^(\w+)!([A-Z])(\d+):([A-Z])(\d+)$/); return { tab: this.tabs.find((tab) => tab.id === id), c1: c1.charCodeAt(0) - 65, c2: c2.charCodeAt(0) - 65, r1: Number(r1), r2: Number(r2) }; }
  read(range) { const { tab, c1, c2, r1, r2 } = this.parse(range); if (r1 > tab.rows) throw new Error("out of the sheet"); return Array.from({ length: Math.min(r2, tab.rows) - r1 + 1 }, (_, i) => Array.from({ length: c2 - c1 + 1 }, (_c, j) => tab.lines[r1 - 1 + i]?.[c1 + j] ?? null)); }
  put({ range, values }) {
    const { tab, c1, r1, r2 } = this.parse(range); if (r2 > tab.rows || values.length !== r2 - r1 + 1) throw new Error("out of the sheet");
    values.forEach((row, i) => row.forEach((value, j) => { const line = (tab.lines[r1 - 1 + i] ||= []), at = `${c1 + j}:${r1 + i}`; line[c1 + j] = typeof value === "string" && /^\d+$/.test(value) && tab.formats.get(at) !== "@" ? Number(value) : value; }));
  }
  async answer(path, method, body) {
    const call = { path, method, body }; this.calls.push(call);
    const run = () => {
      if (path === "metainfo") return { sheets: this.tabs.map((tab) => ({ sheetId: tab.id, title: tab.title, index: tab.index, rowCount: tab.rows, columnCount: tab.columns })) };
      if (path.startsWith("values/")) return { valueRange: { values: this.read(decodeURIComponent(path.slice(7).split("?")[0])) } };
      if (path.startsWith("values_batch_get")) return { valueRanges: decodeURIComponent(path.match(/ranges=([^&]+)/)[1]).split(",").map((range) => ({ values: this.read(range) })) };
      if (path === "styles_batch_update") { for (const { ranges, style } of body.data) for (const range of ranges) { const { tab, c1, c2, r1, r2 } = this.parse(range); if (r2 > tab.rows) throw new Error("out of the sheet"); for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) tab.formats.set(`${c}:${r}`, style.formatter); } return {}; }
      if (path === "values_batch_update") { for (const item of body.valueRanges) this.put(item); return {}; }
      const tab = this.tabs.find((one) => one.id === body.dimension?.sheetId);
      if (path === "dimension_range" && method === "POST") { tab.rows += body.dimension.length; return {}; }
      if (path === "dimension_range") { if (body.dimension.majorDimension !== "COLUMNS") throw new Error("rows are never deleted"); tab.columns -= body.dimension.endIndex - body.dimension.startIndex + 1; return {}; }
      if (path === "sheets_batch_update") { const { title, index } = body.requests[0].addSheet.properties; const made = this.tab(`tab${this.tabs.length + 1}`, title, index, 200, 20); this.tabs.push(made); return { replies: [{ addSheet: { properties: { sheetId: made.id, title, index } } }] }; }
      throw new Error(`unknown sheet call ${path}`);
    };
    if (this.busy++) this.overlap += 1;
    try { await new Promise((resolve) => setImmediate(resolve)); const special = await this.fail?.(call, run); return special || json({ code: 0, data: run() }); } finally { this.busy -= 1; }
  }
}

export async function world(t, { write = true, read = false, seeded = true, server = true, inquiries = false, daily = false, dates = false, tabRows } = {}) {
  const realNow = Date.now, realFetch = globalThis.fetch, started = realNow();
  const w = { offset: 0, tables: {}, columns: {}, calls: [], sent: [], down: false, onLark: null, serverDown: false, background: [], kv: new Kv(), sheet: new Sheet() };
  const clock = () => AT + w.offset + (realNow() - started);
  Date.now = clock;
  t.after(() => { Date.now = realNow; globalThis.fetch = realFetch; });
  let ids = 0;
  w.row = (table, fields, { id = `rec${String(++ids).padStart(8, "0")}`, createdAt = clock(), modifiedAt = createdAt } = {}) => { (w.tables[table] ||= new Map()).set(id, { record_id: id, fields: { ...fields }, created_time: createdAt, last_modified_time: modifiedAt }); return id; };
  const words = (value) => (value === null || value === undefined ? "" : typeof value === "object" ? String(value.text ?? value) : String(value));
  // "Left Secret Wallet" is a live formula: the wallet minus every claim in Customer Approaching.
  const shown = (table, row) => {
    const { fields } = row; const out = { ...fields };
    const claims = (username, brand) => [...(w.tables[T.ca]?.values() || [])].filter(({ fields: f }) => f["Claim Secret"] && f.Username === username && f.Brand === brand).reduce((sum, { fields: f }) => sum + (f["Released amount"] || 0), 0);
    // w.newFormula: from the day the owner changes it, it is the wallet plus the Total Claim of the profile rows.
    if (table === T.pnl && w.newFormula) out["Left Secret Wallet"] = Math.round((fields["Secret Wallet"] + [T.TC, T.ZYRA].flatMap((name) => [...(w.tables[name]?.values() || [])]).filter(({ fields: p }) => String(p.Username).toLowerCase() === String(fields.Username).toLowerCase() && p.Brand === fields.Brand).reduce((sum, { fields: p }) => sum + (p["Total Claim"] || 0), 0)) * 100) / 100;
    else if (table === T.pnl) out["Left Secret Wallet"] = Math.round((fields["Secret Wallet"] - claims(String(fields.Username).toLowerCase(), fields.Brand)) * 100) / 100;
    if (table === T.TC || table === T.ZYRA) {
      const pnl = [...(w.tables[T.pnl]?.values() || [])].find(({ fields: p }) => String(p.Username).toLowerCase() === String(fields.Username).toLowerCase() && p.Brand === fields.Brand);
      if (pnl && !("Current SW" in fields)) out["Current SW"] = { type: 2, value: [pnl.fields["Secret Wallet"]] };
    }
    return { ...row, fields: out };
  };
  // The searches go to Lark from the queue's server, all other calls count for the alarm that makes them.
  const lark = async (url, options) => {
    if (w.alarmCalls !== null && !url.endsWith("/records/search") && !/\/records\/search\?/.test(url)) { w.alarmCalls += 1; w.mostCalls = Math.max(w.mostCalls, w.alarmCalls); if (w.alarmCalls > 50) { w.overLimit = true; throw new Error("Too many subrequests."); } }
    if (url.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t", expire: 7200 });
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes("/sheets/v2/")) return w.down ? json({ code: 90235, msg: "busy" }) : w.sheet.answer(url.split("/shtTest01/")[1], options.method || "GET", options.body ? JSON.parse(options.body) : null);
    const [, table, rest = ""] = pathname.match(/tables\/([^/]+)\/(.*)$/);
    const method = options.method || "GET", body = options.body ? JSON.parse(options.body) : {};
    const rows = (w.tables[table] ||= new Map());
    const call = { table, method, rest, body, kind: rest === "fields" ? "fields" : rest.endsWith("search") ? "search" : method === "PUT" ? "update" : rest.endsWith("batch_update") ? "batch" : rest.endsWith("batch_create") ? "createMany" : rest.endsWith("batch_get") ? "getMany" : rest.endsWith("batch_delete") ? "deleteMany" : method === "POST" ? "create" : "get" };
    w.calls.push(call);
    if (w.down) return json({ code: 1255040, msg: "internal server error" }, 500);
    const run = () => {
      if (call.kind === "fields") return json({ code: 0, data: { items: w.columns[table] || [] } });
      if (call.kind === "search") {
        const found = [...rows.values()].filter((row) => (body.filter?.conditions || []).every(({ field_name: name, operator, value: [value] }) => (operator === "contains" ? words(row.fields[name]).toLowerCase().includes(value.toLowerCase()) : words(row.fields[name]) === value)));
        const from = Number(searchParams.get("page_token")) || 0, size = Number(searchParams.get("page_size"));
        return json({ code: 0, data: { items: found.slice(from, from + size).map((row) => shown(table, row)), total: found.length, has_more: found.length > from + size, page_token: String(from + size) } });
      }
      if (call.kind === "createMany") {
        const token = searchParams.get("client_token"), again = [...rows.values()].filter((row) => row.token === token);
        const made = again.length ? again : body.records.map(({ fields }) => { const row = rows.get(w.row(table, structuredClone(fields))); row.token = token; return row; });
        return json({ code: 0, data: { records: made.map((row) => ({ record_id: row.record_id, fields: structuredClone(row.fields) })) } });
      }
      if (call.kind === "create") {
        const token = searchParams.get("client_token");
        const again = token && [...rows.values()].find((row) => row.token === token);
        const id = again ? again.record_id : w.row(table, body.fields);
        rows.get(id).token = token;
        return json({ code: 0, data: { record: { record_id: id, fields: body.fields } } });
      }
      if (call.kind === "batch") { for (const item of body.records) { if (!rows.has(item.record_id)) return json({ code: 1254043, msg: "RecordIdNotFound" }); } for (const item of body.records) Object.assign(rows.get(item.record_id).fields, item.fields); return json({ code: 0, data: {} }); }
      if (call.kind === "getMany") return json({ code: 0, data: { records: body.record_ids.filter((id) => rows.has(id)).map((id) => shown(table, rows.get(id))), absent_record_ids: body.record_ids.filter((id) => !rows.has(id)) } });
      // Like Lark: one row that is not there, and nothing is deleted.
      if (call.kind === "deleteMany") { if (body.records.length > 500 || body.records.some((id) => !rows.has(id))) return json({ code: 1254043, msg: "RecordIdNotFound" }); for (const id of body.records) rows.delete(id); return json({ code: 0, data: {} }); }
      const row = rows.get(rest.split("/")[1]);
      if (!row) return json({ code: 1254043, msg: "RecordIdNotFound" });
      if (call.kind === "update") { for (const [name, value] of Object.entries(body.fields)) { if (value === null) delete row.fields[name]; else row.fields[name] = value; } row.last_modified_time = clock(); return json({ code: 0, data: { record: row } }); }
      return json({ code: 0, data: { record: shown(table, row) } });
    };
    const special = await w.onLark?.(call, run);
    return special || run();
  };

  const env = w.env = {
    LARK_APP_ID: "app", LARK_APP_SECRET: "app-secret", LARK_BASE_APP_TOKEN: "base", LARK_TABLE_CUSTOMER_APPROACHING: T.ca, LARK_TABLE_PNL: T.pnl,
    LARK_TABLE_PROFILE_TC: T.TC, LARK_TABLE_PROFILE_ZYRA: T.ZYRA, LARK_TABLE_BONUS_CLAIM_LOG: T.log, LARK_TABLE_AGENT_LOGINS: T.logins, LARK_TABLE_PLAYER_INQUIRY: T.inquiry, LARK_SHEET_INQUIRY_TOKEN: "shtTest01", LARK_SHEET_INQUIRY_TAB: "0pqEcv", UNKNOWN_TICKS: w.kv,
    ...(server ? { PROFILE_SERVER_URL: SERVER, PROFILE_SECRET: SECRET } : {}),
  };
  resetTokenCache(); forgetAdminLogins(); forgetProfileAccess(); initEnv(env); initLiveChat({ LIVECHAT_PAT: "pat-1", LIVECHAT_PAT_2: "pat-2" });

  // The Worker, with the two kinds of Durable Object in memory.
  const objects = w.objects = new Map();
  const background = (promise) => { w.background.push(promise.catch((error) => { w.failed = error; })); };
  const workerEnv = { ...env };
  const hubStorage = w.hubStorage = new Storage();
  // The real claim database, filled in by the test: a claim or an undo of the log, and an old claim.
  const claimBook = w.claimBook = new ClaimBookWithOld({ storage: new Storage(), base: null, sheet: null, oldSheet: null, now: clock });
  await claimBook.setState({ copied: true });
  w.claimDown = false; w.claimCalls = 0;
  workerEnv.CLAIM_LOG = { idFromName: (n) => n, get: () => ({ ask: async (what, input) => { w.claimCalls += 1; if (w.claimDown) throw new Error("claims down"); return structuredClone(await claimAnswer(claimBook, what, input)); } }) };
  w.claimLine = (caseId, amount, over = {}) => claimBook.add({ chat: "CHAT1", thread: `TH-${caseId}`, account: "lc1", agent: "Amy", brand: "RM", program: "ltvTest", inquiry: "TOP LTV", amount, at: clock() - HOUR, case_id: caseId, atl: "", ...over }, {});
  let olds = 0;
  w.oldClaim = (amount, over = {}) => { const row = { case_id: `recOld${String(++olds).padStart(6, "0")}`, chat: "CHAT1", thread: `TO-${olds}`, account: "", agent: "Amy", brand: "RM", program: "", inquiry: "TOP P&L", amount, at: 1, atl: "", username: "player1", source: "July", note: "", ...over }, names = Object.keys(row); claimBook.sql.exec(`INSERT INTO old_claims (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...Object.values(row)); return row.case_id; };
  w.dailyOn = daily;
  w.datesOn = (on) => { workerEnv.PROFILE_BONUS_DATES = on ? "on" : "off"; forgetSwitches(); }; w.datesOn(dates);
  const makeHub = () => new ProfileHub({ storage: hubStorage, daily: dailyOf({ ...workerEnv, DAILY_CHECK: w.dailyOn ? "on" : "off", DAILY_CHECK_TABLES: T.ca, DAILY_CHECK_REPLACED: w.replaced || "" }), lark: profileLark(workerEnv), inquiries: { table: inquiryTable(workerEnv), sheet: inquirySheet(workerEnv), ...(tabRows ? { tabRows } : {}) }, wake: (player) => ledgerFor(player.key).run(), datesOf: async (player) => structuredClone(await ledgerFor(player.key).dateLook({ player, what: "look", wake: true })), now: clock, background });
  // `oldHeld`: the old rows wait, so a test can look at the time before they are in.
  const heldHub = () => { const hub = makeHub(), { oldDue } = hub.book; hub.book.oldDue = async function () { return w.oldHeld ? 0 : oldDue.call(this); }; return hub; };
  w.hub = heldHub();
  w.restart = () => { w.hub = heldHub(); };
  const ledgerFor = w.ledgerFor = (key, { restart = false } = {}) => {
    const kept = objects.get(key);
    if (kept && !restart) return kept.ledger;
    const storage = kept?.storage || new Storage();
    const hub = { switches: () => w.hub.switches(), find: (p) => w.hub.find(p), keepRow: async (p, r) => w.hub.keepRow(p, r), report: (item) => w.hub.report(item), clear: (id) => w.hub.clear(id), only: (p, id) => w.hub.only(p, id), knowCases: async (p, ids) => { if (w.hubDown) throw new Error("hub down"); return w.hub.knowCases(p, ids); } };
    const ledger = new PlayerLedger({ storage, lark: profileLark({ ...workerEnv, DAILY_CHECK_TABLES: T.ca }), claims: (player, cases) => claimSource({ ...workerEnv, DAILY_CHECK_REPLACED: w.replaced || "" })(player, cases), hub, now: clock, background, bonusDates: datesOn(workerEnv) });
    objects.set(key, { ledger, storage });
    return ledger;
  };
  const hubStub = new Proxy({}, { get: (_, name) => (name === "then" ? undefined : name === "inquiries" ? (what, ...input) => w.hub.book[what](...input).catch((error) => { if (error.status === 400) return { refused: error.message }; throw error; })
    : name === "inquiryReport" ? async (query) => w.hub.reportOf(query) : name === "inquiryDetail" ? async (query, how) => w.hub.detail(query, how) : name === "inquiryOptions" ? async () => w.hub.options()
    : name === "checkStart" ? (mode) => w.hub.daily.start(mode).catch((error) => { if (error.status === 400) return { refused: error.message }; throw error; })
    : name === "checkResult" ? (id) => w.hub.daily.result(id) : name === "checkResolve" ? (id, how) => w.hub.daily.resolve(id, how)
    : name === "inquiriesGoLive" ? (input) => w.hub.inquiriesGoLive(input).catch((error) => { if (error.status === 400) return { refused: error.message }; throw error; })
    : (...args) => w.hub[name](...args)) });
  Object.assign(workerEnv, { PROFILE_HUB: { idFromName: (n) => n, get: () => hubStub }, PROFILE_PLAYER: { idFromName: (n) => n, get: (key) => ({ ask: async (what, input) => structuredClone(await ledgerFor(key)[what](input)) }) } });

  w.workerEnv = workerEnv;
  w.livechat = null; w.alarmCalls = null; w.mostCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    if (url.startsWith(SERVER)) {
      if (w.serverDown) throw new TypeError("fetch failed");
      if (w.serverHangs) return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
      w.sent.push({ what: url.slice(SERVER.length + 1), body: JSON.parse(options.body || "{}") });
      return handleRequest(new Request(url, options), workerEnv);
    }
    if (url.startsWith("https://open.larksuite.com/")) return lark(url, options);
    if (w.livechat) return w.livechat(url, options);
    throw new Error(`unexpected call: ${url}`);
  };

  w.settle = async () => { for (let n = -1; n !== w.background.length;) { n = w.background.length; await Promise.all(w.background); await new Promise((resolve) => setImmediate(resolve)); } if (w.failed) throw w.failed; };
  // Time passes: every alarm that comes due rings, in order.
  w.pass = async (ms) => {
    const end = clock() + ms;
    for (let guard = 0; guard < 5_000; guard++) {
      const due = [...[...objects.values()].map(({ storage, ledger }) => ({ storage, ring: () => ledger.run() })), { storage: hubStorage, ring: async () => { w.alarmCalls = 0; try { await w.hub.alarm(); } finally { w.alarmCalls = null; } if (w.overLimit) throw new Error("one alarm made more than 50 calls"); } }]
        .filter(({ storage }) => storage.alarmAt !== null && storage.alarmAt <= end).sort((a, b) => a.storage.alarmAt - b.storage.alarmAt)[0];
      if (!due) break;
      if (due.storage.alarmAt > clock()) w.offset += due.storage.alarmAt - clock();
      due.storage.alarmAt = null;
      await due.ring(); await w.settle();
    }
    if (end > clock()) w.offset += end - clock();
  };
  if (seeded) await hubStorage.put({ seeded: { at: clock(), claims: 0 }, counts: { TC: { rows: 0, at: 1 }, ZYRA: { rows: 0, at: 1 } }, copiedAt: clock() });
  if (write) await w.hub.setSwitch({ name: "write", on: true, by: "admin@x.test" });
  if (read) await w.hub.setSwitch({ name: "read", on: true, by: "admin@x.test" });
  if (inquiries) { await hubStorage.put("inquiriesReady", { at: 1 }); await w.hub.setSwitch({ name: "inquiries", on: true, by: "admin@x.test" }); }
  forgetSwitches();

  // A request to the Worker, as the admin page's server makes it.
  w.api = async (what, body = {}) => { const answer = await handleRequest(new Request(`${SERVER}/${what}`, { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) }), workerEnv); await w.settle(); return answer.json(); };
  // ---- what an agent does ----
  w.event = (body, extra = {}) => ({ httpMethod: "POST", headers: {}, env, body: JSON.stringify(body), waitUntil: background, ...extra });
  w.player = (over = {}) => w.row(over.table || T.ZYRA, { Username: "player1", Brand: "RM", "Total Claim": -500, "Balance SW": 1500, "Total Bonuses Claimed": 10, "Grace Period": 4, "TOP LTV": 1, ...over.fields }, { createdAt: Date.parse("2026-12-28T20:00:00+08:00"), ...over });
  w.inPnl = (over = {}) => w.row(T.pnl, { Username: "player1", Brand: "RM", "Secret Wallet": 2000, "Title name": "Mr. Tan", ...over });
  w.openCase = (over = {}, at = {}) => w.row(T.ca, { Username: "player1", Brand: "RM", "Agent Name": "Amy", ...over }, at);
  w.save = async (recordId, over = {}) => {
    const row = w.tables[T.ca].get(recordId)?.fields || {};
    const response = await record(w.event({ recordId, agentName: "Amy", username: row.Username, brand: row.Brand, inquiry: ["Grace Period"], status: "Given", releasedAmount: "RM18", claimSecret: true, ...over }));
    return { status: response.statusCode, ...JSON.parse(response.body) };
  };
  w.undo = (recordId) => w.save(recordId, { unclaim: true });
  w.profile = (id, table = T.ZYRA) => w.tables[table].get(id).fields;
  w.profiles = (table = T.ZYRA) => [...(w.tables[table]?.values() || [])].map((row) => row.fields);
  // A row of the Player Inquiry table, and what must always be true for it.
  w.inquiryRow = (username = "player1", brand = "RM") => {
    const rows = [...(w.tables[T.inquiry]?.values() || [])].filter((row) => row.fields.Username === username && row.fields.Brand === brand);
    if (rows.length > 1) throw new Error("two rows for one player");
    const fields = rows[0]?.fields;
    if (fields && fields["Total Inquiries"] !== INQUIRY_COLUMNS.reduce((sum, name) => sum + (fields[name] || 0), 0)) throw new Error("Total Inquiries is not the sum of the 30 columns");
    return fields ? Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== 0)) : null;
  };
  w.counted = (username = "player1") => w.hub.all("SELECT inquiry, count FROM inquiries WHERE username = ? ORDER BY id", username).map((row) => `${row.inquiry}:${row.count}`);
  // Time goes by until all old rows of the sheet are in the database.
  w.oldIn = async () => {
    w.oldHeld = false;
    if (!(await w.hub.book.load()).end) await w.hub.inquiriesGoLive({ by: "a" });
    await w.hub.inquiriesAdded({ epoch: (await w.hub.switches()).inquiryEpoch });
    const from = clock(); while (!(await w.hub.book.load()).done) { if (clock() - from > 5 * 86_400_000) throw new Error("the old rows do not get in"); await w.pass(60_000); }
    return clock() - from;
  };
  w.writes = () => w.calls.filter((call) => [T.TC, T.ZYRA].includes(call.table) && ["update", "create", "batch"].includes(call.kind));
  return w;
}
