// Every player inquiry: one row per inquiry in this database (the hub's SQL), a row per player in the Lark table "Player
// Inquiry", and a row per inquiry in the Lark Sheet. This database is what counts; Lark gets the changes in one batch every
// 5 minutes, always as final numbers, so sending something twice never counts it twice.
//
// The 91,846 rows that were in the sheet before the go-live come in last, some of them every night (old-inquiries.js), so the
// free daily limit of the database is never used up. Until all are in:
//   - the Lark table keeps what it had: total = what the row had before the app first wrote it (people.base) + the new ones
//   - a saved case from before COUNTED_UNTIL waits (table held): only the old rows can say if it was counted already
//
// SQL tables. The free plan allows 5 million read and 100,000 written rows a day for ALL Durable Objects of the account, and
// one used-up limit stops the player search too. An index costs one written row each time, and a query without one reads the
// whole table. SQLite uses a partial index only when the query says the index's WHERE in the same words: do not leave it out.
//   inquiries -> one inquiry. id < FIRST_NEW = an old row, and the id is its line in the sheet. case_id '' = its case is not
//                known. A changed inquiry changes its row; one that is no longer on the case gets count 0. Rows are never deleted.
//                tab, line = where it is in the sheet; shown = what the sheet has there ('' = not written yet); todo 1 = the sheet has to follow
//   cases     -> the cases that were counted, so a case never counts twice. Not touched when the case row is deleted in Lark
//   people    -> per player: the row in the Lark table, the total and the last inquiry. todo 1 = the Lark table has to follow.
//                base = the numbers the Lark row had before the app wrote it ('' = not read yet, '{}' = there was no row);
//                delta = where the Lark table and the old rows did not agree: the table keeps its number
//   waiting   -> saved cases that still have to be looked at; held -> the ones that wait for the old rows
//   names     -> the brands and inquiries there are, for the filters of the report
import { inquiriesOf, inquiryOf, INQUIRY_COLUMNS, INTERNAL, nothingChosen } from "../../functions/_lib/inquiry-groups.js";
import { pickRow, playerOf } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { HEADER, IF, READ_ROWS } from "./lark-inquiry.js";
import { caseText, cell, clockIn, clockOf, dayIn, dayOf, FIRST_NEW, isEmpty, marks, minuteOf, MONTH_ONLY, parts, refused, same, serialOf, sumOf, valuesOf, weekOf } from "./inquiry-cells.js";
import { oldRows } from "./old-inquiries.js";

export { dayOf, FIRST_NEW, weekOf };
export const BATCH_EVERY_MS = 5 * 60_000;
// The table and the sheet were filled up to the cases created on 28 December 2026, 22:16 Malaysia time (that minute included).
export const COUNTED_UNTIL = Date.parse("2026-12-28T22:17:00+08:00");
export const TAB_ROWS = 250_000;
const TAB_CELLS = 1_990_000; // Lark allows 2,000,000 cells in one tab, empty ones too
const SHEET_BATCH = 500, FIX_BATCH = 100, TABLE_BATCH = 200;
// The free plan allows 50 calls to other servers for one alarm. Searches do not count (the Lark queue makes them), every write
// of the table and every call of the sheet does. What does not fit goes with the next batch.
const TABLE_CALLS = 15, SHEET_CALLS = 30;
const PEOPLE_BATCH = 1_000, LOOK_ONE_BY_ONE = 20, NEW_ROWS = 100, NEW_CALLS = 8, HELD_BATCH = 500;
const NO_PROFILE_MS = 60 * 60_000, CLAIM_MS = 10 * 60_000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, case_id TEXT NOT NULL, at INTEGER NOT NULL, day TEXT NOT NULL, week TEXT NOT NULL, month_only INTEGER NOT NULL,
    player TEXT NOT NULL, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, inquiry TEXT NOT NULL, col TEXT NOT NULL, count INTEGER NOT NULL,
    tab TEXT NOT NULL, line INTEGER NOT NULL, shown TEXT NOT NULL, todo INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS inquiries_player ON inquiries (player)",
  `CREATE INDEX IF NOT EXISTS inquiries_day ON inquiries (day) WHERE id >= ${FIRST_NEW}`,
  "CREATE INDEX IF NOT EXISTS inquiries_case ON inquiries (case_id) WHERE case_id <> ''",
  "CREATE INDEX IF NOT EXISTS inquiries_todo ON inquiries (todo) WHERE todo = 1",
  "CREATE TABLE IF NOT EXISTS cases (case_id TEXT PRIMARY KEY, player TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL, tbl TEXT NOT NULL) WITHOUT ROWID",
  `CREATE TABLE IF NOT EXISTS people (player TEXT PRIMARY KEY, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, record_id TEXT NOT NULL,
    base TEXT NOT NULL, delta TEXT NOT NULL, total INTEGER NOT NULL, last_inquiry TEXT NOT NULL, last_at INTEGER NOT NULL, todo INTEGER NOT NULL) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS people_todo ON people (todo) WHERE todo = 1",
  "CREATE TABLE IF NOT EXISTS waiting (case_id TEXT PRIMARY KEY, at INTEGER NOT NULL, tries INTEGER NOT NULL, report TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS held (case_id TEXT PRIMARY KEY, report TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS names (kind TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (kind, a, b)) WITHOUT ROWID",
];
export class InquiryBook {
  constructor({ hub, table, sheet, background = (promise) => { promise.catch(() => {}); }, tabRows = TAB_ROWS }) {
    Object.assign(this, { hub, table, sheet, background, tabRows, storage: hub.storage, sql: hub.sql, now: hub.now });
    this.line = Promise.resolve();
    this.noProfile = new Map(); // player -> when Lark last said there is no Player Profile row
    this.kept = null; // { tab, title, end, next, phase, done, ... }: the old rows and how far they are (old-inquiries.js)
    this.named = new Set();
    this.newRows = NEW_ROWS; this.refusedRows = new Set(); // new rows in one call, and the players whose row Lark refused
    for (const statement of SCHEMA) this.sql.exec(statement);
  }
  // The state of the old rows. Loaded before every job, so the rest can ask `this.done` without waiting.
  async load() { this.kept ||= (await this.storage.get("old")) || { done: false }; return this.kept; }
  get done() { return this.kept?.done === true; }
  all(query, ...values) { return this.sql.exec(query, ...values).toArray(); }
  inLine(job) { const turn = this.line.then(() => this.load()).then(job); this.line = turn.catch(() => {}); return turn; }
  async on() { return (await this.hub.switches()).inquiries; }

  // ---- a case was saved ----
  // Kept first, so nothing is lost when Lark does not answer or this object restarts; counted with the next batch, so a case
  // that is saved three times in five minutes is one piece of work. The oldest `before` and `was` stay.
  async event(report) {
    if (!(await this.on())) return { off: true };
    const place = ["held", "waiting"].map((name) => [name, this.all(`SELECT report FROM ${name} WHERE case_id = ?`, report.caseId)[0]]).find(([, row]) => row);
    const old = place ? JSON.parse(place[1].report) : null;
    if (!old || old.at <= report.at) {
      const next = JSON.stringify(old ? { ...report, before: old.before, was: old.was, claim: report.claim || old.claim, createdAt: report.createdAt || old.createdAt } : report);
      if (place?.[0] === "held") this.sql.exec("UPDATE held SET report = ? WHERE case_id = ?", next, report.caseId);
      else this.sql.exec("INSERT OR REPLACE INTO waiting (case_id, at, tries, report) VALUES (?, ?, 0, ?)", report.caseId, report.at, next);
    }
    await this.later();
    return { kept: true };
  }
  async work() {
    this.parked = 0;
    if (!(await this.on())) return;
    // All old rows are in: the cases that waited for them.
    if (this.done) for (const { case_id: caseId, report } of this.all("SELECT * FROM held LIMIT ?", HELD_BATCH)) {
      this.sql.exec("INSERT OR IGNORE INTO waiting (case_id, at, tries, report) VALUES (?, ?, 0, ?)", caseId, JSON.parse(report).at, report);
      this.sql.exec("DELETE FROM held WHERE case_id = ?", caseId);
    }
    let failed = 0;
    for (const { case_id: caseId, tries, report } of this.all("SELECT * FROM waiting ORDER BY tries, at LIMIT 1000")) {
      if (failed === 3) break; // Lark does not answer: the others wait too
      try {
        // Saved again meanwhile: the newer report stays. Nothing waits between the two statements.
        const answer = await this.take(JSON.parse(report));
        if (answer === "wait") { this.parked += 1; continue; }
        if (answer === "hold") this.sql.exec("INSERT OR REPLACE INTO held (case_id, report) SELECT case_id, report FROM waiting WHERE case_id = ?", caseId);
        this.sql.exec("DELETE FROM waiting WHERE case_id = ? AND (report = ? OR EXISTS (SELECT 1 FROM held WHERE case_id = ?))", caseId, report, caseId);
      } catch (error) {
        console.warn("Inquiry waits", JSON.stringify({ case: caseId, try: tries + 1, reason: String(error?.message || error).slice(0, 100) }));
        this.sql.exec("UPDATE waiting SET tries = tries + 1 WHERE case_id = ? AND report = ?", caseId, report);
        failed += 1;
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
    // A case that was counted stays with its player, also when the Player Profile row is gone meanwhile.
    const row = player && (known?.player === player.key || (await this.profileRow(player)));
    if (player && !row) {
      // The first claim of a player adds the row, and may still be on its way or on the problem list.
      if (report.claim && (this.now() - report.at < CLAIM_MS || (await this.hub.problem(report.caseId)))) return "wait";
      if (!known) return; // no Player Profile row: nothing is stored
    }
    if (!known && !report.createdAt) report.createdAt = await this.hub.lark.caseCreatedAt(report.table, report.caseId);
    if (!known && report.createdAt && report.createdAt < COUNTED_UNTIL && !this.done) return "hold";
    const item = { ...report, player: row ? player : null };
    if (known) { this.follow(item, known); return this.newNames(item); }
    if (!report.createdAt) return this.tell(item, "time", "The time of this case could not be read, so its inquiry is not counted.");
    // An old case nobody marked: what it had BEFORE this save may be in the old data.
    const before = nothingChosen(report.before) ? report.after : report.before;
    const [answer] = this.compare(was || player, [{ ...item, inquiry: before }]);
    await this.settle(item, answer);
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
    const rows = parts(minutes, 90).flatMap((some) => this.all(`SELECT * FROM inquiries INDEXED BY inquiries_player WHERE player = ? AND case_id = '' AND month_only = 0 AND count > 0 AND at IN (${marks(some)}) ORDER BY id`, player.key, ...some));
    const taken = new Set();
    for (const answer of answers) {
      const { item } = answer, wanted = inquiriesOf(item.inquiry);
      if (nothingChosen(item.inquiry)) { answer.verdict = "none"; continue; }
      const second = Math.floor(item.createdAt / 1_000) * 1_000;
      if (this.all("SELECT 1 AS yes FROM inquiries i INDEXED BY inquiries_player JOIN cases c ON c.case_id = i.case_id WHERE i.player = ? AND i.at >= ? AND i.at < ? AND i.case_id <> ? AND c.tbl <> ? LIMIT 1", player.key, second, second + 1_000, item.caseId, item.table || "").length) { answer.verdict = "copy"; continue; }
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
  follow({ caseId, player, after, at, monthOnly = false }, known = this.all("SELECT * FROM cases WHERE case_id = ?", caseId)[0]) {
    if (at < known.seen || nothingChosen(after)) return false;
    const rows = this.all("SELECT * FROM inquiries WHERE case_id = ? AND case_id <> '' ORDER BY id", caseId);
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
        this.nameOf("inquiry", column, name);
      } else this.insert([{ case_id: caseId, at: known.at, player, inquiry: name, col: column, month_only: Number(monthOnly || rows.some((one) => one.month_only)) }]);
    }
    for (const row of gone) this.sql.exec("UPDATE inquiries SET count = ?, todo = 1 WHERE id = ?", row.count - 1, row.id);
    if (moved) this.sql.exec("UPDATE inquiries SET player = ?, grp = ?, brand = ?, username = ?, todo = 1 WHERE case_id = ? AND case_id <> ''", player.key, player.group, player.brand, this.spelled(player), caseId);
    for (const key of new Set([known.player, player?.key])) if (key) this.recount(key);
    return true;
  }
  // The username as it is written on the Player Profile row.
  spelled(player) { return this.all("SELECT username FROM rows WHERE player = ? ORDER BY gone_at, record_id LIMIT 1", player.key)[0]?.username || player.username; }
  insert(items) {
    const columns = ["id", "case_id", "at", "day", "week", "month_only", "player", "grp", "brand", "username", "inquiry", "col", "count", "tab", "line", "shown", "todo"];
    let next = items.every((item) => item.id) ? 0 : Math.max(FIRST_NEW, (this.all("SELECT MAX(id) AS n FROM inquiries")[0].n || 0) + 1);
    const rows = items.map((item) => {
      const day = item.day || dayOf(item.at), { player } = item, brand = player?.brand || item.brand || "";
      if (brand) this.nameOf("brand", player?.group || "", brand);
      this.nameOf("inquiry", item.col, item.inquiry);
      return [item.id || next++, item.case_id, item.at, day, weekOf(day), item.month_only || 0, player?.key || "", player?.group || "", brand, item.username ?? this.spelled(player), item.inquiry, item.col, item.count ?? 1, item.tab || "", item.line || 0, item.shown || "", item.todo ?? 1];
    });
    for (const some of parts(rows, 5)) this.sql.exec(`INSERT OR IGNORE INTO inquiries (${columns.join(", ")}) VALUES ${some.map((row) => `(${marks(row)})`).join(", ")}`, ...some.flat());
  }
  nameOf(kind, a, b) {
    const key = caseText([kind, a, b]);
    if (this.named.has(key)) return;
    this.sql.exec("INSERT OR IGNORE INTO names (kind, a, b) VALUES (?, ?, ?)", kind, a, b);
    this.named.add(key);
  }
  // Total and last inquiry of one player. The last inquiry only moves forward. A "month only" row the app added has no time, so
  // it is never the last inquiry.
  recount(key) {
    const rows = this.all(`SELECT id, at, inquiry, count, month_only, grp, brand, username FROM inquiries WHERE player = ? ${this.done ? "" : `AND id >= ${FIRST_NEW}`} ORDER BY id`, key);
    const [person] = this.all("SELECT * FROM people WHERE player = ?", key), one = person || rows[0];
    if (!one) return;
    const total = rows.reduce((sum, row) => sum + row.count, sumOf(this.extraOf(person))), counted = rows.filter((row) => row.count > 0 && !(row.month_only && row.id >= FIRST_NEW));
    const at = counted.reduce((last, row) => Math.max(last, row.at), person?.last_at || 0), last = counted.find((row) => row.at === at)?.inquiry || person?.last_inquiry || "";
    this.sql.exec(`INSERT INTO people (player, grp, brand, username, record_id, base, delta, total, last_inquiry, last_at, todo) VALUES (?, ?, ?, ?, '', '', '', ?, ?, ?, 1)
      ON CONFLICT (player) DO UPDATE SET total = excluded.total, last_inquiry = excluded.last_inquiry, last_at = excluded.last_at, todo = 1`, key, one.grp, one.brand, one.username, total, last, at);
  }
  // What is added to the counted rows of a player: while the old rows come in, the numbers the Lark table had without the app.
  extraOf(person) { return JSON.parse((this.done ? person?.delta : person?.base) || "{}").c || {}; }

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
    if ((await this.storage.get(`ok:${id}`)) || (await this.hub.problem(id)) || this.all("SELECT 1 AS yes FROM names WHERE kind = 'old' AND a = ?", name.toLowerCase()).length) return;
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
        if (!accept) await this.event({ ...report, before: report.before ?? report.after });
        await this.batch();
      } else if (what === "sheet") {
        const [row] = this.all("SELECT * FROM inquiries WHERE id = ?", Number(key));
        if (row) this.sql.exec("UPDATE inquiries SET todo = ?, shown = ? WHERE id = ?", accept ? 0 : 1, accept ? caseText(this.cells(row)) : row.shown, row.id);
        await this.hub.clear(id);
        if (!accept) await this.batch();
      } else if (what === "old") {
        // The table and the old rows did not agree for some players. Taken off the list: the table follows the sheet from now on.
        if (accept && key === "differs") for (const { player } of this.all("SELECT player FROM people WHERE delta <> ''")) { this.sql.exec("UPDATE people SET delta = '' WHERE player = ?", player); this.recount(player); }
        await this.hub.clear(id);
        await this.later();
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
    // The alarm is set again when it is gone: after the free daily limit was used up, a new save starts everything again.
    if ((await this.storage.get("inquiriesAt")) && (await this.storage.getAlarm())) return;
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
    const some = (where, from = 0) => this.all(`SELECT 1 AS yes FROM ${where} LIMIT 1 OFFSET ${from}`).length > 0;
    const left = ["people WHERE todo = 1", "inquiries WHERE todo = 1", ...(this.done ? ["held"] : [])].some((where) => some(where));
    // For the script: when the last batch ended, and if it had to leave something (not a case that waits for its claim).
    this.last = { at: this.now(), left: left || some("waiting", this.parked) };
    if (!left && !some("waiting")) await this.storage.delete("inquiriesAt");
  }

  // ---- the Lark table: one row per player ----
  fieldsOf(person, counts) {
    const extra = this.extraOf(person);
    const fields = Object.fromEntries(INQUIRY_COLUMNS.map((column) => [column, Math.max(0, (counts.get(column) || 0) + (extra[column] || 0))]));
    fields[IF.total] = INQUIRY_COLUMNS.reduce((sum, column) => sum + fields[column], 0);
    if (person.last_inquiry) Object.assign(fields, { [IF.last]: person.last_inquiry, [IF.lastAt]: person.last_at });
    return fields;
  }
  countsOf(players, which = this.done ? "" : `AND id >= ${FIRST_NEW}`) {
    const counts = new Map(players.map((player) => [player, new Map()]));
    for (const some of parts(players, 90)) for (const row of this.all(`SELECT player, col, SUM(count) AS n FROM inquiries INDEXED BY inquiries_player WHERE player IN (${marks(some)}) ${which} GROUP BY player, col`, ...some)) counts.get(row.player).set(row.col, row.n);
    return counts;
  }
  async sendTable() {
    const people = this.all("SELECT * FROM people WHERE todo = 1 ORDER BY player LIMIT ?", PEOPLE_BATCH);
    if (!people.length) return;
    const calls = { left: TABLE_CALLS, problem: null };
    // New rows that are refused do not hold back the players who have one.
    await this.findRows(people.filter((person) => !person.record_id), calls).catch((error) => { if (!(Number(error?.code) > 0) || error.retryable) throw error; calls.problem = error; });
    for (const some of parts(people.filter((person) => person.record_id), TABLE_BATCH)) {
      const counts = this.countsOf(some.map((person) => person.player));
      await this.updateRows(some.map((person) => ({ person, recordId: person.record_id, fields: this.fieldsOf(person, counts.get(person.player)) })), calls);
    }
    if (calls.problem) throw calls.problem;
  }
  async updateRows(updates, calls) {
    if (calls.left < 1) return; // the next batch
    calls.left -= 1;
    try { await this.table.updateMany(updates); this.sent(updates); }
    catch (error) {
      if (!(Number(error?.code) > 0) || error.retryable) throw error;
      calls.problem = error;
      // One bad row (removed in Lark, for example) must not hold back the others: it is looked for by halves.
      if (updates.length > 1) for (const half of parts(updates, Math.ceil(updates.length / 2))) await this.updateRows(half, calls);
      else if (Number(error.code) === 1254043) this.sql.exec("UPDATE people SET record_id = '' WHERE player = ?", updates[0].person.player); // looked for again next time
    }
  }
  sent(updates) { for (const { person } of updates) this.sql.exec("UPDATE people SET todo = 0 WHERE player = ?", person.player); }
  // The players' rows in the Lark table. For more than a few the whole table is read once: 36 calls instead of 1,000.
  async findRows(people, calls) {
    const none = [];
    let all = null;
    if (people.length > LOOK_ONE_BY_ONE) {
      all = new Map(people.map((person) => [person.player, []]));
      for (let pageToken = "", more = true; more;) {
        const { rows, next } = await this.table.page(pageToken);
        for (const row of rows) all.get(playerOf(cell(toDisplay(row.fields[IF.username])), cell(toDisplay(row.fields[IF.brand])))?.key)?.push(row);
        pageToken = next; more = !!next;
      }
    }
    for (const person of people) {
      const player = playerOf(person.username, person.brand), { row, several } = all ? pickRow(all.get(person.player), player) : await this.table.find(player);
      if (several) {
        this.sql.exec("UPDATE people SET todo = 2 WHERE player = ?", person.player);
        await this.notice(`inq:row:${person.player}`, `There are 2 or more rows for one player in the table Player Inquiry. Rows: ${several.map((one) => one.recordId).join(", ")}`, { brand: person.brand, code: "duplicate" });
      } else if (row) this.rowIs(person, row.recordId, valuesOf(row.fields));
      else none.push(person);
    }
    if (none.length) await this.addRows(none, calls);
  }
  // What the row has now is kept before the app writes it for the first time.
  rowIs(person, recordId, values) {
    const first = !this.done && person.base === "";
    if (first) person.base = JSON.stringify(values);
    if (first && values.last && values.lastAt > person.last_at) Object.assign(person, { last_at: values.lastAt, last_inquiry: values.last });
    person.record_id = recordId;
    this.sql.exec("UPDATE people SET record_id = ?, base = ?, last_at = ?, last_inquiry = ?, total = total + ? WHERE player = ?", recordId, person.base, person.last_at, person.last_inquiry, first ? sumOf(values.c) : 0, person.player);
  }
  // Up to 100 new rows in one call. A group without a clear answer goes first the next time, the same players with the same
  // token: Lark then never makes a second row. (When the call did arrive, all its rows were found a moment ago.) A group that is
  // refused is tried by halves, so one row Lark does not take cannot hold back the others; that one goes last from then on.
  async addRows(people, calls) {
    let open = await this.storage.get("newrows"), left = [...people].sort((a, b) => this.refusedRows.has(a.player) - this.refusedRows.has(b.player)), problem = null;
    for (let i = 0; i < NEW_CALLS && left.length && calls.left > 0; i++) {
      const again = open && left.filter((person) => open.players.includes(person.player));
      const group = again && again.length === open.players.length ? again : left.slice(0, this.newRows);
      const token = group === again ? open.token : `${group[0].player}|${group.length}|${this.now()}`;
      open = null;
      // Written down first that there was no row, or a row whose answer was lost would be taken for an old one the next time.
      for (const person of group) {
        if (person.base === "" && !this.done) this.sql.exec("UPDATE people SET base = '{}' WHERE player = ?", person.player);
        person.base ||= "{}";
      }
      await this.storage.put("newrows", { token, players: group.map((person) => person.player) });
      const counts = this.countsOf(group.map((person) => person.player));
      calls.left -= 1;
      let made;
      try { made = await this.table.createMany(group.map((person) => ({ username: this.spelled({ key: person.player, username: person.username }), brand: person.brand, fields: this.fieldsOf(person, counts.get(person.player)) })), token); }
      catch (error) {
        if (!(Number(error?.code) > 0) || error.retryable) throw error;
        // Refused, so nothing was made: the next try is a new one.
        await this.storage.delete("newrows");
        problem = error;
        if (group.length > 1) this.newRows = Math.ceil(group.length / 2);
        else { this.refusedRows.add(group[0].player); left = left.filter((person) => person !== group[0]); }
        continue;
      }
      this.newRows = Math.min(NEW_ROWS, this.newRows * 2);
      const rows = new Map(made.map((row) => [playerOf(cell(toDisplay(row.fields[IF.username])), cell(toDisplay(row.fields[IF.brand])))?.key, row.recordId]));
      for (const person of group) if (rows.has(person.player)) { person.record_id = rows.get(person.player); this.sql.exec("UPDATE people SET record_id = ? WHERE player = ?", person.record_id, person.player); }
      await this.storage.delete("newrows");
      left = left.filter((person) => !group.includes(person));
    }
    if (problem) throw problem;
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
  // The line that was given to this inquiry has its Case ID, but another text: the app wrote it, the answer was lost, and the
  // case was changed since. Not when it is the line of the case's other inquiry.
  isOurs(row, line) {
    return cell(line[6]) === row.case_id && row.case_id !== "" && !this.all("SELECT * FROM inquiries WHERE case_id = ? AND case_id <> '' AND id <> ?", row.case_id, row.id).some((other) => (other.shown ? this.isLine(other, line) : this.isWritten(other, line)));
  }
  // Is there room for so many more calls in this batch?
  room(more) { return this.sheet.calls() - this.sheetFrom + more <= SHEET_CALLS; }
  async sendSheet() {
    this.sheetFrom = this.sheet.calls();
    // A search through the whole tab takes most of a batch, so never in two batches one after the other: new lines have to go too.
    this.mayRead = !this.readWhole; this.readWhole = false; this.whole = new Map();
    const fixes = this.all("SELECT * FROM inquiries WHERE todo = 1 AND line > 0 AND shown <> '' ORDER BY id LIMIT 500");
    for (const tab of new Set(fixes.map((row) => row.tab))) for (const some of parts(fixes.filter((row) => row.tab === tab), FIX_BATCH)) if (this.room(3)) await this.correct(tab, some);
    // Never written: a row that counted 0 before its turn came is not added at all.
    this.sql.exec("UPDATE inquiries SET todo = 0 WHERE todo = 1 AND line = 0 AND count = 0");
    while (this.room(12)) {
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
    // The app writes in tabs with this name only, whatever the setting says: the file has other lists too.
    if (!/^Inquiry Log\b/i.test(now.title)) throw new Error("The tab in LARK_SHEET_INQUIRY_TAB is not an \"Inquiry Log\" tab. Nothing was written.");
    const at = await this.storage.get("sheetLast"), last = Math.max(1, at?.tab === now.id ? at.line : await this.lastLine(now));
    const rows = last + needed;
    if (rows <= this.tabRows && (rows <= now.rows || rows * now.columns <= TAB_CELLS)) return { ...now, last };
    return this.nextTab(now, tabs);
  }
  // The last line of a tab that has something on it, looked for from the end.
  async lastLine({ id, rows }) {
    for (let to = rows; to >= 1; to -= READ_ROWS) {
      const from = Math.max(1, to - READ_ROWS + 1), at = (await this.sheet.read(id, from, to)).findLastIndex((line) => !isEmpty(line));
      if (at >= 0) return from + at;
    }
    return 0;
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
    await this.storage.put({ sheetTab: next.id, sheetLast: { tab: next.id, line: 1 } });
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
    // In this order: a line that was given out is never given out again.
    await this.storage.put("sheetLast", { tab: tab.id, line: from + rows.length - 1 });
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
    for (const row of open) if (!isEmpty(lines[row.line - from]) && !this.isOurs(row, lines[row.line - from])) { this.sql.exec("UPDATE inquiries SET tab = '', line = 0 WHERE id = ?", row.id); row.line = 0; }
    const left = open.filter((row) => row.line);
    // Runs of lines that follow each other: one write for each.
    const runs = [];
    for (const row of left) { const run = runs.at(-1); if (run && run.at(-1).line === row.line - 1) run.push(row); else runs.push([row]); }
    for (const row of rows) if (row.line && !left.includes(row)) this.shown(row);
    for (const run of runs) {
      if (!this.room(2)) return; // they keep their lines, and go with the next batch
      await this.sheet.format(tab, run[0].line, run.at(-1).line); await this.sheet.write(tab, run[0].line, run.map((row) => this.sheetRow(row)));
      for (const row of run) this.shown(row);
    }
  }
  shown(row) { this.sql.exec("UPDATE inquiries SET todo = 0, shown = ? WHERE id = ?", caseText(this.cells(row)), row.id); }
  async correct(tab, rows) {
    const known = rows.filter((row) => row.line > 0).map((row) => row.line);
    const found = known.length ? await this.sheet.readLines(tab, known) : new Map(), nothing = Array(7).fill(null);
    const changes = [], done = [];
    for (const row of rows) {
      if (this.isWritten(row, found.get(row.line) || nothing)) { done.push(row); continue; } // written before, without a clear answer
      let { line } = row;
      const ours = !this.isLine(row, found.get(line) || nothing) && this.isOurs(row, found.get(line) || nothing);
      if (!ours && !this.isLine(row, found.get(line) || nothing)) {
        const whole = await this.readAll(tab);
        if (whole === "later") continue;
        const fits = [...whole].filter(([, values]) => this.isLine(row, values)).map(([number]) => number);
        if (fits.length !== 1) {
          this.sql.exec("UPDATE inquiries SET todo = 2 WHERE id = ?", row.id);
          await this.notice(`inq:sheet:${row.id}`, `The row of this case was not found exactly once in the sheet (${fits.length} fit), so the sheet was not changed. It should now say "${row.inquiry}", Count ${row.count}. The table and the report are correct.`, { brand: row.brand, caseId: row.case_id, code: "sheet" });
          continue;
        }
        [line] = fits;
        this.sql.exec("UPDATE inquiries SET line = ? WHERE id = ?", line, row.id);
      }
      const old = JSON.parse(row.shown), now = this.cells(row);
      changes.push({ line, cells: Object.fromEntries(["C", "D", "E", "F"].map((column, i) => [column, now[i]]).filter((_, i) => ours || now[i] !== old[i])) });
      done.push(row);
    }
    if (changes.length) await this.sheet.correct(tab, changes);
    for (const row of done) this.shown(row);
  }
  // Every line of a tab, read once in a batch. "later": not in this batch. A tab that is too long for one batch (about 130,000
  // lines) is not searched: the admin's list has the row.
  async readAll(tab) {
    if (this.whole.has(tab)) return this.whole.get(tab);
    if (!this.mayRead || !this.room(3)) return "later";
    const { rows = 0 } = (await this.sheet.tabs()).find((one) => one.id === tab) || {}, lines = new Map(), calls = Math.ceil(rows / READ_ROWS);
    if (calls + 4 > SHEET_CALLS) return lines;
    if (!this.room(calls + 1)) return "later";
    this.readWhole = true;
    this.whole.set(tab, lines);
    for (let from = 2; from <= rows; from += READ_ROWS) (await this.sheet.read(tab, from, Math.min(rows, from + READ_ROWS - 1))).forEach((line, i) => { if (!isEmpty(line)) lines.set(from + i, line); });
    return lines;
  }

  // ---- for the script (scripts/inquiry-import.mjs) ----
  // The tabs of this log in the file. Nothing else in the file is ever read or written.
  async tabs() {
    const tabs = await this.sheet.tabs(), first = tabs.find((tab) => [tab.id, tab.title].includes(this.sheet.firstTab()));
    if (!first) throw refused("The tab was not found in the sheet (LARK_SHEET_INQUIRY_TAB in wrangler.jsonc).");
    if (!/^Inquiry Log\b/i.test(first.title)) throw refused(`The tab is called "${first.title}", not "Inquiry Log 1". Nothing is written there.`);
    const name = first.title.replace(/\s*\d+\s*$/, "");
    return tabs.filter((tab) => tab.id === first.id || (tab.title.startsWith(name) && /^\s*\d+\s*$/.test(tab.title.slice(name.length)))).sort((a, b) => a.index - b.index).map(({ id, title, rows, columns }) => ({ id, title, rows, columns }));
  }
  // Only looks: is everything there for the go-live?
  async setup() {
    const [tab] = await this.tabs(), [header] = await this.sheet.read(tab.id, 1, 1), counts = (await this.storage.get("counts")) || {};
    if (HEADER.some((name, i) => !same(cell(header[i]), name))) throw refused(`The first row of the tab must be: ${HEADER.join(", ")}`);
    await this.table.page("");
    return { tab, copy: !!(counts.TC?.at && counts.ZYRA?.at), profiles: (counts.TC?.rows || 0) + (counts.ZYRA?.rows || 0), end: (await this.load()).end || (await this.lastLine(tab)) };
  }
  // The last step before the counting goes ON: which lines of the sheet are the old ones. The app only writes below them.
  prepare() {
    return this.inLine(async () => {
      if (this.kept.end) return {};
      const { tab, copy, end } = await this.setup();
      if (!copy) throw refused(NO_COPY);
      this.kept = { done: false, tab: tab.id, title: tab.title, end, next: 2, phase: "rows", at: 0, rows: 0, count: 0 };
      await this.storage.put({ old: this.kept, sheetTab: tab.id, sheetLast: { tab: tab.id, line: end } });
      return {};
    });
  }
  // One part of a tab, for the script's comparison: [line, date is there, brand, username, inquiry, count, case ID].
  async lines({ tab, from, to }) {
    if (!(await this.tabs()).some((one) => one.id === tab)) throw refused("Unknown tab.");
    return { lines: (await this.sheet.read(tab, from, to)).flatMap((line, i) => (isEmpty(line) ? [] : [[from + i, !!dayIn(line[0]), ...line.slice(2, 7).map(cell)]])) };
  }
  // One page of the Lark table, compared with what the app would write there. With the last page: everybody who has a new
  // inquiry, so a row that is not in the table is noticed too.
  comparePage({ pageToken = "" }) {
    return this.inLine(async () => {
      const { rows, next } = await this.table.page(pageToken), differs = [];
      const known = new Map(parts(rows, 90).flatMap((some) => {
        const keys = some.map(({ fields }) => playerOf(cell(toDisplay(fields[IF.username])), cell(toDisplay(fields[IF.brand])))?.key || "");
        return this.all(`SELECT * FROM people WHERE player IN (${marks(keys)}) AND record_id <> ''`, ...keys);
      }).map((person) => [person.record_id, person]));
      const counts = this.countsOf([...known.values()].map((person) => person.player));
      for (const { recordId, fields } of rows) {
        const person = known.get(recordId);
        if (!person) continue;
        const wanted = this.fieldsOf(person, counts.get(person.player)), { c } = valuesOf(fields);
        if (INQUIRY_COLUMNS.some((column) => (c[column] || 0) !== wanted[column]) || Number(cell(toDisplay(fields[IF.total])) || 0) !== wanted[IF.total]) differs.push({ brand: person.brand, recordId, waits: person.todo === 1 });
      }
      const people = next ? [] : this.all(`SELECT p.brand, p.record_id, p.todo FROM (SELECT DISTINCT player FROM inquiries WHERE id >= ${FIRST_NEW} AND count > 0) i JOIN people p ON p.player = i.player`).map((person) => ({ brand: person.brand, recordId: person.record_id, waits: person.todo === 1, twice: person.todo === 2 }));
      return { checked: known.size, seen: [...known.keys()], people, differs, next };
    });
  }
  // Cases from before the go-live of players who are not in the old rows (scripts/inquiry-left-out.mjs), one player at a time.
  // month: "2026-09" = only the month is known, as in the old "month only" lines. It never touches a case that is known or
  // waits, nor a player with an old row, so the same request twice adds nothing.
  async leftOut({ players, mode }) {
    const counts = (await this.storage.get("counts")) || {};
    if (!counts.TC?.at || !counts.ZYRA?.at) throw refused(NO_COPY);
    if (!(await this.on())) throw refused("The counting of inquiries is not ON.");
    return this.inLine(async () => {
      if (!this.done) throw refused("The old lines are not all in the database yet.");
      const answers = [];
      for (const { player: { username, brand }, cases } of players) {
        const player = playerOf(username, brand), list = [];
        const all = !player || !(await this.hub.find(player)) ? "skip" : this.all(`SELECT 1 AS yes FROM inquiries INDEXED BY inquiries_player WHERE player = ? AND id < ${FIRST_NEW} LIMIT 1`, player.key).length ? "old" : "";
        for (const item of cases) {
          const at = item.month ? Date.parse(`${item.month}-01T00:00:00+08:00`) : Number(item.createdAt) || 0;
          let verdict = this.all("SELECT 1 AS yes FROM cases WHERE case_id = ?", item.caseId).length ? "known" : all;
          if (!verdict && ["waiting", "held"].some((name) => this.all(`SELECT 1 AS yes FROM ${name} WHERE case_id = ?`, item.caseId).length)) verdict = "waits";
          if (!verdict && !inquiriesOf(item.inquiry).length) verdict = "none";
          if (!verdict && !(at > 0 && at < COUNTED_UNTIL)) verdict = "late";
          const report = { caseId: item.caseId, createdAt: at, table: item.table, player, before: item.inquiry, after: item.inquiry, at: item.modifiedAt || at, monthOnly: !!item.month };
          if (!verdict) verdict = item.month ? "missing" : this.compare(player, [{ ...report, inquiry: item.inquiry }])[0].verdict;
          if (verdict === "missing" && mode === "add") { this.link(report, []); this.follow(report); await this.newNames(report); verdict = "added"; }
          list.push(verdict);
        }
        answers.push(list);
      }
      if (mode === "add") await this.later();
      return { answers };
    });
  }
  // The cases of the Customer Approaching table, a few players at a time. mode "check" writes nothing; "add" counts what is not
  // counted yet, and catches up changes. onlyMissing (the daily check): a case that was counted, waits, or is from before
  // COUNTED_UNTIL is left alone, so nothing that is there already is ever changed.
  async cases({ players, mode, onlyMissing = false }) {
    const counts = (await this.storage.get("counts")) || {};
    if (!counts.TC?.at || !counts.ZYRA?.at) throw refused(NO_COPY);
    if (mode === "add" && !(await this.on())) return { off: true };
    return this.inLine(async () => {
      const answers = [];
      for (const { player: { username, brand }, cases } of players) {
        const player = playerOf(username, brand);
        if (!player || !(await this.hub.find(player))) { answers.push(cases.map(() => ({ verdict: "skip" }))); continue; }
        const known = new Map(parts(cases, 90).flatMap((some) => this.all(`SELECT * FROM cases WHERE case_id IN (${marks(some)})`, ...some.map((item) => item.caseId))).map((row) => [row.case_id, row]));
        const later = (item) => item.createdAt < COUNTED_UNTIL && !this.done;
        const compared = new Map(this.compare(player, cases.filter((item) => !known.has(item.caseId) && !later(item))).map((answer) => [answer.item.caseId, answer]));
        const list = [];
        for (const item of cases) {
          const report = { caseId: item.caseId, createdAt: item.createdAt, table: item.table, player, before: item.inquiry, after: item.inquiry, at: item.modifiedAt || item.createdAt }, old = known.get(item.caseId);
          let verdict, added = 0;
          if (onlyMissing && (old || later(item) || ["waiting", "held"].some((name) => this.all(`SELECT 1 AS yes FROM ${name} WHERE case_id = ?`, item.caseId).length))) verdict = old ? "known" : "waits";
          else if (old) {
            const has = this.all("SELECT inquiry FROM inquiries WHERE case_id = ? AND case_id <> '' AND count > 0", item.caseId).map((row) => row.inquiry), want = inquiriesOf(item.inquiry);
            const equal = nothingChosen(item.inquiry) || report.at < old.seen || (old.player === player.key && has.length === want.length && want.every(({ name }) => has.some((one) => same(one, name))));
            verdict = equal ? "known" : "edited";
            if (!equal && mode === "add") { this.follow(report, old); await this.newNames(report); }
          } else if (nothingChosen(item.inquiry)) verdict = "none";
          else if (later(item)) {
            verdict = "later";
            if (mode === "add") this.sql.exec("INSERT OR IGNORE INTO held (case_id, report) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM waiting WHERE case_id = ?)", item.caseId, JSON.stringify({ ...report, was: player }), item.caseId); // saved a moment ago: the next batch holds it
          } else {
            const answer = compared.get(item.caseId);
            verdict = answer.verdict; added = answer.verdict === "changed" ? 0 : answer.missing.length;
            if (mode === "add") await this.settle(report, answer);
          }
          list.push({ verdict, added, names: inquiriesOf(item.inquiry).filter((one) => !one.known).map((one) => one.name) });
        }
        answers.push(list);
      }
      if (mode === "add") await this.later();
      return { answers };
    });
  }
  async status() {
    const old = await this.load(), [{ n: last }] = this.all("SELECT MAX(id) AS n FROM inquiries"), count = (where) => this.all(`SELECT COUNT(*) AS n FROM ${where}`)[0].n;
    return {
      ready: !!(await this.storage.get("inquiriesReady")), rows: last >= FIRST_NEW ? last - FIRST_NEW + 1 : 0,
      waiting: count("waiting") + count("inquiries WHERE todo = 1") + count("people WHERE todo = 1"), held: count("held"),
      batch: this.last || null, failed: Math.max((await this.storage.get("failed:table")) || 0, (await this.storage.get("failed:sheetdown")) || 0),
      old: old.end ? { done: old.done, phase: old.phase, have: old.done ? old.rows : Math.max(0, Math.min(old.next - 2, old.end - 1)), all: old.end - 1, at: old.doneAt || 0, next: old.at || 0, night: old.night || 0, stopped: old.stopped || "" } : null,
    };
  }
}
const NO_COPY = "The copy of the two Player Profile tables is not complete yet. Player Profile (Part 1) must be live for 10 minutes. Try again later.";
Object.assign(InquiryBook.prototype, oldRows);
