// The old rows of the Lark Sheet (the ones from before the go-live) come into the database last, and by themselves: one small
// step every 20 seconds, day and night, until all are in (about 2 hours). Between two steps the agents' claims and inquiries are
// saved as always. The account is on Workers Paid since 29/12/2026 (50 million rows written a month are included); the limits
// below only stop a mistake from running on and on. The sheet and the Lark table are only read here.
//
// The state is the storage key `old` (this.kept). Its phases, each a small step at a time:
//   rows   -> 500 lines a step into the database; the row's id is its line, so the same line is never added twice
//   check  -> every line is compared with its row again; somebody may have changed the sheet meanwhile
//   people -> total and last inquiry of the players who had no new inquiry yet
//   table  -> the Lark table's numbers are compared with the old rows; where they differ the table keeps its number (people.delta)
//   done   -> from now on everything is counted from the database, and the cases that waited are looked at
import { inquiryOf } from "../../functions/_lib/inquiry-groups.js";
import { playerOf } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { caseText, cell, clockIn, dayIn, FIRST_NEW, isEmpty, marks, MONTH_ONLY, parts, same, valuesOf } from "./inquiry-cells.js";
import { IF } from "./lark-inquiry.js";

const DAY = 86_400_000;
export const STEP_EVERY_MS = 20_000;
const RETRY_MS = 10 * 60_000;
export const LINES_A_STEP = 500;
const CHECKED_A_STEP = 1_000, PEOPLE_A_STEP = 500, PASSES = 4;
// Safety limits for one day (08:00 to 08:00 Malaysia). The whole import needs about 200,000 written rows. When one is reached,
// the old rows go on at 08:00: at most this many rows written by them, and nothing more when this object used so many today.
export const IMPORT_WRITES = 500_000, DAY_WRITES = 1_000_000, DAY_READS = 50_000_000;
const STEP_WRITES = 1_600;

const dayStart = (ms) => Math.floor(ms / DAY) * DAY; // 08:00 in Malaysia

export const oldRows = {
  // When the next step is due; 0 when there is nothing to do. It begins after the catch-up of the new cases (`--add`).
  async oldDue() {
    const old = await this.load();
    if (!old.end || (old.done && !old.after) || !old.ready || !(await this.on())) return 0;
    // Only the daily limit (`full`) makes it wait longer than a retry. A time the version before kept (04:00) does not count.
    return !old.at || (!old.full && old.at > this.now() + RETRY_MS) ? this.now() : old.at;
  },
  // The object has just started, after a deploy for example: its alarm can still be the one of the version before.
  oldWake() {
    return this.inLine(async () => {
      const due = await this.oldDue(); if (!due) return;
      const alarm = await this.storage.getAlarm();
      if (!alarm || alarm > Math.max(due, this.now()) + STEP_EVERY_MS) await this.hub.plan();
    });
  },
  // The new cases are in: the old rows may begin.
  oldMayStart() { return this.inLine(async () => { if (this.kept.end && !this.kept.ready) await this.keep({ ready: true }); }); },
  async keep(change) { this.kept = { ...this.kept, ...change }; await this.storage.put("old", this.kept); },
  oldStep() {
    return this.inLine(async () => {
      const now = this.now(), today = dayStart(now), old = this.kept;
      if (!old.end || (old.done && !old.after)) return;
      const wrote = old.day === today ? old.night || 0 : 0, used = await this.hub.used();
      if (wrote + STEP_WRITES > IMPORT_WRITES || used.written > DAY_WRITES || used.read > DAY_READS) return this.keep({ at: today + DAY, full: true });
      const before = this.hub.written();
      try {
        if (old.after) { await this.afterOld(); await this.keep({ after: false, failed: 0, stopped: "" }); return; } // stopped just before the end
        // Lark's mark for the next page is from another day, or was refused: the table is read from its first page again.
        if (old.phase === "table" && old.token && (old.failed || old.day !== today)) await this.keep({ token: "", differs: 0, differRows: [] });
        const next = await this[`old_${old.phase}`]();
        const night = wrote + Math.max(0, this.hub.written() - before) + 2;
        await this.keep({ ...next, day: today, night, full: false, failed: 0, stopped: "", at: this.now() + STEP_EVERY_MS });
        if (this.done) { await this.afterOld(); await this.keep({ after: false }); }
      } catch (error) {
        const failed = (old.failed || 0) + 1, reason = String(error?.message || error).slice(0, 200);
        console.warn("Old inquiries wait", old.phase, reason);
        await this.keep({ day: today, night: wrote + Math.max(0, this.hub.written() - before) + 2, full: false, failed, stopped: reason, at: this.now() + RETRY_MS });
        if (failed === 6) await this.notice("inq:old:stopped", `The old inquiries do not come in, the app keeps trying every 10 minutes: ${reason}`, { code: "old" });
      }
    });
  },

  // One line of the sheet as a row of the database: null = an empty line, "bad" = the date, time, inquiry or count cannot be read.
  oldRow(line, number) {
    if (isEmpty(line)) return null;
    // Below the old lines are the app's own, and they all have a Case ID. One in here means the sheet was sorted.
    if (cell(line[6])) throw new Error(`Line ${number} of the sheet has a Case ID, so the sheet was sorted or lines were moved. Sort it by date and time again, oldest first; no line may be deleted.`);
    const day = dayIn(line[0]), month = same(cell(line[1]), MONTH_ONLY), clock = month ? "00:00" : clockIn(line[1]), count = Number(cell(line[5]) || NaN), inquiry = inquiryOf(cell(line[4]));
    if (!day || !clock || !Number.isInteger(count) || count < 0 || !inquiry) return "bad";
    const username = cell(line[3]), brand = cell(line[2]).toUpperCase();
    if (!inquiry.known) this.nameOf("old", inquiry.name.toLowerCase(), "");
    return { id: number, case_id: "", at: Date.parse(`${day}T${clock}:00+08:00`), day, month_only: Number(month), player: playerOf(username, brand), brand, username, inquiry: inquiry.name, col: inquiry.column, count, tab: this.kept.tab, line: number, shown: caseText([brand, username, cell(line[4]), count]), todo: 0 };
  },
  async old_rows() {
    const { tab, next, end } = this.kept, to = Math.min(end, next + LINES_A_STEP - 1);
    if (next > end) return { phase: "check", next: 2, pass: 1, changed: 0, bad: 0, badLines: [] };
    this.insert((await this.sheet.read(tab, next, to)).map((line, i) => this.oldRow(line, next + i)).filter((row) => row && row !== "bad"));
    return { next: to + 1 };
  },
  async old_check() {
    const { tab, next, end, pass, changed, bad } = this.kept, badLines = [...this.kept.badLines], to = Math.min(end, next + CHECKED_A_STEP - 1);
    if (next > end) {
      if (changed && pass < PASSES) return { next: 2, pass: pass + 1, changed: 0, bad: 0, badLines: [] };
      if (changed) {
        await this.keep({ next: 2, pass: 1, changed: 0, bad: 0, badLines: [] });
        throw new Error("The old lines of the sheet change all the time. Leave them as they are for some hours.");
      }
      return { phase: "people", cursor: "" };
    }
    const lines = await this.sheet.read(tab, next, to), rows = new Map(this.all("SELECT * FROM inquiries WHERE id BETWEEN ? AND ?", next, to).map((row) => [row.id, row]));
    const wrong = [];
    let n = 0;
    lines.forEach((line, i) => {
      const number = next + i, wanted = this.oldRow(line, number), row = rows.get(number);
      if (wanted === "bad") { n += 1; badLines.push(number); }
      const fine = wanted && wanted !== "bad" ? row && row.day === wanted.day && row.at === wanted.at && row.month_only === wanted.month_only && row.shown === wanted.shown : !row || row.count === 0;
      if (!fine) wrong.push([number, wanted === "bad" ? null : wanted]);
    });
    for (const [number, wanted] of wrong.slice(0, LINES_A_STEP)) {
      // Not a deletion of data: the line itself is still in the sheet, and is read again right here.
      this.sql.exec("DELETE FROM inquiries WHERE id = ? AND case_id = ''", number);
      if (wanted) this.insert([wanted]);
    }
    return { next: wrong.length > LINES_A_STEP ? next : to + 1, changed: changed + wrong.length, bad: wrong.length > LINES_A_STEP ? bad : bad + n, badLines: badLines.slice(0, 20) };
  },
  async old_people() {
    const rows = this.all(`SELECT player, grp, brand, username, inquiry, MAX(at) AS last_at, SUM(count) AS total FROM inquiries INDEXED BY inquiries_player
      WHERE player > ? AND id < ${FIRST_NEW} AND count > 0 GROUP BY player ORDER BY player LIMIT ?`, this.kept.cursor, PEOPLE_A_STEP);
    // Somebody who had a new inquiry is there already, with the numbers of the Lark table in it.
    for (const some of parts(rows, 9)) {
      this.sql.exec(`INSERT OR IGNORE INTO people (player, grp, brand, username, record_id, base, delta, total, last_inquiry, last_at, todo) VALUES ${some.map(() => "(?, ?, ?, ?, '', '', '', ?, ?, ?, 0)").join(", ")}`,
        ...some.flatMap((row) => [row.player, row.grp, row.brand, row.username, row.total, row.inquiry, row.last_at]));
    }
    return rows.length < PEOPLE_A_STEP ? { phase: "table", token: "", differs: 0, differRows: [] } : { cursor: rows.at(-1).player };
  },
  async old_table() {
    const { token, differs, differRows } = this.kept, { rows, next } = await this.table.page(token);
    const items = rows.map(({ recordId, fields }) => ({ recordId, values: valuesOf(fields), player: playerOf(cell(toDisplay(fields[IF.username])), cell(toDisplay(fields[IF.brand]))) })).filter((item) => item.player);
    const keys = [...new Set(items.map((item) => item.player.key))], counts = this.countsOf(keys, `AND id < ${FIRST_NEW}`);
    const people = new Map(parts(keys, 90).flatMap((some) => this.all(`SELECT * FROM people WHERE player IN (${marks(some)})`, ...some)).map((person) => [person.player, person]));
    let n = 0;
    const listed = [];
    for (const { recordId, values, player } of items) {
      const person = people.get(player.key);
      // The app made the row; a second row of the player; or a player with two rows, who is on the problem list.
      if (person?.base === "{}" || (person?.record_id && person.record_id !== recordId) || person?.todo === 2) continue;
      const had = person?.base ? JSON.parse(person.base) : values, here = counts.get(player.key), c = {};
      for (const column of new Set([...Object.keys(had.c || {}), ...here.keys()])) { const more = (had.c?.[column] || 0) - (here.get(column) || 0); if (more) c[column] = more; }
      const delta = Object.keys(c).length ? JSON.stringify({ c }) : "";
      if (delta) { n += 1; listed.push(recordId); }
      if (delta === (person?.delta || "")) continue;
      const more = person?.base ? 0 : Object.values(c).reduce((sum, value) => sum + value, 0);
      if (person) this.sql.exec("UPDATE people SET delta = ?, total = total + ? WHERE player = ?", delta, more, player.key);
      else this.sql.exec("INSERT INTO people (player, grp, brand, username, record_id, base, delta, total, last_inquiry, last_at, todo) VALUES (?, ?, ?, ?, '', '', ?, ?, ?, ?, 0)", player.key, player.group, player.brand, player.username, delta, more, values.last, values.lastAt);
    }
    const state = { differs: differs + n, differRows: [...differRows, ...listed].slice(0, 30) };
    if (next) return { ...state, token: next };
    const [{ rows: total, count }] = this.all(`SELECT COUNT(*) AS rows, COALESCE(SUM(count), 0) AS count FROM inquiries WHERE id < ${FIRST_NEW}`);
    return { ...state, phase: "done", done: true, after: true, doneAt: this.now(), rows: total, count };
  },
  // Players whose row the app made while the old rows were missing, or could not write yet: now with the old ones. And what
  // the admin has to know.
  async afterOld() {
    for (const { player } of this.all("SELECT player FROM people WHERE base = '{}' OR (base = '' AND todo <> 0)")) this.recount(player);
    const { title, bad, badLines, differs, differRows } = this.kept;
    if (bad) await this.notice("inq:old:lines", `${bad} old lines of "${title}" could not be read (date, time, inquiry or count), so the report does not have them: line ${badLines.join(", ")}${bad > badLines.length ? " and more" : ""}`, { code: "old" });
    if (differs) await this.notice("inq:old:differs", `For ${differs} players the table Player Inquiry and the old lines of the sheet do not have the same numbers. The table keeps its numbers. "The sheet is right": the table follows the sheet. Rows: ${differRows.join(", ")}${differs > differRows.length ? " and more" : ""}`, { code: "old" });
    await this.hub.clear("inq:old:stopped");
    await this.storage.delete("inquiriesAt"); // the batch after this one is planned anew
    await this.later();
  },
};
