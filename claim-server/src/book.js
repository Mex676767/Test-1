// The Bonus Claim Log. This database is the main record: one row for every claim and every undo. A line is never changed
// and never deleted; an undo is a line of its own with a minus amount. From here each line goes to
//   the Lark Sheet  -> a copy for people to read
//   the Base table  -> only while state.base is "on" (the test period)
// and lines that another site wrote into the Base table are picked up from there, so nothing depends on that site.
//
// SQL tables:
//   lines -> one line. key = account, chat, thread, program and claim time: the same event is one line, however often it is sent.
//            origin = its Base record ID when it came from there ('' = it was saved here first)
//            base_id = its row in the Base table ('' = none that we know of); base 1 = still has to go there
//            tab, line = its place in the sheet, given out BEFORE it is written; sheet 1 = still has to be written
//   undos -> an undo as the agent pressed it. The amounts are worked out from every line up to that moment, also when it has
//            to wait, so a claim made after it is never undone. done 0 = still to do
// Storage "state": { base, copied, readers, tab, sweptDay, sweepToken }; "trouble": what did not work last time, for the check.
import { claimFields } from "../../functions/_lib/claim-history.js";
import { atlName } from "../../functions/_lib/atl.js";
import { isTrainingRecord } from "../../functions/_lib/training.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { COLUMNS, READ_ROWS } from "./lark-claims.js";

export const SEND_AFTER_MS = 3_000; // short: until a claim is in the Base table, the other site cannot undo it
export const POLL_MS = 5 * 60_000; // how often the Base table is read for lines of another site
const RETRY_MS = 60_000;
const DAY_MS = 86_400_000, GMT8 = 8 * 3_600_000;
export const TAB_CELLS = 1_990_000; // Lark allows 2,000,000 cells in one tab, empty ones too
export const TAB_ROWS = Math.floor(TAB_CELLS / COLUMNS.length); // 180,909
const FIRST_TAB = "Claim Log 1"; // the owner's own tab. The file also has tabs of the Player Inquiry log: those are never read or written
// Small steps: on the free plan one run has little computing time and at most 50 outside calls.
const SHEET_BATCH = 200, BASE_BATCH = 8, SWEEP_PAGES = 2, POLL_PAGES = 10, SHEET_ROUNDS = 4;
const UNDO_TRIES = 30; // after about half an hour without the Base table, an undo goes by this database alone
const UNDO_WINDOW_MS = 10; // an undo that needs a second line gets the next millisecond

const NAMES = ["chat", "thread", "account", "agent", "brand", "program", "inquiry", "amount", "at", "case_id", "atl"]; // like COLUMNS
// An index with a WHERE is only used by a search that says exactly the same WHERE. Without it every search reads the whole table.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lines (seq INTEGER PRIMARY KEY, key TEXT NOT NULL, origin TEXT NOT NULL, base_id TEXT NOT NULL,
    chat TEXT NOT NULL, thread TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, brand TEXT NOT NULL, program TEXT NOT NULL,
    inquiry TEXT NOT NULL, amount REAL, at INTEGER NOT NULL, case_id TEXT NOT NULL, atl TEXT NOT NULL, created INTEGER NOT NULL,
    base INTEGER NOT NULL, tries INTEGER NOT NULL, sheet INTEGER NOT NULL, tab TEXT NOT NULL, line INTEGER NOT NULL)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS lines_key ON lines (key)",
  "CREATE UNIQUE INDEX IF NOT EXISTS lines_base_id ON lines (base_id) WHERE base_id <> ''",
  "CREATE INDEX IF NOT EXISTS lines_chat ON lines (chat)",
  "CREATE INDEX IF NOT EXISTS lines_case ON lines (case_id)",
  "CREATE INDEX IF NOT EXISTS lines_to_base ON lines (base) WHERE base = 1",
  "CREATE INDEX IF NOT EXISTS lines_to_sheet ON lines (sheet) WHERE sheet = 1",
  "CREATE UNIQUE INDEX IF NOT EXISTS lines_place ON lines (tab, line) WHERE line > 0",
  `CREATE TABLE IF NOT EXISTS undos (seq INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
    at INTEGER NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, brand TEXT NOT NULL, tries INTEGER NOT NULL, done INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS undos_case ON undos (case_id)",
  "CREATE INDEX IF NOT EXISTS undos_todo ON undos (done) WHERE done = 0",
];
const START = { base: "on", copied: false, readers: false, tab: "", sweptDay: 0, sweepToken: "" };

export const bad = (message) => Object.assign(new Error(message), { status: 400 });
export const cell = (value) => (Array.isArray(value) ? value.map(cell).join("") : value && typeof value === "object" ? String(value.text ?? "") : String(value ?? "")).trim();
export const isEmpty = (row) => row.every((value) => cell(value) === "");
const numberOf = (value) => { const text = cell(value).replace(/,/g, ""); return text !== "" && Number.isFinite(Number(text)) ? Number(text) : null; };
const round = (amount) => Math.round(amount * 100) / 100;
export const cents = (amount) => Math.round((amount || 0) * 100);
const keyOf = (line) => JSON.stringify([line.account, line.chat, line.thread, line.program, line.at]);
export const monthOf = (at) => (at > 0 ? new Date(at + GMT8).toISOString().slice(0, 7) : "no date");
export const marks = (list) => list.map(() => "?").join(", ");
export const parts = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
// A sheet counts days from 30/12/1899, on Malaysia's clock.
const serialOf = (at) => (at > 0 ? (at + GMT8) / DAY_MS + 25_569 : null);
const timeOf = (serial) => (serial === null ? 0 : Math.round((serial - 25_569) * DAY_MS) - GMT8);

// A row of the Base table or of the sheet, as a line.
function lineOfFields(fields) {
  const text = (name) => toDisplay(fields[name]).trim();
  return Object.fromEntries(COLUMNS.map((name, i) => [NAMES[i], name === "Amount" ? numberOf(text(name)) : name === "Claim Time" ? Number(text(name)) || 0 : text(name)]));
}
export function lineOfCells(cells) {
  return Object.fromEntries(NAMES.map((name, i) => [name, name === "amount" ? numberOf(cells[i]) : name === "at" ? timeOf(numberOf(cells[i])) : cell(cells[i])]));
}
export const cellsOf = (line) => NAMES.map((name) => (name === "at" ? serialOf(line.at) : line[name]));
// The columns that do not say the same. The sheet keeps a time less exactly, so within one second is the same.
export const differences = (a, b) => COLUMNS.filter((_, i) => { const name = NAMES[i]; return name === "at" ? Math.abs(a.at - b.at) >= 1_000 : name === "amount" ? (a.amount === null) !== (b.amount === null) || cents(a.amount) !== cents(b.amount) : a[name] !== b[name]; });

export class ClaimBook {
  constructor({ storage, base, sheet, now = () => Date.now(), tabRows = TAB_ROWS }) {
    Object.assign(this, { storage, base, sheet, now, tabRows, sql: storage.sql });
    this.turn = Promise.resolve();
    this.polledAt = 0;
    for (const statement of SCHEMA) this.sql.exec(statement);
  }
  all(query, ...values) { return this.sql.exec(query, ...values).toArray(); }
  one(query, ...values) { return this.all(query, ...values)[0]; }
  async state() { return { ...START, ...(await this.storage.get("state")) }; }
  async setState(change) { await this.storage.put("state", { ...(await this.state()), ...change }); }
  // Lark is asked by one job at a time.
  inTurn(job) { const run = this.turn.then(job); this.turn = run.catch(() => {}); return run; }
  async soon(ms = SEND_AFTER_MS) {
    const at = this.now() + ms, set = await this.storage.getAlarm();
    if (set === null || set > at) await this.storage.setAlarm(at);
  }

  // ---- a claim or an undo from the widget's server ----
  async save(body) {
    const { base } = await this.state();
    if (isTrainingRecord(body.caRecordId)) return { skipped: true };
    if (body.remove === true) return this.saveUndo(body);
    if (!body.claim || typeof body.claim !== "object" || !cell(body.claim.program)) throw bad("The claim is missing.");
    let fields;
    try { fields = claimFields(body, body.claim, { anyAge: true }); } catch (error) { throw bad(error.message); }
    const line = { ...lineOfFields(fields), atl: atlName(body.claim.atlApprovedBy) };
    const added = this.add(line, { base });
    if (added) await this.soon();
    return { existing: !added };
  }
  // false = this event is already there.
  add(line, { base = "off", origin = "", baseId = "", created = this.now(), key = keyOf(line) }) {
    if (this.one("SELECT seq FROM lines WHERE key = ?", key)) return false;
    this.sql.exec(`INSERT INTO lines (key, origin, base_id, ${NAMES.join(", ")}, created, base, tries, sheet, tab, line) VALUES (${marks([...Array(NAMES.length + 9)])})`,
      key, origin, baseId, ...NAMES.map((name) => line[name]), created, base === "on" ? 1 : 0, 0, 1, "", 0);
    // A claim that came late: an undo that was pressed after it has to look again.
    if (line.amount > 0) this.sql.exec("UPDATE undos SET done = 0 WHERE case_id = ? AND account = ? AND agent = ? AND at >= ? AND done = 1", line.case_id, line.account, line.agent, line.at);
    return true;
  }
  async saveUndo(body) {
    let fields;
    try { fields = lineOfFields(claimFields(body, { program: "undo", amount: 0 }, { anyAge: true })); } catch (error) { throw bad(error.message); }
    const { case_id: caseId, account, agent, at, chat, thread, brand } = fields;
    const key = JSON.stringify([account, caseId, agent, at]);
    const existing = !!this.one("SELECT seq FROM undos WHERE key = ?", key);
    if (!existing) this.sql.exec("INSERT INTO undos (key, case_id, account, agent, at, chat, thread, brand, tries, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)", key, caseId, account, agent, at, chat, thread, brand);
    if (!existing) await this.soon(1_000);
    return { existing };
  }
  // Another site may have written a claim of this case into the Base table a moment ago, so the case is read there first.
  async settleUndos() {
    let failed = null; // of the last case that could not be read
    for (const { case_id: caseId } of this.all("SELECT DISTINCT case_id FROM undos WHERE done = 0 LIMIT 10")) {
      let unread = false;
      if (this.base.configured()) {
        try {
          let token = "";
          do { const page = await this.base.ofCase(caseId, token); this.take(page.rows); token = page.next; } while (token);
        } catch (error) {
          failed = error; unread = true;
          this.sql.exec("UPDATE undos SET tries = tries + 1 WHERE case_id = ? AND done = 0", caseId);
        }
      }
      const { base } = await this.state();
      for (const undo of this.all("SELECT * FROM undos WHERE case_id = ? AND done = 0 ORDER BY at", caseId)) {
        if (unread && undo.tries < UNDO_TRIES) break; // the later ones wait for this one
        this.undo(undo, base);
      }
    }
    if (failed) throw failed;
  }
  undo(undo, base) {
    // What was open at the moment of the undo, but never more than what stayed open since: an undo that comes in after a later
    // one, or after one of the other site, does not take the same claim back a second time.
    const totals = new Map();
    for (const line of this.all("SELECT * FROM lines WHERE case_id = ? AND account = ? AND agent = ? ORDER BY at, seq", undo.case_id, undo.account, undo.agent)) {
      const program = line.program.replace(/^undo:/, ""), before = line.at <= undo.at + UNDO_WINDOW_MS;
      const total = totals.get(program) || (before ? { program, open: 0, amount: 0, inquiry: line.inquiry } : null);
      if (!total) continue; // only claimed later
      total.open = round(total.open + (line.amount || 0));
      total.amount = before ? total.open : Math.min(total.amount, total.open);
      totals.set(program, total);
    }
    for (const { program, amount, inquiry } of totals.values()) {
      if (!(amount > 0)) continue;
      const line = { chat: undo.chat, thread: undo.thread, account: undo.account, agent: undo.agent, brand: undo.brand, program: `undo:${program}`, inquiry, amount: -amount, at: undo.at, case_id: undo.case_id, atl: "" };
      while (!this.add(line, { base })) line.at += 1;
    }
    this.sql.exec("UPDATE undos SET done = 1 WHERE seq = ?", undo.seq);
  }

  // ---- the Base table ----
  byBaseId(recordId) { return this.one("SELECT * FROM lines WHERE base_id = ? AND base_id <> ''", recordId); }
  lastLine(tab) { return Math.max(1, this.one("SELECT MAX(line) AS n FROM lines WHERE tab = ? AND line > 0", tab).n || 0); }
  // Rows read from the Base table. A row we know is left alone; a line that was saved here first gets its record ID.
  take(rows) {
    const count = { added: 0, known: 0, empty: 0 };
    for (const { recordId, createdAt, fields } of rows) {
      if (this.byBaseId(recordId)) { count.known += 1; continue; }
      const line = lineOfFields(fields), same = this.one("SELECT seq, base_id FROM lines WHERE key = ?", keyOf(line));
      if (COLUMNS.every((name) => toDisplay(fields[name]).trim() === "")) { count.empty += 1; continue; }
      if (same && !same.base_id) { this.sql.exec("UPDATE lines SET base_id = ?, base = 0 WHERE seq = ?", recordId, same.seq); count.known += 1; continue; }
      // Two rows of the Base table for one event stay two lines: every row that is there is copied.
      this.add(line, { origin: recordId, baseId: recordId, created: createdAt || line.at, ...(same ? { key: `${keyOf(line)}#${recordId}` } : {}) });
      count.added += 1;
    }
    return count;
  }
  async sendBase() {
    if (!this.base.configured()) { if (this.waiting().base) throw new Error("LARK_TABLE_BONUS_CLAIM_LOG is not set in the claim log Worker."); return; }
    let failed = null, failures = 0;
    for (const line of this.all("SELECT * FROM lines WHERE base = 1 ORDER BY tries, seq LIMIT ?", BASE_BATCH)) {
      try {
        const recordId = await this.base.append(line);
        if (!recordId) throw new Error("The Base table gave no record ID.");
        this.sql.exec("UPDATE lines SET base = 0, base_id = ? WHERE seq = ?", recordId, line.seq);
      } catch (error) {
        failed = error;
        this.sql.exec("UPDATE lines SET tries = tries + 1 WHERE seq = ?", line.seq);
        if (++failures >= 3) break;
      }
    }
    if (failed) throw failed;
  }
  async poll() {
    let token = "", pages = 0, added = 0;
    do { const page = await this.base.since(this.now() - DAY_MS, token); added += this.take(page.rows).added; token = page.next; } while (token && ++pages < POLL_PAGES);
    this.polledAt = this.now();
    return added;
  }
  // Once a day, after 04:00, the whole Base table: a row that came in late, or without a time, is found as well.
  async sweep() {
    const state = await this.state(), day = Math.floor((this.now() + GMT8 - 4 * 3_600_000) / DAY_MS);
    if (state.sweptDay === day) return false;
    let token = state.sweepToken;
    try {
      for (let pages = 0; pages < SWEEP_PAGES; pages++) {
        const page = await this.base.page(token);
        this.take(page.rows); token = page.next;
        if (!token) { await this.setState({ sweptDay: day, sweepToken: "" }); return false; }
      }
    } catch (error) { if (state.sweepToken) await this.setState({ sweepToken: "" }); throw error; } // a page mark can get too old
    await this.setState({ sweepToken: token });
    return true;
  }
  // The first copy, one page for each request of the script. It can be done again: a row that is known is not added.
  copy({ pageToken }) {
    return this.inTurn(async () => {
      const page = await this.base.page(String(pageToken || ""));
      const count = this.take(page.rows);
      if (!page.next && !(await this.state()).copied) await this.setState({ copied: true });
      await this.soon(1_000);
      return { next: page.next, rows: page.rows.length, ...count };
    });
  }

  // ---- the alarm ----
  run() { return this.inTurn(() => this.round()); }
  async round() {
    await this.storage.setAlarm(this.now() + POLL_MS); // also when this run is cut off
    const { copied } = await this.state(), trouble = {};
    let more = false;
    const step = async (name, job) => { try { return await job(); } catch (error) { trouble[name] = String(error?.message || error).slice(0, 200); console.warn(name, trouble[name]); } };
    await step("undo", () => this.settleUndos());
    await step("base", () => this.sendBase());
    // Before the first copy nothing is read or written on our own: the old lines go into the sheet first, in order of time.
    if (copied && this.base.configured()) {
      if (this.now() - this.polledAt >= POLL_MS - 5_000) await step("read", () => this.poll());
      more = await step("read", () => this.sweep()) === true;
    }
    if (copied) await step("sheet", () => this.sendSheet());
    if (JSON.stringify(trouble) !== JSON.stringify(await this.storage.get("trouble") || {})) await this.storage.put("trouble", trouble);
    const { base, sheet, undos } = this.waiting();
    if (base || undos || (copied && sheet) || more) await this.soon(Object.keys(trouble).length ? RETRY_MS : 2_000);
  }

  // ---- the Lark Sheet ----
  async sendSheet() {
    for (let round = 0; round < SHEET_ROUNDS; round++) {
      // Lines that were given a place, but without a clear answer, come first: they are looked up before they are written again.
      let rows = this.all("SELECT * FROM lines WHERE sheet = 1 AND line > 0 ORDER BY tab, line LIMIT ?", SHEET_BATCH), fresh = false;
      if (!rows.length) { fresh = true; rows = await this.givePlaces(this.all("SELECT * FROM lines WHERE sheet = 1 ORDER BY at, seq LIMIT ?", SHEET_BATCH)); }
      if (!rows.length) return;
      const first = rows[0];
      await this.writeLines(first.tab, rows.filter((row) => row.tab === first.tab && row.line < first.line + READ_ROWS), fresh);
    }
  }
  async tabFor(needed) {
    const tabs = await this.sheet.tabs(), { tab } = await this.state();
    const now = tabs.find((one) => one.id === tab);
    if (tab && !now) throw new Error("The sheet's tab for new lines was not found. Was it deleted, or is LARK_SHEET_CLAIM_LOG another sheet now?");
    if (now) {
      const last = this.lastLine(now.id), rows = last + needed;
      if (rows <= this.tabRows && (rows <= now.rows || rows * now.columns <= TAB_CELLS)) return { ...now, last };
    }
    return now ? this.nextTab(now, tabs) : this.useTab(this.firstTab(tabs));
  }
  // The first tab is made by the owner. Not found: nothing is made and nothing is written.
  firstTab(tabs) {
    const found = tabs.find((one) => one.title.trim() === FIRST_TAB);
    if (!found) throw new Error(`The sheet has no tab with the name "${FIRST_TAB}". Nothing was written.`);
    return found;
  }
  // A tab is full: the next one, made once. A tab that already has the name is used.
  async nextTab(now, tabs) {
    const title = now.title.replace(/\s*\d*\s*$/, ` ${Number(/(\d+)\s*$/.exec(now.title)?.[1] || 1) + 1}`);
    const byTitle = (list) => list.find((one) => one.title.trim() === title);
    let next = byTitle(tabs);
    if (!next) {
      await this.sheet.addTab(title, now.index + 1);
      next = byTitle(await this.sheet.tabs());
      if (!next) throw new Error(`The new tab "${title}" was not found.`);
      if (next.columns > COLUMNS.length) { // only in a tab the app made a moment ago, never in one of the owner
        await this.sheet.dropColumns(next.id, COLUMNS.length + 1, next.columns).catch((error) => console.warn("Extra columns stay", String(error?.message || error).slice(0, 100)));
        next = byTitle(await this.sheet.tabs()) || next;
      }
    }
    return this.useTab(next);
  }
  // Only an empty tab, or one that already has our headers. Anything else is somebody's: it is left alone. -> are the headers there?
  async lookAtTab(tab) {
    const [header, ...lines] = await this.sheet.read(tab.id, 1, Math.min(tab.rows, 200));
    if (isEmpty(header) && lines.every(isEmpty)) return false;
    if (COLUMNS.some((name, i) => cell(header[i]) !== name)) throw new Error(`The tab "${tab.title}" is not empty and its first row is not the 11 headers. Nothing was written.`);
    return true;
  }
  async useTab(tab) {
    if (!(await this.lookAtTab(tab))) await this.sheet.write(tab.id, 1, [COLUMNS]);
    await this.setState({ tab: tab.id, tabColumns: tab.columns });
    return { ...tab, last: 1 };
  }
  // The next free lines. Lines that somebody filled in by hand are never written over.
  async givePlaces(rows) {
    if (!rows.length) return [];
    const tab = await this.tabFor(rows.length);
    let from = tab.last + 1;
    for (;;) {
      const to = Math.min(tab.rows, from + SHEET_BATCH - 1);
      const used = to >= from ? (await this.sheet.read(tab.id, from, to)).findLastIndex((line) => !isEmpty(line)) : -1;
      if (used < 0) break;
      from += used + 1;
    }
    const missing = from + rows.length - 1 - tab.rows;
    if (missing > 0) await this.sheet.addRows(tab.id, missing);
    rows.forEach((row, i) => { Object.assign(row, { tab: tab.id, line: from + i }); this.sql.exec("UPDATE lines SET tab = ?, line = ? WHERE seq = ?", tab.id, row.line, row.seq); });
    return rows;
  }
  // fresh: the places were read as empty a moment ago.
  async writeLines(tab, rows, fresh) {
    const from = rows[0].line, to = rows.at(-1).line;
    let open = rows;
    if (!fresh) {
      const { rows: size = to } = (await this.sheet.tabs()).find((one) => one.id === tab) || {};
      if (size < to) await this.sheet.addRows(tab, to - size);
      const there = await this.sheet.read(tab, from, to);
      open = rows.filter((row) => differences(row, lineOfCells(there[row.line - from])).length);
      // Somebody typed on a place that was given out: that line gets a new place.
      const taken = open.filter((row) => !isEmpty(there[row.line - from]));
      // ... or somebody sorted the sheet after it was written: then it is there, on another line.
      const moved = taken.length ? await this.findWritten(tab, taken) : new Set();
      for (const row of taken) if (!moved.has(row.seq)) { this.sql.exec("UPDATE lines SET tab = '', line = 0 WHERE seq = ?", row.seq); row.line = 0; }
      open = open.filter((row) => row.line && !moved.has(row.seq));
    }
    const runs = []; // lines that follow each other: one write
    for (const row of open) { const run = runs.at(-1); if (run && run.at(-1).line === row.line - 1) run.push(row); else runs.push([row]); }
    for (const run of runs) { await this.sheet.format(tab, run[0].line, run.at(-1).line); await this.sheet.write(tab, run[0].line, run.map(cellsOf)); }
    for (const row of rows) if (row.line) this.sql.exec("UPDATE lines SET sheet = 0 WHERE seq = ?", row.seq);
  }

  async findWritten(tab, rows) {
    const size = (await this.sheet.tabs()).find((one) => one.id === tab)?.rows || 0, found = new Set();
    for (let from = 2; from <= size && found.size < rows.length; from += READ_ROWS) {
      const chats = new Map();
      for (const values of await this.sheet.read(tab, from, Math.min(size, from + READ_ROWS - 1))) { const chat = cell(values[0]); if (chat) chats.set(chat, [...(chats.get(chat) || []), values]); }
      for (const row of rows) if ((chats.get(row.chat) || []).some((values) => !differences(row, lineOfCells(values)).length)) found.add(row.seq);
    }
    return found;
  }

  // ---- what others read ----
  // For /qa-export: every line of these chats, in the shape of a Lark record. ready false = the Base table still counts.
  async lines({ chats }) {
    if (!Array.isArray(chats) || chats.length > 200) throw bad("At most 200 chats at a time.");
    if (!(await this.state()).readers) return { ready: false };
    const rows = parts([...new Set(chats.map(String))], 50).flatMap((some) => this.all(`SELECT * FROM lines WHERE chat IN (${marks(some)})`, ...some)).sort((a, b) => a.created - b.created || a.seq - b.seq);
    return { ready: true, rows: rows.map((row) => ({ record_id: idOf(row), created_time: row.created, fields: Object.fromEntries(COLUMNS.map((name, i) => [name, row[NAMES[i]] || (name === "Amount" ? row.amount : "")])) })) };
  }
  // Is a bonus claimed on these Customer Approaching rows? Only this database is read.
  //   open   -> the newest claim of each bonus that no undo took back, also one without an amount
  //   undone -> an undo was pressed on the row, also when its line still has to be written
  async caseclaims({ cases }) {
    if (!Array.isArray(cases) || cases.length > 200) throw bad("At most 200 rows at a time.");
    const answer = {};
    for (const some of parts([...new Set(cases.map(String))].filter(Boolean), 50)) {
      const undos = this.all(`SELECT case_id, account, agent, at FROM undos WHERE case_id IN (${marks(some)})`, ...some), groups = new Map();
      for (const line of this.all(`SELECT seq, case_id, account, agent, program, inquiry, amount, at FROM lines WHERE case_id IN (${marks(some)}) ORDER BY at, seq`, ...some)) {
        const one = answer[line.case_id] ||= { open: [], undone: false }, program = line.program.replace(/^undo:/, ""), key = JSON.stringify([line.case_id, line.account, line.agent, program]);
        if (!groups.has(key)) groups.set(key, { one, sum: 0, amounts: false, last: null });
        const group = groups.get(key);
        group.sum += cents(line.amount); group.amounts ||= !!line.amount;
        if (program !== line.program) one.undone = true;
        else if (!undos.some((undo) => undo.case_id === line.case_id && undo.account === line.account && undo.agent === line.agent && undo.at >= line.at)) group.last = { program, inquiry: line.inquiry, cents: cents(line.amount), at: line.at };
      }
      for (const { one, sum, amounts, last } of groups.values()) if (last && (!amounts || sum > 0)) one.open.push(last);
      for (const undo of undos) (answer[undo.case_id] ||= { open: [], undone: false }).undone = true;
    }
    return { cases: answer };
  }
  // The same page as the profile Worker's "log", for the day scripts/profile-topup.mjs may leave the Base table.
  async log({ pageToken }) {
    const rows = this.all("SELECT * FROM lines WHERE seq > ? ORDER BY seq LIMIT 500", Number(pageToken) || 0);
    return { next: rows.length === 500 ? String(rows.at(-1).seq) : "", rows: rows.map((row) => ({ caseId: row.case_id, at: row.at, program: row.program, brand: row.brand, amount: row.amount || 0 })) };
  }

  // ---- for scripts/claim-log.mjs: numbers and IDs, never a name ----
  async setup() {
    const answers = { base: "ok", sheet: "ok" };
    try { await this.base.page("", 1); } catch (error) { answers.base = String(error?.message || error).slice(0, 200); }
    try { if (!this.sheet.configured()) throw new Error("LARK_SHEET_CLAIM_LOG is not set."); await this.inTurn(async () => { const tabs = await this.sheet.tabs(); if (!(await this.state()).tab) await this.lookAtTab(this.firstTab(tabs)); }); } catch (error) { answers.sheet = String(error?.message || error).slice(0, 200); }
    return answers;
  }
  async sync() { this.polledAt = 0; await this.run(); return this.status(); }
  waiting() { return this.one("SELECT (SELECT COUNT(*) FROM lines WHERE base = 1) AS base, (SELECT COUNT(*) FROM lines WHERE sheet = 1) AS sheet, (SELECT COUNT(*) FROM undos WHERE done = 0) AS undos"); }
  async status() {
    const { base, copied, readers, tab, tabColumns } = await this.state();
    const { base: waitingBase, sheet: waitingSheet, undos } = this.waiting();
    return { now: this.now(), base, copied, readers, waitingBase, waitingSheet, undos, tabRows: Math.min(this.tabRows, Math.floor(TAB_CELLS / (tabColumns || COLUMNS.length))), tabLines: tab ? this.lastLine(tab) : 0, trouble: await this.storage.get("trouble") || {} };
  }
  async list({ after }) {
    const rows = this.all("SELECT * FROM lines WHERE seq > ? ORDER BY seq LIMIT 500", Number(after) || 0);
    return { next: rows.length === 500 ? rows.at(-1).seq : 0, rows: rows.map((row) => ({ seq: row.seq, id: idOf(row), month: monthOf(row.at), cents: cents(row.amount), created: row.created, inBase: !!row.base_id })) };
  }
  // One page of the Base table next to this database. line = the number of our line, null when we do not have it.
  async comparebase({ pageToken }) {
    const page = await this.base.page(String(pageToken || ""));
    return { next: page.next, rows: page.rows.map(({ recordId, createdAt, fields }) => {
      const there = lineOfFields(fields), ours = this.byBaseId(recordId);
      if (!ours && COLUMNS.every((name) => toDisplay(fields[name]).trim() === "")) return { id: recordId, empty: true };
      return { id: recordId, line: ours?.seq ?? null, month: monthOf(there.at), cents: cents(there.amount), created: createdAt, differs: ours ? differences(ours, there) : [] };
    }) };
  }
  // The same for the sheet. People may sort it, so a line is found by what it says, not by its place.
  comparesheet({ tab = 0, from = 2 }) {
    return this.inTurn(async () => {
      const { tab: current } = await this.state(), tabs = (await this.sheet.tabs()).filter(({ id }) => id === current || this.one("SELECT seq FROM lines WHERE tab = ? AND line > 0 LIMIT 1", id));
      const now = tabs[tab];
      if (!now) return { next: null, rows: [] };
      const to = Math.min(now.rows, from + 199);
      const cells = to >= from ? await this.sheet.read(now.id, from, to) : [];
      const rows = cells.map((values, i) => ({ values, at: from + i })).filter(({ values }) => !isEmpty(values)).map(({ values, at }) => {
        const there = lineOfCells(values);
        const fits = this.all("SELECT * FROM lines WHERE chat = ? AND at BETWEEN ? AND ?", there.chat, there.at - 1_000, there.at + 1_000)
          .filter((line) => line.account === there.account && line.thread === there.thread && line.program === there.program)
          .map((line) => ({ line, differs: differences(line, there), here: line.tab === now.id && line.line === at }))
          .sort((a, b) => a.differs.length - b.differs.length || b.here - a.here || Math.abs(a.line.at - there.at) - Math.abs(b.line.at - there.at));
        return { id: `${now.title}, line ${at}`, line: fits[0]?.line.seq ?? null, others: fits.slice(1).map(({ line, differs }) => ({ line: line.seq, differs })), month: monthOf(there.at), cents: cents(there.amount), differs: fits[0]?.differs || [] };
      });
      return { next: to < now.rows ? { tab, from: to + 1 } : { tab: tab + 1, from: 2 }, rows };
    });
  }
  async readers({ on }) {
    if (on === true && !(await this.state()).copied) throw bad("The old rows are not copied yet.");
    // A line that QA export already showed under its Base record ID keeps that ID.
    if (on === true && !(await this.state()).readers) this.sql.exec("UPDATE lines SET origin = base_id WHERE origin = '' AND base_id <> ''");
    await this.setState({ readers: on === true });
    return this.status();
  }
  // off: new lines no longer go to the Base table; it is still read for lines of another site.
  // on again: every line that is not there is sent as well.
  async basetable({ on }) {
    if (on !== true && on !== false) throw bad("Say on or off.");
    await this.setState({ base: on ? "on" : "read" });
    if (on) { this.sql.exec("UPDATE lines SET base = 1 WHERE base_id = '' AND base = 0"); await this.soon(1_000); }
    return this.status();
  }
}
const idOf = (row) => row.origin || `clm${row.seq}`;
