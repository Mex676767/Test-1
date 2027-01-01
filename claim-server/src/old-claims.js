// The old claims: April to December 2026, from the monthly tables, before the Bonus Claim Log. History only. They have their own
// SQL table and their own tab in the Lark Sheet; undos, QA export, Player Profile and the claim log's check never see them.
// scripts/old-claims.mjs reads the monthly tables and sends the rows here. A row that is already here is never changed.
import { ClaimBook, bad, cell, differences, isEmpty, lineOfCells, cellsOf, cents, marks, parts, TAB_CELLS } from "./book.js";
import { COLUMNS, OLD_COLUMNS, READ_ROWS } from "./lark-claims.js";

export const OLD_TAB = "Old Claims 1"; // the owner's own tab, like Claim Log 1
// Added later, and only for Total Claim: April and May have one total for each player, without a bonus and a day.
export const EARLY = ["April", "May", "June"];
const MORE = ["username", "source", "note"];
const TEXTS = ["chat", "thread", "account", "agent", "brand", "program", "inquiry", "atl", ...MORE];
const FIELDS = ["case_id", "chat", "thread", "account", "agent", "brand", "program", "inquiry", "amount", "at", "atl", ...MORE];
const ID_COLUMN = "J"; // CA Record ID
const SAVE_ROWS = 250, SHEET_ROWS = 500, LIST_ROWS = 1_000;

const oldCells = (row) => [...cellsOf(row), ...MORE.map((name) => row[name])];
const oldOfCells = (cells) => ({ ...lineOfCells(cells), ...Object.fromEntries(MORE.map((name, i) => [name, cell(cells[COLUMNS.length + i])])) });
const oldDifferences = (a, b) => [...differences(a, b), ...MORE.filter((name) => a[name] !== b[name]).map((name) => OLD_COLUMNS[COLUMNS.length + MORE.indexOf(name)])];

function checked(row) {
  const ok = row && typeof row === "object" && /^rec[A-Za-z0-9]{5,40}$/.test(row.case_id) && TEXTS.every((name) => typeof row[name] === "string" && row[name] === row[name].trim())
    && (row.amount === null || (Number.isFinite(row.amount) && row.amount > 0)) && Number.isSafeInteger(row.at) && row.at >= 0 && row.source;
  if (!ok) throw bad("A row is not complete.");
  return row;
}

export class ClaimBookWithOld extends ClaimBook {
  constructor({ oldSheet, ...rest }) {
    super(rest);
    this.oldSheet = oldSheet;
    // No other index: each one costs a write for every row, and the free plan has 100,000 a day.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS old_claims (case_id TEXT PRIMARY KEY, chat TEXT NOT NULL, thread TEXT NOT NULL, account TEXT NOT NULL,
      agent TEXT NOT NULL, brand TEXT NOT NULL, program TEXT NOT NULL, inquiry TEXT NOT NULL, amount REAL, at INTEGER NOT NULL, atl TEXT NOT NULL,
      username TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL) WITHOUT ROWID`);
  }
  oldRows(ids) { return new Map(parts(ids, 90).flatMap((some) => this.all(`SELECT * FROM old_claims WHERE case_id IN (${marks(some)})`, ...some)).map((row) => [row.case_id, row])); }

  async oldsetup() {
    try { await this.inTurn(async () => this.lookAtOldTab(await this.oldTab())); return { early: EARLY, sheet: "ok" }; } catch (error) { return { early: EARLY, sheet: String(error?.message || error).slice(0, 200) }; }
  }
  // Takes up to 250 rows. A case that has a line in the claim log is not taken.
  async oldsave({ rows }) {
    if (!Array.isArray(rows) || rows.length > SAVE_ROWS) throw bad("Too many rows.");
    if (!(await this.state()).copied) throw bad("The Bonus Claim Log was not copied yet (claim-log.mjs --start). Without it, a claim could be here twice.");
    const ids = rows.map((row) => checked(row).case_id), known = this.oldRows(ids);
    const logged = new Set(parts(ids, 90).flatMap((some) => this.all(`SELECT DISTINCT case_id FROM lines WHERE case_id IN (${marks(some)})`, ...some)).map((row) => row.case_id));
    let added = 0;
    for (const row of rows) {
      if (known.has(row.case_id) || logged.has(row.case_id)) continue;
      this.sql.exec(`INSERT OR IGNORE INTO old_claims (${FIELDS.join(", ")}) VALUES (${marks(FIELDS)})`, ...FIELDS.map((name) => row[name]));
      added += 1;
    }
    return { added, known: known.size, logged: ids.filter((id) => logged.has(id) && !known.has(id)) };
  }
  // The way back for April, May and June (old-claims.mjs --april-june --remove). No other month can be taken out.
  async oldremove({ source }) {
    if (!EARLY.includes(source)) throw bad("Only April, May or June can be taken out.");
    this.sql.exec("DELETE FROM old_claims WHERE source = ?", source);
    return {};
  }
  async oldlist({ after }) {
    const rows = this.all("SELECT case_id, source, amount, at FROM old_claims WHERE case_id > ? ORDER BY case_id LIMIT ?", String(after || ""), LIST_ROWS);
    return { next: rows.length === LIST_ROWS ? rows.at(-1).case_id : "", rows: rows.map((row) => ({ id: row.case_id, source: row.source, cents: row.amount === null ? null : cents(row.amount), at: row.at })) };
  }

  // The old claims with the player, the thread and the inquiry, for the double check of April, May and June in
  // scripts/old-claims.mjs. That check read the monthly tables from July on before, and those may be deleted. Only read.
  async oldclaims({ after }) {
    const rows = this.all("SELECT case_id, username, brand, thread, inquiry, amount, at, source FROM old_claims WHERE case_id > ? ORDER BY case_id LIMIT ?", String(after || ""), LIST_ROWS);
    return { next: rows.length === LIST_ROWS ? rows.at(-1).case_id : "", rows: rows.map(({ case_id: id, amount, ...row }) => ({ ...row, id, cents: amount === null ? null : cents(amount) })) };
  }

  // ---- for the daily check of the profile Worker (profile-server/src/daily-check.js) ----
  // Only read, and only through the Durable Object binding: routes.js does not offer these on the internet.
  // One page of the claim log, undos too.
  async claimlines({ after }) {
    const rows = this.all("SELECT seq, case_id, thread, brand, program, inquiry, amount, at FROM lines WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, LIST_ROWS);
    return { next: rows.length === LIST_ROWS ? rows.at(-1).seq : 0, rows: rows.map(({ case_id: caseId, amount, ...row }) => ({ ...row, caseId, cents: cents(amount) })) };
  }
  // The old claims with an amount of up to 90 usernames (small letters), of every brand.
  async oldof({ usernames }) {
    if (!Array.isArray(usernames) || usernames.length > 90) throw bad("At most 90 usernames at a time.");
    if (!usernames.length) return { rows: [] };
    return { rows: this.all(`SELECT case_id, username, brand, thread, inquiry, amount FROM old_claims WHERE amount > 0 AND LOWER(username) IN (${marks(usernames)})`, ...usernames).map(({ case_id: caseId, amount, ...row }) => ({ ...row, caseId, cents: cents(amount) })) };
  }

  // For the starting total of one player without a Player Profile row (profile-server/src/start-total.js): the old claims with an
  // amount of this username (small letters), of every brand, and every line of the claim log of these cases, undos too. A case of
  // an old claim is looked up in the log as well: what the log says goes first.
  async playerclaims({ username, cases }) {
    if (typeof username !== "string" || !username || !Array.isArray(cases) || cases.length > 5_000) throw bad("One username and at most 5,000 cases at a time.");
    if (!(await this.state()).copied) throw bad("The Bonus Claim Log was not copied yet."); // an empty database is no answer
    const old = this.all("SELECT case_id, username, brand, thread, inquiry, amount, at FROM old_claims WHERE amount > 0 AND LOWER(username) = ?", username);
    const lines = parts([...new Set([...cases.map(String), ...old.map((row) => row.case_id)])].filter(Boolean), 90)
      .flatMap((some) => this.all(`SELECT seq, case_id, thread, brand, program, inquiry, amount, at FROM lines WHERE case_id IN (${marks(some)})`, ...some));
    const named = ({ case_id: caseId, amount, ...row }) => ({ ...row, caseId, cents: cents(amount) });
    return { lines: lines.map(named), old: old.map(named) };
  }

  // For the clean-up of Customer Approaching (cleanup-server/): every line and undo of these cases. Only the indexes are read.
  async caselines({ cases }) {
    if (!Array.isArray(cases) || cases.length > 5_000) throw bad("At most 5,000 cases at a time.");
    if (!(await this.state()).copied) throw bad("The Bonus Claim Log was not copied yet."); // an empty database is no answer
    const lines = [], undos = [];
    for (const some of parts([...new Set(cases.map(String))].filter(Boolean), 90)) {
      for (const { case_id: caseId, amount, ...row } of this.all(`SELECT seq, case_id, thread, brand, program, inquiry, amount, at FROM lines WHERE case_id IN (${marks(some)})`, ...some)) lines.push({ ...row, caseId, amount, cents: cents(amount) }); // amount: null is not RM0
      for (const row of this.all(`SELECT case_id, at, done FROM undos WHERE case_id IN (${marks(some)})`, ...some)) undos.push({ caseId: row.case_id, at: row.at, waits: !row.done });
    }
    return { lines, undos };
  }
  // The clean-up says so before it deletes its first rows. scripts/old-claims.mjs needs the full table, so it asks and stops.
  async cleaned({ at }) { if (!(await this.state()).cleaned) await this.setState({ cleaned: Number(at) || this.now() }); return {}; }
  async casescleaned() { return { at: (await this.state()).cleaned || 0 }; }

  // For the date of the last claim of each bonus (profile-server/src/date-check.js). 200 cases of the claim log at a time:
  // the open claims of each, and when it last changed.
  async claimdates({ after }) {
    const ids = this.all("SELECT DISTINCT case_id FROM lines WHERE case_id > ? ORDER BY case_id LIMIT 200", String(after || "")).map((row) => row.case_id), changed = new Map();
    const { cases } = await this.caseclaims({ cases: ids });
    for (const some of parts(ids, 90)) {
      for (const { case_id: id, at } of [...this.all(`SELECT case_id, MAX(MAX(at, created)) AS at FROM lines WHERE case_id IN (${marks(some)}) GROUP BY case_id`, ...some), ...this.all(`SELECT case_id, MAX(at) AS at FROM undos WHERE case_id IN (${marks(some)}) GROUP BY case_id`, ...some)]) changed.set(id, Math.max(changed.get(id) || 0, at));
    }
    return { next: ids.length === 200 ? ids.at(-1) : "", rows: ids.map((id) => ({ caseId: id, changedAt: changed.get(id) || 0, open: (cases[id]?.open || []).map(({ inquiry, at }) => ({ inquiry, at })) })) };
  }
  // One page of the old claims, without April to June: the dates of the last claims begin in July. A case with a line or an undo
  // in the claim log counts with what the log says.
  async olddates({ after }) {
    const rows = this.all("SELECT case_id, username, brand, inquiry, at, source FROM old_claims WHERE case_id > ? ORDER BY case_id LIMIT ?", String(after || ""), LIST_ROWS), logged = new Set();
    for (const some of parts(rows.map((row) => row.case_id), 90)) for (const table of ["lines", "undos"]) for (const row of this.all(`SELECT DISTINCT case_id FROM ${table} WHERE case_id IN (${marks(some)})`, ...some)) logged.add(row.case_id);
    return { next: rows.length === LIST_ROWS ? rows.at(-1).case_id : "", rows: rows.filter((row) => !logged.has(row.case_id) && !EARLY.includes(row.source)).map(({ case_id: caseId, ...row }) => ({ caseId, ...row })) };
  }

  // ---- the sheet ----
  async oldTab() {
    const tab = (await this.oldSheet.tabs()).find((one) => one.title.trim() === OLD_TAB);
    if (!tab) throw bad(`The sheet has no tab with the name "${OLD_TAB}". Nothing was written.`);
    if (tab.columns < OLD_COLUMNS.length) throw bad(`The tab "${OLD_TAB}" needs ${OLD_COLUMNS.length} columns, it has ${tab.columns}. Nothing was written.`);
    return tab;
  }
  // Only an empty tab, or one with our headers. -> are the headers there?
  async lookAtOldTab(tab) {
    const [header, ...lines] = await this.oldSheet.read(tab.id, 1, Math.min(tab.rows, 200));
    if (isEmpty(header) && lines.every(isEmpty)) return false;
    if (OLD_COLUMNS.some((name, i) => cell(header[i]) !== name)) throw bad(`The tab "${OLD_TAB}" is not empty and its first row is not the ${OLD_COLUMNS.length} headers. Nothing was written.`);
    return true;
  }
  // Writes up to 500 rows, in the order they are asked for. The sheet itself says what is already there, also when somebody
  // sorted it, or when the answer to an earlier try was lost.
  oldsheet({ ids }) {
    return this.inTurn(async () => {
      if (!Array.isArray(ids) || ids.length > SHEET_ROWS) throw bad("Too many rows.");
      let tab = await this.oldTab();
      if (!(await this.lookAtOldTab(tab))) await this.oldSheet.write(tab.id, 1, [OLD_COLUMNS]);
      const there = new Set();
      let last = 1;
      for (let from = 2; from <= tab.rows; from += READ_ROWS) {
        (await this.oldSheet.column(tab.id, ID_COLUMN, from, Math.min(tab.rows, from + READ_ROWS - 1))).forEach((value, i) => { if (cell(value)) { there.add(cell(value)); last = from + i; } });
      }
      const known = this.oldRows(ids), rows = [...new Set(ids)].filter((id) => known.has(id) && !there.has(id)).map((id) => known.get(id));
      if (!rows.length) return { written: 0 };
      // Lines that somebody filled in by hand are never written over.
      let from = last + 1;
      for (;;) {
        const to = Math.min(tab.rows, from + rows.length - 1);
        const used = to >= from ? (await this.oldSheet.read(tab.id, from, to)).findLastIndex((line) => !isEmpty(line)) : -1;
        if (used < 0) break;
        from += used + 1;
      }
      const size = from + rows.length - 1;
      if (size > tab.rows) {
        if (size * tab.columns > TAB_CELLS) throw bad(`The tab "${OLD_TAB}" is full.`);
        await this.oldSheet.addRows(tab.id, size - tab.rows);
      }
      await this.oldSheet.format(tab.id, from, size); // first: a username that starts with 0 has to stay text
      await this.oldSheet.write(tab.id, from, rows.map(oldCells));
      return { written: rows.length };
    });
  }
  // For the check: numbers, record IDs and column names, never a player.
  oldcompare({ from = 2 }) {
    return this.inTurn(async () => {
      const tab = await this.oldTab(), to = Math.min(tab.rows, from + SHEET_ROWS - 1);
      const lines = (to >= from ? await this.oldSheet.read(tab.id, from, to) : []).map((cells, i) => ({ cells, line: from + i })).filter(({ cells }) => !isEmpty(cells)).map(({ cells, line }) => ({ line, row: oldOfCells(cells) }));
      const known = this.oldRows([...new Set(lines.map(({ row }) => row.case_id))]);
      return { next: to < tab.rows ? to + 1 : 0, rows: lines.map(({ line, row }) => ({ line, id: row.case_id, source: row.source, cents: row.amount === null ? null : cents(row.amount), differs: known.has(row.case_id) ? oldDifferences(known.get(row.case_id), row) : null })) };
    });
  }
}
