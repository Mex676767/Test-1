// Every player inquiry: one row per inquiry in this database (the hub's SQL), a row per player in the Lark table "Player
// Inquiry", and a row per inquiry in the Lark Sheet. This database is what counts; Lark gets the changes in one batch every
// 5 minutes, always as final numbers, so sending something twice never counts it twice.
//
// SQL tables:
//   inquiries -> one inquiry. case_id '' = an old row from the sheet whose case is not known. A changed inquiry changes its row;
//                one that is no longer on the case gets count 0. Rows are never deleted.
//                tab, line = where it is in the sheet; shown = what the sheet has there ('' = not written yet); todo 1 = the sheet has to follow
//   cases     -> the cases that were counted, so a case never counts twice. Not touched when the case row is deleted in Lark
//   people    -> per player: the row in the Lark table, the total and the last inquiry. todo 1 = the Lark table has to follow
//   waiting   -> saved cases that still have to be looked at
import { inquiriesOf, inquiryOf, INQUIRY_COLUMNS, INTERNAL, nothingChosen } from "../../functions/_lib/inquiry-groups.js";
import { playerOf } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { HEADER, IF, READ_ROWS } from "./lark-inquiry.js";

export const BATCH_EVERY_MS = 5 * 60_000;
// The table and the sheet were filled up to the cases created on 28 December 2026, 22:16 Malaysia time (that minute included).
export const COUNTED_UNTIL = Date.parse("2026-12-28T22:17:00+08:00");
export const TAB_ROWS = 250_000;
const TAB_CELLS = 1_990_000; // Lark allows 2,000,000 cells in one tab, empty ones too
const SHEET_BATCH = 500, FIX_BATCH = 100, TABLE_BATCH = 200;
const NO_PROFILE_MS = 60 * 60_000;
const MONTH_ONLY = "month only", TEST_ID = "TEST ROW";
const HOUR = 3_600_000, DAY_MS = 86_400_000;
const GMT8 = 8 * HOUR;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, case_id TEXT NOT NULL, at INTEGER NOT NULL, day TEXT NOT NULL, week TEXT NOT NULL, month_only INTEGER NOT NULL,
    player TEXT NOT NULL, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, inquiry TEXT NOT NULL, col TEXT NOT NULL, count INTEGER NOT NULL,
    tab TEXT NOT NULL, line INTEGER NOT NULL, shown TEXT NOT NULL, todo INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS inquiries_player ON inquiries (player, at)",
  "CREATE INDEX IF NOT EXISTS inquiries_day ON inquiries (day)",
  "CREATE INDEX IF NOT EXISTS inquiries_case ON inquiries (case_id) WHERE case_id <> ''",
  "CREATE UNIQUE INDEX IF NOT EXISTS inquiries_line ON inquiries (tab, line) WHERE line > 0",
  "CREATE INDEX IF NOT EXISTS inquiries_todo ON inquiries (todo) WHERE todo > 0",
  "CREATE TABLE IF NOT EXISTS cases (case_id TEXT PRIMARY KEY, player TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL, tbl TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS cases_player ON cases (player)",
  `CREATE TABLE IF NOT EXISTS people (player TEXT PRIMARY KEY, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, record_id TEXT NOT NULL,
    total INTEGER NOT NULL, last_inquiry TEXT NOT NULL, last_at INTEGER NOT NULL, todo INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS people_todo ON people (todo) WHERE todo > 0",
  "CREATE TABLE IF NOT EXISTS waiting (case_id TEXT PRIMARY KEY, at INTEGER NOT NULL, tries INTEGER NOT NULL, report TEXT NOT NULL)",
];
const two = (n) => String(n).padStart(2, "0");
export const dayOf = (ms) => new Date(ms + GMT8).toISOString().slice(0, 10);
const clockOf = (ms) => new Date(ms + GMT8).toISOString().slice(11, 16);
export const weekOf = (day) => { const at = Date.parse(`${day}T00:00:00Z`); return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10); };
const minuteOf = (ms) => Math.floor(ms / 60_000);
const serialOf = (day) => Date.parse(`${day}T00:00:00Z`) / DAY_MS + 25_569; // a sheet counts days from 30/12/1899
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const cell = (value) => (Array.isArray(value) ? value.map(cell).join("") : value && typeof value === "object" ? String(value.text ?? "") : String(value ?? "")).trim();
const marks = (list) => list.map(() => "?").join(", ");
const parts = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// A sheet's date cell: a day number, or a text such as 2026/09/01.
function dayIn(value) {
  if (typeof value === "number" && value > 40_000 && value < 80_000) return new Date((Math.floor(value) - 25_569) * DAY_MS).toISOString().slice(0, 10);
  const found = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(cell(value));
  return found ? `${found[1]}-${two(found[2])}-${two(found[3])}` : "";
}
function clockIn(value) {
  if (typeof value === "number" && value >= 0 && value < 1) { const minutes = Math.round(value * 1440); return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`; }
  const found = /^(\d{1,2}):(\d{2})(:\d{2})?$/.exec(cell(value));
  return found && Number(found[1]) < 24 && Number(found[2]) < 60 ? `${two(found[1])}:${found[2]}` : "";
}
const isEmpty = (row) => row.every((value) => cell(value) === "");
const caseText = JSON.stringify;

export class InquiryBook {
  constructor({ hub, table, sheet, background = (promise) => { promise.catch(() => {}); }, tabRows = TAB_ROWS }) {
    Object.assign(this, { hub, table, sheet, background, tabRows, storage: hub.storage, sql: hub.sql, now: hub.now });
    this.line = Promise.resolve();
    this.noProfile = new Map(); // player -> when Lark last said there is no Player Profile row
    for (const statement of SCHEMA) this.sql.exec(statement);
  }
  all(query, ...values) { return this.sql.exec(query, ...values).toArray(); }
  inLine(job) { const turn = this.line.then(job); this.line = turn.catch(() => {}); return turn; }
  async on() { return (await this.hub.switches()).inquiries; }

  // ---- a case was saved ----
  // Kept first, so nothing is lost when Lark does not answer or this object restarts. The oldest `before` and `was` stay.
  async event(report) {
    if (!(await this.on())) return { off: true };
    const [kept] = this.all("SELECT report FROM waiting WHERE case_id = ?", report.caseId);
    const old = kept ? JSON.parse(kept.report) : null;
    if (old && old.at > report.at) return {};
    const next = old ? { ...report, before: old.before, was: old.was, createdAt: report.createdAt || old.createdAt } : report;
    this.sql.exec("INSERT OR REPLACE INTO waiting (case_id, at, tries, report) VALUES (?, ?, 0, ?)", report.caseId, report.at, JSON.stringify(next));
    this.background(this.inLine(() => this.work()));
    return { kept: true };
  }
  async work() {
    if (!(await this.on())) return;
    let failed = 0;
    for (const { case_id: caseId, at, tries, report } of this.all("SELECT * FROM waiting ORDER BY tries, at LIMIT 200")) {
      if (failed === 3) break; // Lark does not answer: the others wait too
      try {
        await this.take(JSON.parse(report));
        this.sql.exec("DELETE FROM waiting WHERE case_id = ? AND at = ?", caseId, at);
      } catch (error) {
        console.warn("Inquiry waits", JSON.stringify({ case: caseId, try: tries + 1, reason: String(error?.message || error).slice(0, 100) }));
        this.sql.exec("UPDATE waiting SET tries = tries + 1 WHERE case_id = ? AND at = ?", caseId, at);
        failed += 1;
        await this.later();
      }
    }
  }
  async take(report) {
    if (!String(report.player?.username || "").trim()) return;
    const player = playerOf(report.player.username, report.player.brand), was = playerOf(report.was?.username, report.was?.brand);
    const [known] = this.all("SELECT * FROM cases WHERE case_id = ?", report.caseId);
    if (!player && !known) {
      console.log("Inquiry skipped: no profile table for this brand");
      return;
    }
    if (player && !known && !(await this.profileRow(player))) return; // no Player Profile row: nothing is stored
    if (!known && !report.createdAt) report.createdAt = await this.hub.lark.caseCreatedAt(report.table, report.caseId);
    // A case that was counted stays with its player, also when the Player Profile row is gone meanwhile.
    const item = { ...report, player: player && (known?.player === player.key || (await this.profileRow(player))) ? player : null };
    if (known) { this.follow(item, known); await this.newNames(item); return this.later(); }
    if (!report.createdAt) return this.tell(item, "time", "The time of this case could not be read, so its inquiry is not counted.");
    // An old case nobody marked: what it had BEFORE this save may be in the old data.
    const before = nothingChosen(report.before) ? report.after : report.before;
    const [answer] = this.compare(was || player, [{ ...item, inquiry: before }]);
    await this.settle(item, answer);
    await this.later();
  }
  // The player's Player Profile row: the copy on this server first, then Lark, at most once an hour for one player.
  async profileRow(player) {
    const kept = await this.hub.find(player);
    if (kept) return kept;
    if (this.now() - (this.noProfile.get(player.key) || 0) < NO_PROFILE_MS) return null;
    const { row, several } = await this.hub.lark.find(player);
    if (row) { this.hub.keepRow(player, row, { lookup: true }); return row; }
    if (several) return several[0];
    if (this.noProfile.size > 5_000) this.noProfile.clear();
    this.noProfile.set(player.key, this.now());
    return null;
  }

  // ---- does a case that is not known yet count? ----
  // All given cases are of one player. Old cases are compared with the old rows by date, minute, brand, username and inquiry:
  //   found   -> already counted                     changed -> the old row of this minute has another inquiry: old -1, new +1
  //   missing -> not in the old data: counted        several -> more than one old row fits: an admin decides
  //   new     -> a case from after the old data      copy    -> the same case in another table, under another record ID
  compare(player, cases) {
    const answers = cases.map((item) => ({ item, verdict: "", rows: [], missing: [] }));
    const old = answers.filter(({ item }) => item.createdAt < COUNTED_UNTIL);
    const minutes = [...new Set(old.map(({ item }) => minuteOf(item.createdAt) * 60_000))];
    const rows = parts(minutes, 90).flatMap((some) => this.all(`SELECT * FROM inquiries WHERE player = ? AND case_id = '' AND month_only = 0 AND count > 0 AND at IN (${marks(some)}) ORDER BY id`, player.key, ...some));
    const taken = new Set();
    for (const answer of answers) {
      const { item } = answer, wanted = inquiriesOf(item.inquiry);
      if (nothingChosen(item.inquiry)) { answer.verdict = "none"; continue; }
      const second = Math.floor(item.createdAt / 1_000) * 1_000;
      if (this.all("SELECT 1 AS yes FROM cases WHERE player = ? AND at >= ? AND at < ? AND case_id <> ? AND tbl <> ?", player.key, second, second + 1_000, item.caseId, item.table || "").length) { answer.verdict = "copy"; continue; }
      if (item.createdAt >= COUNTED_UNTIL) { answer.verdict = "new"; answer.missing = wanted; continue; }
      const mine = rows.filter((row) => row.at === minuteOf(item.createdAt) * 60_000);
      for (const inquiry of wanted) {
        const fits = mine.filter((row) => same(row.inquiry, inquiry.name));
        if (fits.length > 1) { answer.verdict = "several"; answer.fits = fits; } else if (fits.length === 1 && !taken.has(fits[0].id)) { taken.add(fits[0].id); answer.rows.push(fits[0]); } else answer.missing.push(inquiry);
      }
      if (!answer.verdict && !answer.missing.length) answer.verdict = "found";
    }
    // What is left: an old row of the same minute with another inquiry, when only one case can have been that row.
    const open = old.filter(({ verdict, missing }) => !verdict && missing.length);
    for (const answer of open) {
      const minute = minuteOf(answer.item.createdAt) * 60_000;
      const left = rows.filter((row) => row.at === minute && !taken.has(row.id));
      const alone = open.filter(({ item }) => minuteOf(item.createdAt) * 60_000 === minute).length === 1 && !old.some((other) => other.verdict === "several" && minuteOf(other.item.createdAt) * 60_000 === minute);
      if (alone && left.length) { answer.verdict = "changed"; answer.rows.push(...left); } else answer.verdict = "missing";
    }
    return answers;
  }
  // Writes down what `compare` found. Every step is one piece without a wait, so nothing can come in between.
  async settle(item, { verdict, rows }) {
    if (verdict === "none") return;
    if (verdict === "copy") return console.log("Inquiry not counted: the same case is already there under another record ID");
    if (verdict === "several") return this.tell(item, "several", "More than one old row fits this case, so it is not counted again. \"Fixed by hand\" takes the case as already counted.");
    this.link(item, rows);
    this.follow(item);
    await this.newNames(item);
  }
  // The old rows of a case get its record ID and its exact time.
  link(item, rows) {
    for (const row of rows) this.sql.exec("UPDATE inquiries SET case_id = ?, at = ? WHERE id = ?", item.caseId, item.createdAt, row.id);
    this.sql.exec("INSERT OR IGNORE INTO cases (case_id, player, at, seen, tbl) VALUES (?, ?, ?, 0, ?)", item.caseId, rows[0]?.player || item.player?.key || "", item.createdAt, item.table || "");
  }
  // The case now has the inquiries `after`: its rows follow. Nothing chosen (an undone claim) changes nothing.
  follow({ caseId, player, after, at }, known = this.all("SELECT * FROM cases WHERE case_id = ?", caseId)[0]) {
    if (at < known.seen || nothingChosen(after)) return false;
    const rows = this.all("SELECT * FROM inquiries WHERE case_id = ? ORDER BY id", caseId);
    // A player without a Player Profile row (another brand or username on the case): nothing is stored for them.
    const wanted = player ? inquiriesOf(after) : [];
    const gone = rows.filter((row) => row.count > 0 && !wanted.some(({ name }) => same(name, row.inquiry))), free = rows.filter((row) => row.count === 0);
    const added = wanted.filter(({ name }) => !rows.some((row) => row.count > 0 && same(name, row.inquiry)));
    const moved = player && known.player && known.player !== player.key;
    this.sql.exec("UPDATE cases SET seen = ?, player = ? WHERE case_id = ?", at, player?.key || known.player, caseId);
    if (!gone.length && !added.length && !moved) return false;
    for (const { name, column } of added) {
      const row = gone.find((one) => one.count === 1) || free.shift();
      if (row) {
        if (gone.includes(row)) gone.splice(gone.indexOf(row), 1);
        this.sql.exec("UPDATE inquiries SET inquiry = ?, col = ?, count = 1, todo = 1 WHERE id = ?", name, column, row.id);
      } else this.insert([{ case_id: caseId, at: known.at, player, inquiry: name, col: column }]);
    }
    for (const row of gone) this.sql.exec("UPDATE inquiries SET count = ?, todo = 1 WHERE id = ?", row.count - 1, row.id);
    if (moved) this.sql.exec("UPDATE inquiries SET player = ?, grp = ?, brand = ?, username = ?, todo = 1 WHERE case_id = ?", player.key, player.group, player.brand, this.spelled(player), caseId);
    for (const key of new Set([known.player, player?.key])) if (key) this.recount(key);
    return true;
  }
  // The username as it is written on the Player Profile row.
  spelled(player) { return this.all("SELECT username FROM rows WHERE player = ? ORDER BY gone_at, record_id LIMIT 1", player.key)[0]?.username || player.username; }
  insert(items) {
    const columns = ["case_id", "at", "day", "week", "month_only", "player", "grp", "brand", "username", "inquiry", "col", "count", "tab", "line", "shown", "todo"];
    const rows = items.map((item) => {
      const day = item.day || dayOf(item.at), { player } = item;
      return [item.case_id, item.at, day, weekOf(day), item.month_only || 0, player?.key || "", player?.group || "", player?.brand || item.brand || "", item.username ?? this.spelled(player), item.inquiry, item.col, item.count ?? 1, item.tab || "", item.line || 0, item.shown || "", item.todo ?? 1];
    });
    for (const some of parts(rows, 6)) this.sql.exec(`INSERT INTO inquiries (${columns.join(", ")}) VALUES ${some.map((row) => `(${marks(row)})`).join(", ")}`, ...some.flat());
  }
  // Total and last inquiry of one player, or of everybody. The last inquiry only moves forward.
  recount(key = "", todo = 1) {
    const only = key ? ["AND player = ?", key] : [""], where = key ? ["WHERE player = ?", key] : [""];
    this.sql.exec(`INSERT INTO people (player, grp, brand, username, record_id, total, last_inquiry, last_at, todo)
      SELECT player, MAX(grp), MAX(brand), MAX(username), '', SUM(count), '', 0, ${todo} FROM inquiries WHERE player <> '' ${only[0]} GROUP BY player
      ON CONFLICT (player) DO UPDATE SET total = excluded.total, todo = MAX(todo, excluded.todo)`, ...only.slice(1));
    const newest = "FROM inquiries i WHERE i.player = people.player AND i.count > 0";
    this.sql.exec(`UPDATE people SET todo = MAX(todo, ${todo}), total = COALESCE((SELECT SUM(count) FROM inquiries i WHERE i.player = people.player), 0), last_at = MAX(last_at, COALESCE((SELECT MAX(at) ${newest}), 0)) ${where[0]}`, ...where.slice(1));
    this.sql.exec(`UPDATE people SET last_inquiry = COALESCE((SELECT inquiry ${newest} AND i.at = people.last_at ORDER BY i.id LIMIT 1), last_inquiry) ${where[0]}`, ...where.slice(1));
  }

  // ---- the admin's problem list ----
  async tell(item, code, message) {
    await this.hub.report({ id: `inq:case:${item.caseId}`, kind: "inquiry", caseId: item.caseId, player: { brand: item.player?.brand || String(item.brand || "") }, since: this.now(), code, message, item });
  }
  async notice(id, message, { brand = "", caseId = "", code = "notice" } = {}) {
    if (!(await this.hub.problem(id))) await this.hub.report({ id, kind: "inquiry", caseId, player: { brand }, since: this.now(), code, message });
  }
  async newNames({ player, after }) { if (player) for (const { name, known } of inquiriesOf(after)) if (!known) await this.newName(name); }
  async newName(name) {
    const id = `inq:name:${name.toLowerCase()}`;
    if ((await this.storage.get(`ok:${id}`)) || (await this.hub.problem(id)) || this.all("SELECT 1 AS yes FROM inquiries WHERE case_id = '' AND inquiry = ? LIMIT 1", name).length) return;
    await this.notice(id, `New inquiry option "${name}": counted as ${INTERNAL}. If that is wrong, the list in functions/_lib/inquiry-groups.js has to be changed.`, { code: "name" });
  }
  async resolve(id, how) {
    const item = await this.hub.problem(id);
    if (!item) return {};
    const [, what, ...rest] = id.split(":"), key = rest.join(":"), accept = how === "accept";
    return this.inLine(async () => {
      if (what === "case") {
        const report = item.item;
        if (accept && item.code === "several") {
          // The rows that fit are the same in every way, so the first free one stands for this case.
          const [{ fits = [], rows = [] }] = this.compare(report.player, [{ ...report, inquiry: nothingChosen(report.before) ? report.after : report.before }]);
          this.link(report, [...rows, ...fits.slice(0, 1)]);
          this.follow(report);
        }
        await this.hub.clear(id);
        if (!accept) await this.take({ ...report, before: report.before ?? report.after });
        await this.later();
      } else if (what === "sheet") {
        const [row] = this.all("SELECT * FROM inquiries WHERE id = ?", Number(key));
        if (row) this.sql.exec("UPDATE inquiries SET todo = ?, shown = ? WHERE id = ?", accept ? 0 : 1, accept ? caseText(this.cells(row)) : row.shown, row.id);
        await this.hub.clear(id);
        if (!accept) await this.batch();
      } else if (what === "row") {
        this.sql.exec("UPDATE people SET todo = ? WHERE player = ?", accept ? 0 : 1, key);
        await this.hub.clear(id);
        if (!accept) await this.batch();
      } else {
        if (what === "name" && accept) await this.storage.put(`ok:${id}`, true);
        if (accept || what === "tab" || what === "name") await this.hub.clear(id); else await this.batch();
      }
      const left = await this.hub.problem(id);
      return { problem: left?.message || "" };
    });
  }

  // ---- the batch every 5 minutes ----
  async later() {
    if (!(await this.storage.get("inquiriesAt"))) await this.storage.put("inquiriesAt", this.now() + BATCH_EVERY_MS);
    await this.hub.plan();
  }
  async due() { return (await this.on()) ? (await this.storage.get("inquiriesAt")) || 0 : 0; }
  alarm() { return this.inLine(() => this.batch()); }
  async batch() {
    if (!(await this.on())) return;
    await this.storage.put("inquiriesAt", this.now() + BATCH_EVERY_MS); // so it goes on after a restart in the middle
    await this.work();
    for (const [what, name, job] of [["table", "the Lark table Player Inquiry", () => this.sendTable()], ["sheetdown", "the Lark Sheet", () => this.sendSheet()]]) {
      const id = `inq:${what}`;
      try { await job(); await this.hub.clear(id); await this.storage.delete(`failed:${what}`); }
      catch (error) {
        const reason = String(error?.message || error).slice(0, 160), failed = ((await this.storage.get(`failed:${what}`)) || 0) + 1;
        console.warn("Inquiries not sent", what, reason);
        await this.storage.put(`failed:${what}`, failed);
        if (failed >= 3) { await this.hub.clear(id); await this.notice(id, `Inquiries wait: ${name} did not take them ${failed} times. They are kept and sent later. ${reason}`, { code: "failed" }); }
      }
    }
    if (this.all("SELECT 1 AS yes FROM waiting UNION ALL SELECT 1 FROM people WHERE todo = 1 UNION ALL SELECT 1 FROM inquiries WHERE todo = 1 LIMIT 1").length) return this.later();
    await this.storage.delete("inquiriesAt");
  }

  // ---- the Lark table: one row per player ----
  fieldsOf(person, counts) {
    const fields = Object.fromEntries(INQUIRY_COLUMNS.map((column) => [column, counts.get(column) || 0]));
    fields[IF.total] = INQUIRY_COLUMNS.reduce((sum, column) => sum + fields[column], 0);
    if (person.last_inquiry) Object.assign(fields, { [IF.last]: person.last_inquiry, [IF.lastAt]: person.last_at });
    return fields;
  }
  countsOf(players) {
    const counts = new Map(players.map((player) => [player, new Map()]));
    for (const some of parts(players, 90)) for (const row of this.all(`SELECT player, col, SUM(count) AS n FROM inquiries WHERE player IN (${marks(some)}) GROUP BY player, col`, ...some)) counts.get(row.player).set(row.col, row.n);
    return counts;
  }
  async sendTable() {
    let problem = null;
    for (let round = 0; round < 20; round++) {
      const people = this.all("SELECT * FROM people WHERE todo = 1 ORDER BY player LIMIT ?", TABLE_BATCH);
      if (!people.length) break;
      const counts = this.countsOf(people.map((person) => person.player)), updates = [];
      for (const person of people) {
        const fields = this.fieldsOf(person, counts.get(person.player));
        if (!person.record_id) person.record_id = await this.rowFor(person, fields);
        if (person.record_id === "stop") continue; // it is on the problem list
        updates.push({ person, recordId: person.record_id, fields });
      }
      try { if (updates.length) await this.table.updateMany(updates); this.sent(updates); }
      catch (error) {
        if (!(Number(error?.code) > 0) || error.retryable) throw error;
        // One bad row (removed in Lark, for example) must not hold back the others.
        for (const update of updates) {
          try { await this.table.updateMany([update]); this.sent([update]); }
          catch (one) {
            if (!(Number(one?.code) > 0) || one.retryable) throw one;
            if (Number(one.code) === 1254043) this.sql.exec("UPDATE people SET record_id = '' WHERE player = ?", update.person.player); // looked for again next time
            problem = one;
          }
        }
        if (problem) throw problem;
      }
    }
  }
  sent(updates) { for (const { person, recordId } of updates) this.sql.exec("UPDATE people SET todo = 0, record_id = ? WHERE player = ?", recordId, person.player); }
  // The player's row in the Lark table. Looked for right before one is added, so there are never two.
  async rowFor(person, fields) {
    const player = playerOf(person.username, person.brand), id = `inq:row:${person.player}`;
    const { row, several } = await this.table.find(player);
    if (several) {
      this.sql.exec("UPDATE people SET todo = 2 WHERE player = ?", person.player);
      await this.notice(id, `There are 2 or more rows for one player in the table Player Inquiry. Rows: ${several.map((one) => one.recordId).join(", ")}`, { brand: person.brand, code: "duplicate" });
      return "stop";
    }
    if (row) return row.recordId;
    // The same token on every try: Lark then never makes a second row.
    const token = (await this.storage.get(`newrow:${person.player}`)) || `${person.player}|${this.now()}`;
    await this.storage.put(`newrow:${person.player}`, token);
    const made = await this.table.create({ ...player, username: this.spelled(player) }, fields, token);
    this.sql.exec("UPDATE people SET record_id = ? WHERE player = ?", made.recordId, person.player);
    await this.storage.delete(`newrow:${person.player}`);
    return made.recordId;
  }

  // ---- the Lark Sheet: one row per inquiry ----
  cells(row) { return [row.brand, row.username, row.inquiry, row.count]; }
  sheetRow(row) { return [serialOf(row.day), row.month_only ? MONTH_ONLY : clockOf(row.at), row.brand, row.username, row.inquiry, row.count, row.case_id]; }
  // Is this line of the sheet the one of this inquiry, and does it say this?
  says(row, line, [brand, username, inquiry, count]) {
    const id = cell(line[6]);
    return (id ? id === row.case_id : dayIn(line[0]) === row.day && (row.month_only ? same(cell(line[1]), MONTH_ONLY) : clockIn(line[1]) === clockOf(row.at)))
      && same(cell(line[2]), brand) && same(cell(line[3]), username) && same(cell(line[4]), inquiry) && Number(cell(line[5])) === count;
  }
  isLine(row, line) { return this.says(row, line, JSON.parse(row.shown)); } // what was written there last
  isWritten(row, line) { return this.says(row, line, this.cells(row)); } // what it should say now
  async sendSheet() {
    const fixes = this.all("SELECT * FROM inquiries WHERE todo = 1 AND line <> 0 AND shown <> '' ORDER BY id LIMIT 1000");
    for (const tab of new Set(fixes.map((row) => row.tab))) for (const some of parts(fixes.filter((row) => row.tab === tab), FIX_BATCH)) await this.correct(tab, some);
    // Never written: a row that counted 0 before its turn came is not added at all.
    this.sql.exec("UPDATE inquiries SET todo = 0 WHERE todo = 1 AND line = 0 AND count = 0");
    for (let round = 0; round < 20; round++) {
      // A batch without a clear answer comes first, on the lines it was given.
      let rows = this.all("SELECT * FROM inquiries WHERE todo = 1 AND line > 0 AND shown = '' ORDER BY tab, line LIMIT ?", SHEET_BATCH), fresh = false;
      if (!rows.length) { fresh = true; rows = await this.giveLines(this.all("SELECT * FROM inquiries WHERE todo = 1 AND line = 0 ORDER BY id LIMIT ?", SHEET_BATCH)); }
      if (!rows.length) return;
      for (const tab of new Set(rows.map((row) => row.tab))) await this.writeLines(tab, rows.filter((row) => row.tab === tab), fresh);
    }
  }
  async tabNow(needed) {
    const tabs = await this.sheet.tabs();
    const kept = (await this.storage.get("sheetTab")) || this.sheet.firstTab();
    const now = tabs.find((tab) => tab.id === kept) || tabs.find((tab) => tab.title === kept);
    if (!now) throw new Error("The sheet's tab was not found (LARK_SHEET_INQUIRY_TAB).");
    const last = Math.max(1, this.all("SELECT MAX(line) AS n FROM inquiries WHERE tab = ?", now.id)[0].n || 0);
    const rows = last + needed;
    if (rows <= this.tabRows && (rows <= now.rows || rows * now.columns <= TAB_CELLS)) return { ...now, last };
    return this.nextTab(now, tabs);
  }
  // The tab is full: the next one in the same file, made once. A tab that already has the next name is used.
  async nextTab(now, tabs) {
    const number = /(\d+)\s*$/.exec(now.title), title = number ? now.title.replace(/\d+\s*$/, String(Number(number[1]) + 1)) : `${now.title} 2`;
    let next = tabs.find((tab) => tab.title === title);
    if (!next) {
      const id = await this.sheet.addTab(title, now.index + 1);
      next = (await this.sheet.tabs()).find((tab) => tab.id === id || tab.title === title);
      if (!next) throw new Error(`The new tab "${title}" was not found.`);
    }
    const [header] = await this.sheet.read(next.id, 1, 1);
    if (isEmpty(header)) {
      if (next.columns > HEADER.length) {
        await this.sheet.dropColumns(next.id, HEADER.length + 1, next.columns).catch((error) => console.warn("Extra columns stay", String(error?.message || error).slice(0, 100)));
        next = (await this.sheet.tabs()).find((tab) => tab.id === next.id) || next;
      }
      await this.sheet.write(next.id, 1, [HEADER]);
    }
    await this.storage.put("sheetTab", next.id);
    await this.notice(`inq:tab:${next.id}`, `The tab "${now.title}" is full. New inquiries go to the new tab "${title}" in the same file.`, { code: "tab" });
    return { ...next, last: 1 };
  }
  // The next free lines of the tab. Lines somebody filled in by hand are never written over.
  async giveLines(rows) {
    if (!rows.length) return [];
    const tab = await this.tabNow(rows.length);
    let from = tab.last + 1;
    for (;;) {
      const to = Math.min(tab.rows, from + SHEET_BATCH - 1);
      const used = to >= from ? (await this.sheet.read(tab.id, from, to)).findLastIndex((line) => !isEmpty(line)) : -1;
      if (used < 0) break;
      from += used + 1;
    }
    const missing = from + rows.length - 1 - tab.rows;
    if (missing > 0) await this.sheet.addRows(tab.id, missing);
    rows.forEach((row, i) => { Object.assign(row, { tab: tab.id, line: from + i }); this.sql.exec("UPDATE inquiries SET tab = ?, line = ? WHERE id = ?", tab.id, row.line, row.id); });
    return rows;
  }
  // fresh: the lines were read as empty a moment ago.
  async writeLines(tab, rows, fresh) {
    const from = rows[0].line, to = rows.at(-1).line;
    if (!fresh) { const { rows: size = to } = (await this.sheet.tabs()).find((one) => one.id === tab) || {}; if (size < to) await this.sheet.addRows(tab, to - size); }
    const lines = fresh ? rows.map(() => [null]) : await this.sheet.read(tab, from, to);
    const open = fresh ? rows : rows.filter((row) => !this.isWritten(row, lines[row.line - from]));
    // Somebody typed on a line that was given out: those inquiries get new lines.
    for (const row of open) if (!isEmpty(lines[row.line - from])) { this.sql.exec("UPDATE inquiries SET tab = '', line = 0 WHERE id = ?", row.id); row.line = 0; }
    const left = open.filter((row) => row.line);
    // Runs of lines that follow each other: one write for each.
    const runs = [];
    for (const row of left) { const run = runs.at(-1); if (run && run.at(-1).line === row.line - 1) run.push(row); else runs.push([row]); }
    for (const run of runs) { await this.sheet.format(tab, run[0].line, run.at(-1).line); await this.sheet.write(tab, run[0].line, run.map((row) => this.sheetRow(row))); }
    for (const row of rows) if (row.line) this.shown(row);
  }
  shown(row) { this.sql.exec("UPDATE inquiries SET todo = 0, shown = ? WHERE id = ?", caseText(this.cells(row)), row.id); }
  async correct(tab, rows) {
    const known = rows.filter((row) => row.line > 0).map((row) => row.line);
    const found = known.length ? await this.sheet.readLines(tab, known) : new Map(), nothing = Array(7).fill(null);
    let whole = null;
    const changes = [], done = [];
    for (const row of rows) {
      if (this.isWritten(row, found.get(row.line) || nothing)) { done.push(row); continue; } // written before, without a clear answer
      let { line } = row;
      if (!this.isLine(row, found.get(line) || nothing)) {
        whole ||= await this.readAll(tab);
        const fits = [...whole].filter(([, values]) => this.isLine(row, values)).map(([number]) => number);
        if (fits.length !== 1) {
          this.sql.exec("UPDATE inquiries SET todo = 2 WHERE id = ?", row.id);
          await this.notice(`inq:sheet:${row.id}`, `The row of this case was not found exactly once in the sheet (${fits.length} fit), so the sheet was not changed. It should now say "${row.inquiry}", Count ${row.count}. The table and the report are correct.`, { brand: row.brand, caseId: row.case_id, code: "sheet" });
          continue;
        }
        [line] = fits;
        this.sql.exec("UPDATE inquiries SET line = -id WHERE tab = ? AND line = ? AND id <> ?", tab, line, row.id);
        this.sql.exec("UPDATE inquiries SET line = ? WHERE id = ?", line, row.id);
      }
      const old = JSON.parse(row.shown), now = this.cells(row);
      changes.push({ line, cells: Object.fromEntries(["C", "D", "E", "F"].map((column, i) => [column, now[i]]).filter((_, i) => now[i] !== old[i])) });
      done.push(row);
    }
    if (changes.length) await this.sheet.correct(tab, changes);
    for (const row of done) this.shown(row);
  }
  async readAll(tab) {
    const { rows = 0 } = (await this.sheet.tabs()).find((one) => one.id === tab) || {}, lines = new Map();
    for (let from = 2; from <= rows; from += READ_ROWS) (await this.sheet.read(tab, from, Math.min(rows, from + READ_ROWS - 1))).forEach((line, i) => { if (!isEmpty(line)) lines.set(from + i, line); });
    return lines;
  }

  // ---- for the script (scripts/inquiry-import.mjs) ----
  async tabs() {
    const tabs = await this.sheet.tabs(), first = tabs.find((tab) => [tab.id, tab.title].includes(this.sheet.firstTab()));
    if (!first) throw Object.assign(new Error("The sheet's tab was not found (LARK_SHEET_INQUIRY_TAB)."), { status: 400 });
    const name = first.title.replace(/\s*\d+\s*$/, "");
    return tabs.filter((tab) => tab.id === first.id || (tab.title.startsWith(name) && /^\s*\d+\s*$/.test(tab.title.slice(name.length)))).sort((a, b) => a.index - b.index).map(({ id, title, rows }) => ({ id, title, rows }));
  }
  // One part of a tab. A line that is already here is not added again; when one says something else, nothing is added.
  importLines({ tab, from, to }) {
    return this.inLine(async () => {
      if (from === 1) {
        const [header] = await this.sheet.read(tab, 1, 1);
        if (HEADER.some((name, i) => !same(cell(header[i]), name))) throw Object.assign(new Error(`The first row of the tab must be: ${HEADER.join(", ")}`), { status: 400 });
        from = 2;
      }
      const lines = to >= from ? await this.sheet.read(tab, from, to) : [];
      const known = new Map(this.all("SELECT * FROM inquiries WHERE tab = ? AND line BETWEEN ? AND ?", tab, from, to).map((row) => [row.line, row]));
      const items = [], bad = [], names = new Set(), players = new Set();
      let rows = 0, count = 0, differs = 0;
      lines.forEach((line, i) => {
        if (isEmpty(line) || cell(line[6]) === TEST_ID) return;
        const number = from + i, day = dayIn(line[0]), month = same(cell(line[1]), MONTH_ONLY), clock = month ? "00:00" : clockIn(line[1]), n = Number(cell(line[5]) || NaN), inquiry = inquiryOf(cell(line[4]));
        if (!day || !clock || !Number.isInteger(n) || n < 0 || !inquiry) { bad.push(number); return; }
        rows += 1; count += n;
        const username = cell(line[3]), brand = cell(line[2]).toUpperCase(), shown = [brand, username, cell(line[4]), n], old = known.get(number);
        if (old) { if (!this.isWritten(old, line) && !(old.shown && this.isLine(old, line))) differs += 1; return; }
        const player = playerOf(username, brand);
        if (!inquiry.known) names.add(inquiry.name);
        if (player) players.add(player.key);
        items.push({ case_id: cell(line[6]), at: Date.parse(`${day}T${clock}:00+08:00`), day, month_only: Number(month), player, brand, username, inquiry: inquiry.name, col: inquiry.column, count: n, tab, line: number, shown: caseText(shown), todo: 0 });
      });
      if (!differs) this.insert(items);
      return { rows, count, added: differs ? 0 : items.length, differs, bad: bad.slice(0, 50), badCount: bad.length, names: [...names] };
    });
  }
  // After the import: the totals here, and one page of the Lark table to compare them with.
  async imported() {
    this.recount("", 0);
    this.sql.exec("UPDATE people SET record_id = ''"); // read again from the table right after this
    const [{ rows, count, players }] = this.all("SELECT COUNT(*) AS rows, COALESCE(SUM(count), 0) AS count, COUNT(DISTINCT player) AS players FROM inquiries WHERE line > 0");
    return { rows, count, players };
  }
  async comparePage({ pageToken = "" }) {
    const { rows, next } = await this.table.page(pageToken);
    const items = rows.map(({ recordId, fields }) => ({ recordId, fields, player: playerOf(cell(toDisplay(fields[IF.username])), cell(toDisplay(fields[IF.brand]))) })).filter((item) => item.player);
    const counts = this.countsOf([...new Set(items.map((item) => item.player.key))]), differs = [], twice = [];
    const number = (value) => Number(cell(toDisplay(value)) || 0);
    for (const { recordId, fields, player } of items) {
      const [known] = this.all("SELECT * FROM people WHERE player = ?", player.key);
      if (known?.record_id && known.record_id !== recordId) { twice.push(recordId); continue; }
      if (!known) this.sql.exec("INSERT INTO people (player, grp, brand, username, record_id, total, last_inquiry, last_at, todo) VALUES (?, ?, ?, ?, ?, 0, '', 0, 0)", player.key, player.group, player.brand, player.username, recordId);
      const lastAt = number(fields[IF.lastAt]), last = cell(toDisplay(fields[IF.last]));
      this.sql.exec("UPDATE people SET record_id = ? WHERE player = ?", recordId, player.key);
      if (lastAt > (known?.last_at || 0) && last) this.sql.exec("UPDATE people SET last_at = ?, last_inquiry = ? WHERE player = ?", lastAt, last, player.key);
      const mine = counts.get(player.key), total = [...mine.values()].reduce((sum, n) => sum + n, 0);
      if (number(fields[IF.total]) !== total || INQUIRY_COLUMNS.some((column) => number(fields[column]) !== (mine.get(column) || 0))) differs.push({ brand: player.brand, recordId, table: number(fields[IF.total]), here: total });
    }
    // Players with a Player Profile row and old inquiries here, but no row in the table: they get one at their next inquiry.
    const [{ n: missing }] = next ? [{ n: 0 }] : this.all("SELECT COUNT(*) AS n FROM people WHERE record_id = '' AND total > 0 AND player IN (SELECT player FROM rows WHERE gone_at = 0)");
    return { rows: rows.length, next, differs, twice, missing };
  }
  // The cases of the Customer Approaching table, a few players at a time. mode: "check" writes nothing; "mark" only takes over
  // what is already counted; "add" counts the rest too, and catches up changes.
  async cases({ players, mode }) {
    const counts = (await this.storage.get("counts")) || {};
    if (!counts.TC?.at || !counts.ZYRA?.at) throw Object.assign(new Error("The copy of the two Player Profile tables is not complete yet. Turn a Player Profile switch ON (Part 1), wait 10 minutes and try again."), { status: 400 });
    if (mode === "add" && !(await this.on())) return { off: true };
    return this.inLine(async () => {
      const answers = [];
      for (const { player: { username, brand }, cases } of players) {
        const player = playerOf(username, brand);
        if (!player || !(await this.hub.find(player))) { answers.push(cases.map(() => ({ verdict: "skip" }))); continue; }
        const known = new Map(parts(cases, 90).flatMap((some) => this.all(`SELECT * FROM cases WHERE case_id IN (${marks(some)})`, ...some.map((item) => item.caseId))).map((row) => [row.case_id, row]));
        const compared = new Map(this.compare(player, cases.filter((item) => !known.has(item.caseId))).map((answer) => [answer.item.caseId, answer]));
        const list = [];
        for (const item of cases) {
          const report = { caseId: item.caseId, createdAt: item.createdAt, table: item.table, player, before: item.inquiry, after: item.inquiry, at: item.modifiedAt || item.createdAt }, old = known.get(item.caseId);
          let verdict, added = 0;
          if (old) {
            const has = this.all("SELECT inquiry FROM inquiries WHERE case_id = ? AND count > 0", item.caseId).map((row) => row.inquiry), want = inquiriesOf(item.inquiry);
            const equal = nothingChosen(item.inquiry) || report.at < old.seen || (old.player === player.key && has.length === want.length && want.every(({ name }) => has.some((one) => same(one, name))));
            verdict = equal ? "known" : "edited";
            if (!equal && mode === "add") { this.follow(report, old); await this.newNames(report); }
          } else {
            const answer = compared.get(item.caseId);
            verdict = answer.verdict; added = answer.verdict === "changed" ? 0 : answer.missing.length;
            if (mode === "add" || (mode === "mark" && ["found", "several"].includes(verdict))) await this.settle(report, answer);
          }
          list.push({ verdict, added, names: inquiriesOf(item.inquiry).filter((one) => !one.known).map((one) => one.name) });
        }
        answers.push(list);
      }
      if (mode === "add") await this.later();
      return { answers };
    });
  }
  // Old cases without a username: only shown, never counted. One line for each brand.
  async nameless({ brand, caseIds }) {
    const id = `inq:nameless:${brand}`;
    await this.hub.clear(id);
    await this.notice(id, `${caseIds.length} old cases have an inquiry but no username, so they could not be compared with the old data and are not counted: ${caseIds.slice(0, 30).join(", ")}${caseIds.length > 30 ? " and more (the script lists them)" : ""}`, { brand, code: "player" });
    return {};
  }
  // One row to look at before the switch goes ON: does a username that starts with 0 stay as it is?
  testRow() {
    return this.inLine(async () => {
      const [{ n }] = this.all("SELECT COUNT(*) AS n FROM inquiries WHERE line > 0");
      if (!n) throw Object.assign(new Error("Import the old rows first (--import)."), { status: 400 });
      const [row] = await this.giveLines([{ id: 0 }]), day = dayOf(this.now());
      await this.sheet.format(row.tab, row.line, row.line);
      await this.sheet.write(row.tab, row.line, [[serialOf(day), clockOf(this.now()), "RM", "0123", "TEST ROW - please delete this row", 0, TEST_ID]]);
      const [line] = await this.sheet.read(row.tab, row.line, row.line);
      return { line: row.line, tab: (await this.sheet.tabs()).find((tab) => tab.id === row.tab)?.title || row.tab, username: line[3], kept: line[3] === "0123" };
    });
  }
  async status() {
    const [sums] = this.all("SELECT COUNT(*) AS rows, COALESCE(SUM(count), 0) AS total FROM inquiries");
    const [{ n: waiting }] = this.all("SELECT (SELECT COUNT(*) FROM waiting) + (SELECT COUNT(*) FROM inquiries WHERE todo = 1) AS n");
    return { ...sums, waiting, ready: !!(await this.storage.get("inquiriesReady")) };
  }
}
