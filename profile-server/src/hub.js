// What all players share: the switches, the admin's problem list, the newest links and the backup copy of the two tables.
//
// Storage:
//   switches              -> { read, write, inquiries: { on, by, at }, epoch, inquiryEpoch }; an epoch goes up each time the write
//                            switch, or the inquiry switch, is turned ON
//   log:<time>:<n>        -> one switch change
//   problem:<id>          -> what the admin page lists: a claim that could not be written, or two rows for one player
//   pass, page:<group>:<n> -> the reading of both tables that is going on; the rows of each page and a fingerprint of it
//   used                  -> { day, read, written }: what this object used of the free plan's database limits today (UTC day)
//   copying, copiedAt     -> when its next step is due; when the last complete one began
//   counts                -> how many rows each table had, and when
//   catchUp               -> { from, to }: the write switch was OFF in this time, and no top-up was run since
//   inquiryCatchUp        -> the same for the switch "Save inquiries"; inquiriesReady -> the lines of the old rows are known
//   checkAt, checkAsk, checkTries, checkLast, checkResult, seen:low:<record id>, seen:lost -> the daily check (daily-check.js)
//   datesFilled, seen:dates:<record id> -> the dates of the bonuses (date-check.js): the script's --save ran to its end
//   old                   -> the old rows of the inquiry sheet and how far they are (old-inquiries.js)
// SQL table rows: the backup copy of the two Lark tables, also what the admin page's player table shows. Lark is the main copy.
//   link:<BRAND|username> -> { tg, lc: { url, at, saved } }; linkq:<...> -> a link that waits for the next batch
import { centsIn, COUNTERS, FILLED_AT, PF, pickRow, playerOf, toRm } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { linkUrl, parseChatLink } from "../../functions/_lib/ca-row.js";
import { COUNTED_UNTIL, FIRST_NEW, InquiryBook } from "./inquiries.js";
import { inquiryDetail, inquiryOptions, inquiryReport } from "./inquiry-report.js";
import { DailyCheck } from "./daily-check.js";
import { cleanupFacts } from "./cleanup-facts.js";

export const LINKS_EVERY_MS = 5 * 60_000;
export const ROWS_WARNING = 18_000;
const PENDING_LISTED_MS = 10 * 60_000;
const LOG_KEEP = 200;
const DAY_MS = 86_400_000;
const COPY_AT_MS = 20.5 * 3_600_000; // 04:30 Malaysia time, in UTC
// Read switch ON: both tables are read again within the hour (the reading itself takes a few minutes). Only the write
// switch ON: once a night.
export const COPY_EVERY_MS = 50 * 60_000;
const COPY_STEP_MS = 5_000;
const COPY_RETRY_MS = 10 * 60_000;
const REFRESH_MS = 5 * 60_000; // the admin page's Refresh button starts a new reading at most this often
const COPY_KEEP_MS = 120 * DAY_MS; // a row that is gone from Lark stays in the copy this long
const LOOKUP_WAITS_MS = 60_000;
const COPY_WHOLE_MS = 20 * 3_600_000; // once a day every row is compared, not only the pages that changed
// The admin page's lists and reports read a lot. When this object read so many rows today they wait until 08:00, so the
// free daily limit of 5 million (for all servers together) is left for the agents.
export const ADMIN_READS = 3_500_000;
const TOO_MUCH = "The free daily limit of the database is nearly used up, so this list waits until 08:00. The agents' player search goes on as normal.";
export const PAGE_ROWS = 50;
const GROUPS = ["TC", "ZYRA"];
const OFF = { on: false, by: "", at: 0 };

const COLUMNS = ["record_id", "player", "grp", "brand", "username", "name", "words", "tier", "vip", "former", "current", "total", "balance", "claims", "created_at", "gone_at", "fields"];
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rows (record_id TEXT PRIMARY KEY, player TEXT NOT NULL, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL,
    words TEXT NOT NULL, tier TEXT NOT NULL, vip TEXT NOT NULL, former TEXT NOT NULL, current INTEGER, total INTEGER, balance INTEGER, claims INTEGER,
    created_at INTEGER NOT NULL, gone_at INTEGER NOT NULL, fields TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS rows_player ON rows (player)",
  // Chat ID -> row, from the two links in the profile: whose chat is this? (lastUser)
  "CREATE TABLE IF NOT EXISTS chats (chat TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (chat, record_id)) WITHOUT ROWID",
  // Whose case a claim was made on, kept for good: the rows of Customer Approaching may be deleted one day (bonus-dates.js).
  "CREATE TABLE IF NOT EXISTS case_players (case_id TEXT PRIMARY KEY, player TEXT NOT NULL) WITHOUT ROWID",
];
const text = (value) => toDisplay(value).trim();
const chatsOf = (fields) => [...new Set([PF.lcLink, PF.tgLink].map((name) => parseChatLink(linkUrl(fields[name])).chatId).filter(Boolean))];
const amount = (value) => { try { return centsIn(value); } catch (_) { return null; } };
// The same content is always the same text, so an unchanged row is not written again.
const inOrder = (value) => (Array.isArray(value) ? value.map(inOrder) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, inOrder(value[key])])) : value);
const rm = (cents) => (cents === null ? null : toRm(cents));
const SORTS = { username: "r.username COLLATE NOCASE", balance: "r.balance", claims: "r.claims", inquiries: "COALESCE(p.total, 0)", lastInquiry: "p.last_inquiry", lastInquiryAt: "NULLIF(p.last_at, 0)" };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fingerprint = async (value) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))))].slice(0, 16).map((byte) => byte.toString(16).padStart(2, "0")).join("");

// Counts the rows that are read and written, the way Cloudflare does: a stored value and an alarm are a row each.
function metered(storage, sql, meter) {
  const rows = (keys) => (Array.isArray(keys) ? keys.length : keys && typeof keys === "object" ? Object.keys(keys).length : 1);
  return {
    sql: { exec(query, ...values) {
      const cursor = sql.exec(query, ...values), all = cursor.toArray();
      meter.read += cursor.rowsRead || 0; meter.written += cursor.rowsWritten || 0;
      return { toArray: () => all };
    } },
    storage: {
      get(key) { meter.read += rows(key); return storage.get(key); },
      put(key, value) { meter.written += rows(key); return typeof key === "string" ? storage.put(key, value) : storage.put(key); },
      delete(key) { meter.written += rows(key); return storage.delete(key); },
      async list(options) { const found = await storage.list(options); meter.read += found.size; return found; },
      getAlarm: () => storage.getAlarm(), setAlarm(at) { meter.written += 1; return storage.setAlarm(at); }, deleteAlarm: () => storage.deleteAlarm(),
    },
  };
}

export class ProfileHub {
  constructor({ storage, sql = storage.sql, lark, inquiries = {}, daily = {}, wake = async () => {}, datesOf = async () => ({ off: true }), now = () => Date.now(), background }) {
    this.meter = { read: 0, written: 0 }; this.metered = { read: 0, written: 0 };
    Object.assign(this, metered(storage, sql, this.meter), { lark, wake, datesOf, now });
    this.line = Promise.resolve();
    this.savedByApp = new Map(); // record id -> when the app itself last changed the row
    for (const statement of SCHEMA) this.sql.exec(statement);
    this.book = new InquiryBook({ ...inquiries, hub: this, background });
    this.daily = new DailyCheck({ ...daily, hub: this });
    background?.(this.book.oldWake());
  }
  all(query, ...values) { return this.sql.exec(query, ...values).toArray(); }
  inLine(job) { const turn = this.line.then(job); this.line = turn.catch(() => {}); return turn; }

  // ---- how much of the free plan was used today ----
  written() { return this.meter.written; }
  async used({ save = false } = {}) {
    const day = new Date(this.now()).toISOString().slice(0, 10), kept = await this.storage.get("used");
    const now = kept?.day === day ? { ...kept } : { day, read: 0, written: 0 };
    now.read += this.meter.read - this.metered.read; now.written += this.meter.written - this.metered.written;
    if (save) { this.metered = { ...this.meter }; await this.storage.put("used", now); }
    return now;
  }
  // Not at every step: writing it down is a row too.
  async saveUsed() { if (this.meter.read - this.metered.read > 20_000 || this.meter.written - this.metered.written > 300) await this.used({ save: true }); }
  async tooMuch() { return (await this.used()).read > ADMIN_READS; }

  // ---- switches ----
  async state() { return { read: OFF, write: OFF, inquiries: OFF, epoch: 0, inquiryEpoch: 0, ...(await this.storage.get("switches")) }; }
  async switches() { const s = await this.state(); return { read: s.read.on === true, write: s.write.on === true, writeAt: s.write.at, epoch: s.epoch, inquiries: s.inquiries.on === true, inquiryEpoch: s.inquiryEpoch }; }
  // What people did on the admin page: a switch changed, or a claim marked "fixed by hand".
  async note(line) {
    const at = this.now();
    await this.storage.put(`log:${at}:${crypto.randomUUID().slice(0, 8)}`, { ...line, at });
    const old = [...(await this.storage.list({ prefix: "log:" })).keys()].slice(0, -LOG_KEEP);
    if (old.length) await this.storage.delete(old.slice(0, 100));
  }
  async setSwitch({ name, on, by, via = "" }) {
    if (!["read", "write", "inquiries"].includes(name) || typeof on !== "boolean") throw new Error("Unknown switch.");
    return this.turn([name], on, { by, via });
  }
  // The end of the script's --save-old: every old claim is saved as "already applied". Writing and reading go ON together, with
  // that fact, in one single write: all of it or nothing.
  goLive({ claims, by, via = "" }) { return this.turn(["write", "read"], true, { by, via, facts: { seeded: { at: this.now(), claims } } }); }
  // The first request of the inquiry script's --add. The lines of the old rows are written down before anything is counted.
  async inquiriesGoLive({ by, via = "" }) { await this.book.prepare(); return this.turn(["inquiries"], true, { by, via, facts: { inquiriesReady: { at: this.now() } } }); }
  async turn(names, on, { by, via, facts = {} }) {
    const state = await this.state(), at = this.now(), changed = names.filter((name) => state[name].on !== on), put = { ...facts };
    const writeOn = on && changed.includes("write"), inquiriesOn = on && changed.includes("inquiries");
    if (writeOn && !facts.seeded && !(await this.storage.get("seeded"))) throw Object.assign(new Error("The old claims are not saved yet. Run the script with --save-old first."), { status: 400 });
    if (inquiriesOn && !facts.inquiriesReady && !(await this.storage.get("inquiriesReady"))) throw Object.assign(new Error("The inquiry sheet was not looked at yet. Run the inquiry script with --add."), { status: 400 });
    if (changed.length) {
      // The first time a switch goes ON, the copy of both tables is made right away.
      if (on && !(await this.storage.get("counts"))) put.copying = at;
      put.switches = { ...state, ...Object.fromEntries(changed.map((name) => [name, { on, by, at }])), epoch: state.epoch + (writeOn ? 1 : 0), inquiryEpoch: state.inquiryEpoch + (inquiriesOn ? 1 : 0) };
      // Claims saved while it was OFF are not in the profile yet. The first time: every claim since the totals were filled.
      if (writeOn) put.catchUp = { from: (await this.storage.get("catchUp"))?.from ?? (state.write.at || FILLED_AT), to: at };
      if (inquiriesOn) put.inquiryCatchUp = { from: (await this.storage.get("inquiryCatchUp"))?.from ?? (state.inquiries.at || COUNTED_UNTIL), to: at };
    }
    if (Object.keys(put).length) await this.storage.put(put);
    for (const name of changed) await this.note({ what: "switch", name, on, by, via });
    if (writeOn) {
      const players = new Map([...(await this.storage.list({ prefix: "problem:" })).values()].filter((item) => !item.kind).map((item) => [item.player.key, item.player]));
      for (const player of players.values()) await this.wake(player).catch(() => {});
    }
    if (inquiriesOn) await this.book.later();
    await this.plan();
    return this.overview();
  }

  // ---- problems ----
  async report(item) { await this.storage.put(`problem:${item.id}`, item); return true; }
  async clear(id) { await this.storage.delete(`problem:${id}`); }
  async problem(id) { return (await this.storage.get(`problem:${id}`)) || null; }
  // A top-up ran to its end. `epoch`: the write switch was not turned OFF and ON again since it began.
  async toppedUp({ epoch }) { const state = await this.state(); if (state.write.on && state.epoch === epoch) await this.storage.delete("catchUp"); return {}; }
  async inquiriesAdded({ epoch }) { const state = await this.state(); if (state.inquiries.on && state.inquiryEpoch === epoch) { await this.storage.delete("inquiryCatchUp"); await this.book.oldMayStart(); await this.plan(); } return {}; }
  async overview() {
    const inquiryCatchUp = await this.storage.get("inquiryCatchUp"), inquiries = await this.book.status();
    const [catchUp, seeded, state, problems, log, counts] = await Promise.all([this.storage.get("catchUp"), this.storage.get("seeded"), this.state(), this.storage.list({ prefix: "problem:" }), this.storage.list({ prefix: "log:" }), this.storage.get("counts")]);
    const now = this.now();
    return {
      switches: { read: state.read, write: state.write, inquiries: state.inquiries },
      inquiries: { ...inquiries, catchUp: state.inquiries.on ? inquiryCatchUp || null : null },
      seeded: seeded || null,
      catchUp: state.write.on ? catchUp || null : null,
      // Claims that are not in the profile yet, also the ones that only wait for the next try.
      unwritten: [...problems.values()].filter((item) => item.caseId && !item.kind).length,
      daily: await this.daily.status(),
      problems: [...problems.values()].filter((item) => item.code !== "pending" || now - item.since > PENDING_LISTED_MS)
        .sort((a, b) => a.since - b.since).map(({ id, kind, caseId, player, code, message, since }) => ({ id, ...(kind ? { kind } : {}), claimId: caseId, brand: player.brand, code, reason: message, since })),
      log: [...log.values()].reverse().slice(0, 20),
      tables: GROUPS.map((group) => ({ group, rows: counts?.[group]?.rows ?? null, at: counts?.[group]?.at || 0, warning: (counts?.[group]?.rows || 0) > ROWS_WARNING })),
    };
  }

  // ---- the copy of the two tables ----
  entry(player, { recordId, createdAt, fields }) {
    const current = amount(fields[PF.current]), total = amount(fields[PF.total]) ?? 0, saved = amount(fields[PF.balance]);
    const username = text(fields[PF.username]) || player.username, name = text(fields[PF.name]);
    return {
      record_id: recordId, player: player.key, grp: player.group, brand: player.brand, username, name, words: `${username}\n${name}`.toLowerCase(),
      tier: text(fields[PF.tier]), vip: text(fields[PF.vip]), former: text(fields[PF.former]),
      current, total, balance: current === null ? saved : current + total, claims: amount(fields[PF.count]) === null ? 0 : amount(fields[PF.count]) / 100,
      created_at: createdAt || 0, gone_at: 0, fields: JSON.stringify(inOrder(fields)),
    };
  }
  saveEntry(entry, known) {
    if (known && known.fields === entry.fields && known.gone_at === 0 && known.player === entry.player && known.created_at === entry.created_at) return;
    this.sql.exec(`INSERT OR REPLACE INTO rows (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`, ...COLUMNS.map((column) => entry[column]));
    const before = known ? chatsOf(JSON.parse(known.fields)) : [], chats = chatsOf(JSON.parse(entry.fields));
    for (const chat of before) if (!chats.includes(chat)) this.sql.exec("DELETE FROM chats WHERE chat = ? AND record_id = ?", chat, entry.record_id);
    // A row that was gone may have been left out when the table was filled.
    for (const chat of chats) if (known?.gone_at || !before.includes(chat)) this.sql.exec("INSERT OR IGNORE INTO chats (chat, record_id) VALUES (?, ?)", chat, entry.record_id);
  }
  // What the app wrote or read: `fields` may be a part of the row. A lookup's reading never goes over what the app just wrote.
  keepRow(player, row, { lookup = false } = {}) {
    if (lookup && this.now() - (this.savedByApp.get(row.recordId) || 0) < LOOKUP_WAITS_MS) return;
    if (!lookup) { if (this.savedByApp.size > 5_000) this.savedByApp.clear(); this.savedByApp.set(row.recordId, this.now()); }
    const [known] = this.all("SELECT player, created_at, gone_at, fields FROM rows WHERE record_id = ?", row.recordId);
    this.saveEntry(this.entry(player, { recordId: row.recordId, createdAt: row.createdAt || known?.created_at || 0, fields: { ...(known ? JSON.parse(known.fields) : {}), ...row.fields } }), known);
  }
  // Lark has one row again: the others are marked as gone.
  async only(player, recordId) {
    this.sql.exec("UPDATE rows SET gone_at = ? WHERE player = ? AND record_id <> ? AND gone_at = 0", this.now(), player.key, recordId);
    await this.clear(`two:${player.key}`);
  }
  knowCases(player, ids) { for (const id of ids) this.sql.exec("INSERT INTO case_players (case_id, player) VALUES (?, ?) ON CONFLICT (case_id) DO UPDATE SET player = excluded.player WHERE player <> excluded.player", id, player.key); }
  // Whose chat is this? From the links the app keeps in the profile (functions/lark-last-username.js).
  async lastUser({ chatId, brand }) {
    // Once: the rows that were kept before this table was there. Going through all rows for each chat would read millions a day.
    if (!(await this.storage.get("chatsReady"))) {
      for (const { record_id: id, fields } of this.all("SELECT record_id, fields FROM rows WHERE gone_at = 0")) for (const chat of chatsOf(JSON.parse(fields))) this.sql.exec("INSERT OR IGNORE INTO chats (chat, record_id) VALUES (?, ?)", chat, id);
      await this.storage.put("chatsReady", this.now());
    }
    const code = text(brand).toUpperCase(), found = this.all("SELECT r.brand, r.username FROM chats c JOIN rows r ON r.record_id = c.record_id WHERE c.chat = ? AND r.gone_at = 0 ORDER BY r.record_id", String(chatId || ""));
    const row = found.find((one) => !code || one.brand === code);
    return row ? { username: row.username, brand: row.brand } : {};
  }
  // ---- the clean-up of Customer Approaching (cleanup-server/) ----
  cleanupFacts(cases) { return cleanupFacts(this, cases); }
  // It says so before it deletes its first rows: the scripts that need the full table ask, and stop.
  async cleaned({ at }) { if (!(await this.storage.get("casesCleaned"))) await this.storage.put("casesCleaned", Number(at) || this.now()); return { noted: true }; }
  async casesCleaned() { return { at: (await this.storage.get("casesCleaned")) || 0 }; }
  // The end of the script's --save: from now on the daily check compares the dates.
  async datesFilled({ players }) { await this.storage.put("datesFilled", { at: this.now(), players }); return {}; }
  async find(player) {
    const rows = this.all("SELECT record_id, created_at, fields FROM rows WHERE player = ? AND gone_at = 0", player.key).map((row) => ({ ...row, fields: JSON.parse(row.fields) }));
    const { row, several } = pickRow(rows, player);
    return several ? { several: several.map((item) => item.record_id) } : row ? { recordId: row.record_id, createdAt: row.created_at, fields: row.fields } : null;
  }
  // Reads one page of the two tables into the copy; { done } after the last one. A page that is the same as the last time is
  // not compared row by row, and a table without a changed page is not gone through at the end: with 16,000 players that is
  // the difference between 3.5 million and a few hundred thousand rows a day, of the 5 million the free plan allows.
  copyStep({ restart = false } = {}) {
    return this.inLine(async () => {
      let pass = restart ? null : await this.storage.get("pass");
      // `dirty` is missing in a reading that an older version of this Worker began: from the start then.
      if (!pass || !pass.dirty) {
        const started = this.now(), whole = started - ((await this.storage.get("copiedWhole")) || 0) > COPY_WHOLE_MS;
        pass = { group: GROUPS[0], pageToken: "", rows: 0, pages: 0, whole, dirty: {}, started };
        await this.storage.put("copiedAt", started);
      }
      const asked = this.now();
      const { rows, next } = await this.lark.page(pass.group, pass.pageToken);
      const key = `page:${pass.group}:${pass.pages}`, print = await fingerprint(rows), kept = await this.storage.get(key);
      if (pass.whole || kept?.print !== print) {
        const known = new Map();
        for (let i = 0; i < rows.length; i += 90) {
          const ids = rows.slice(i, i + 90).map((row) => row.recordId);
          for (const row of this.all(`SELECT record_id, player, created_at, gone_at, fields FROM rows WHERE record_id IN (${ids.map(() => "?").join(", ")})`, ...ids)) known.set(row.record_id, row);
        }
        for (const row of rows) {
          const player = playerOf(text(row.fields[PF.username]), text(row.fields[PF.brand]));
          // Changed by the app while this page was on its way: the app's version is newer.
          if (player && (this.savedByApp.get(row.recordId) || 0) < asked) this.saveEntry(this.entry(player, row), known.get(row.recordId));
        }
        // `dirty:` stays when this reading is stopped half-way, so the next one looks for rows that are gone.
        if (kept?.print !== print) await this.storage.put({ [key]: { print, ids: rows.map((row) => row.recordId) }, [`dirty:${pass.group}`]: true });
      }
      pass = { ...pass, rows: pass.rows + rows.length, pages: pass.pages + 1, pageToken: next };
      if (!next) {
        await this.closeGroup(pass);
        const group = GROUPS[GROUPS.indexOf(pass.group) + 1];
        if (!group && pass.whole) await this.storage.put("copiedWhole", pass.started);
        pass = group ? { ...pass, group, pageToken: "", rows: 0, pages: 0 } : null;
      }
      if (pass) await this.storage.put("pass", pass); else await this.storage.delete("pass");
      return { done: !pass };
    });
  }
  // One table was read to its end: rows that were not in it are gone, and players with two rows are listed.
  async closeGroup({ group, rows, pages, whole, started }) {
    await this.storage.put("counts", { ...(await this.storage.get("counts")), [group]: { rows, at: this.now() } });
    const shorter = [...(await this.storage.list({ prefix: `page:${group}:` })).keys()].filter((key) => Number(key.split(":")[2]) >= pages);
    if (!whole && !shorter.length && !(await this.storage.get(`dirty:${group}`))) return;
    if (shorter.length) await this.storage.delete(shorter.slice(0, 100));
    const seen = new Set();
    for (let page = 0; page < pages; page++) for (const id of (await this.storage.get(`page:${group}:${page}`))?.ids || []) seen.add(id);
    const mine = this.all("SELECT record_id, player, brand, username, gone_at FROM rows WHERE grp = ?", group), live = new Map();
    for (const row of mine) {
      if (row.gone_at) { if (row.gone_at < this.now() - COPY_KEEP_MS) this.sql.exec("DELETE FROM rows WHERE record_id = ?", row.record_id); continue; }
      // An empty answer for a table that had rows is not believed.
      if (rows && !seen.has(row.record_id) && (this.savedByApp.get(row.record_id) || 0) < started) { this.sql.exec("UPDATE rows SET gone_at = ? WHERE record_id = ?", this.now(), row.record_id); continue; }
      const name = JSON.stringify([row.player, row.username]);
      live.set(name, [...(live.get(name) || []), row]);
    }
    for (const several of live.values()) {
      if (several.length < 2) continue;
      const player = playerOf(several[0].username, several[0].brand), id = `two:${player.key}`;
      if (!(await this.problem(id))) await this.report({ id, caseId: "", player, since: this.now(), code: "duplicate", message: `There are 2 or more rows for this player. Rows: ${several.map((row) => row.record_id).join(", ")}` });
    }
    for (const item of (await this.storage.list({ prefix: "problem:two:" })).values()) {
      if (item.player.group === group && this.all("SELECT COUNT(*) AS n FROM rows WHERE player = ? AND gone_at = 0", item.player.key)[0].n < 2) await this.clear(item.id);
    }
    await this.storage.delete(`dirty:${group}`);
  }

  // ---- the admin page's player table (read switch ON) ----
  async synced() {
    const counts = (await this.storage.get("counts")) || {};
    const times = GROUPS.map((group) => counts[group]?.at || 0);
    return { syncedAt: Math.min(...times), syncing: !!(await this.storage.get("copying")) };
  }
  async players({ q = "", group = "", brand = "", tier = "", vip = "", former = "", inquiry = "", lastFrom = "", lastTo = "", sort = "username", down = false, page = 1 } = {}) {
    if (!(await this.switches()).read) return { off: true };
    if (await this.tooMuch()) return { refused: TOO_MUCH };
    await this.book.load();
    const where = ["r.gone_at = 0"], values = [];
    for (const [column, wanted] of [["grp", group], ["brand", brand], ["tier", tier], ["vip", vip], ["former", former]]) {
      if (wanted) { where.push(`r.${column} = ?`); values.push(wanted === "(empty)" ? "" : String(wanted)); }
    }
    const words = String(q).trim().toLowerCase().slice(0, 100);
    if (words) { where.push("INSTR(r.words, ?) > 0"); values.push(words); }
    if (inquiry) { where.push("r.player IN (SELECT player FROM inquiries WHERE count > 0 AND (col = ? OR inquiry = ?))"); values.push(String(inquiry), String(inquiry)); }
    if (DAY.test(lastFrom)) { where.push("p.last_at >= ?"); values.push(Date.parse(`${lastFrom}T00:00:00+08:00`)); }
    if (DAY.test(lastTo)) { where.push("p.last_at > 0 AND p.last_at < ?"); values.push(Date.parse(`${lastTo}T00:00:00+08:00`) + DAY_MS); }
    const from = "FROM rows r LEFT JOIN people p ON p.player = r.player";
    const total = this.all(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(" AND ")}`, ...values)[0].n;
    const pages = Math.max(1, Math.ceil(total / PAGE_ROWS)), at = Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages);
    const by = SORTS[sort] || SORTS.username;
    const rows = this.all(`SELECT r.record_id, r.username, r.name, r.brand, r.tier, r.vip, r.former, r.current, r.total, r.balance, r.claims,
      COALESCE(p.total, 0) AS inquiries, COALESCE(p.last_inquiry, '') AS lastInquiry, COALESCE(p.last_at, 0) AS lastInquiryAt ${from} WHERE ${where.join(" AND ")}
      ORDER BY ${by} IS NULL, ${by} ${down ? "DESC" : "ASC"}, r.username COLLATE NOCASE, r.record_id LIMIT ${PAGE_ROWS} OFFSET ${(at - 1) * PAGE_ROWS}`, ...values);
    const { kinds, lists } = this.kinds();
    const each = (column) => [...new Set(kinds.map((kind) => kind[column] || "(empty)"))].sort((x, y) => x.localeCompare(y, "en", { numeric: true }));
    return {
      total, page: at, pages, ...(await this.synced()),
      hasInquiries: this.all("SELECT 1 AS yes FROM inquiries LIMIT 1").length > 0, old: await this.oldState(),
      options: { inquiry: { columns: lists.inquiry, bonus: lists.bonus }, tier: each("tier"), vip: each("vip"), former: each("former"), brand: GROUPS.flatMap((name) => [...new Set(kinds.filter((kind) => kind.grp === name).map((kind) => kind.brand))].sort().map((code) => ({ group: name, code }))) },
      rows: rows.map(({ record_id: id, current, total: claimed, balance, ...row }) => ({ id, ...row, current: rm(current), total: rm(claimed), balance: rm(balance) })),
    };
  }
  async player(id) {
    const [row] = this.all("SELECT * FROM rows WHERE record_id = ? AND gone_at = 0", String(id));
    if (!row) return null;
    const fields = JSON.parse(row.fields);
    await this.book.load();
    const [person] = this.all("SELECT * FROM people WHERE player = ?", row.player);
    const link = (value) => { const url = String(value?.link || text(value)); return /^https:\/\//.test(url) ? url : ""; };
    return {
      id: row.record_id, username: row.username, name: row.name, brand: row.brand, tier: row.tier, vip: row.vip, former: row.former, claims: row.claims,
      wallet: { current: rm(row.current), total: rm(row.total), balance: rm(row.balance) },
      counts: COUNTERS.map((name) => ({ name, count: (amount(fields[name]) || 0) / 100 })),
      inquiries: { total: person?.total || 0, last: person?.last_inquiry || "", lastAt: person?.last_at || 0,
        list: this.inquiriesOf(row.player, person) },
      lastClaim: Number(fields[PF.lastClaim]) || 0, tg: link(fields[PF.tgLink]), lc: link(fields[PF.lcLink]),
    };
  }
  // While the old rows come in: the numbers the Lark table had, and the new ones.
  inquiriesOf(player, person) {
    const found = this.all(`SELECT col, inquiry AS name, SUM(count) AS count FROM inquiries INDEXED BY inquiries_player WHERE player = ? AND count > 0 ${this.book.done ? "" : `AND id >= ${FIRST_NEW}`} GROUP BY col, inquiry`, player).map((row) => ({ ...row }));
    for (const [col, more] of Object.entries(this.book.extraOf(person))) { const one = found.find((row) => row.col === col && row.name === col); if (one) one.count += more; else if (more > 0) found.push({ col, name: col, count: more }); }
    return found.filter((row) => row.count > 0).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
  }
  // { have, all } while the old rows are not all in the database yet.
  async oldState() { const { old } = await this.book.status(); return old && !old.done ? { have: old.have, all: old.all } : null; }
  // The Refresh button: both tables are read again in the background.
  async refresh() {
    if (!(await this.switches()).read) return { off: true };
    if (!(await this.storage.get("copying")) && this.now() - ((await this.storage.get("copiedAt")) || 0) >= REFRESH_MS) { await this.storage.put("copying", this.now()); await this.plan(); }
    return this.synced();
  }

  // ---- the Inquiry report ----
  async reportOf(query) { return (await this.tooMuch()) ? { refused: TOO_MUCH } : { ...inquiryReport((...sql) => this.all(...sql), query), old: await this.oldState() }; }
  async detail(query, how) { return (await this.tooMuch()) ? { refused: TOO_MUCH } : inquiryDetail((...sql) => this.all(...sql), query, how); }
  // What there is to choose from in the filters: it reads the whole copy, so it is kept for ten minutes.
  kinds() {
    if (!this.kindsKept || this.now() - this.kindsKept.at > 10 * 60_000) {
      const kinds = this.all("SELECT grp, brand, tier, vip, former FROM rows WHERE gone_at = 0 GROUP BY grp, brand, tier, vip, former");
      this.kindsKept = { at: this.now(), kinds, lists: inquiryOptions((...sql) => this.all(...sql), kinds) };
    }
    return this.kindsKept;
  }
  options() { return this.kinds().lists; }

  // ---- links: only the newest of each kind, one batch every 5 minutes ----
  async link({ player, telegram, url, at }) {
    if (!(await this.switches()).write || !(at > 0) || !/^https:\/\/my\.livechatinc\.com\//.test(url)) return {};
    return this.inLine(async () => {
      const kind = telegram ? "tg" : "lc";
      const kept = (await this.storage.get(`link:${player.key}`)) || {};
      if (kept[kind] && (at < kept[kind].at || url === kept[kind].url)) return {};
      await this.storage.put({ [`link:${player.key}`]: { ...kept, [kind]: { url, at, saved: false } }, [`linkq:${player.key}`]: player });
      if (!(await this.storage.get("linksAt"))) await this.storage.put("linksAt", this.now() + LINKS_EVERY_MS);
      await this.plan();
      return { queued: true };
    });
  }
  flushLinks() {
    return this.inLine(async () => {
      await this.storage.delete("linksAt");
      const waiting = await this.storage.list({ prefix: "linkq:", limit: 500 });
      const batches = { TC: [], ZYRA: [] };
      for (const [key, player] of waiting) {
        const links = (await this.storage.get(`link:${player.key}`)) || {};
        const row = await this.find(player);
        // Only a player with a profile row. The others are not stored anywhere in Lark.
        if (!row?.recordId) { await this.storage.delete([key, `link:${player.key}`]); continue; }
        const fields = {};
        for (const [kind, name] of [["tg", PF.tgLink], ["lc", PF.lcLink]]) {
          if (links[kind] && !links[kind].saved && row.fields?.[name]?.link !== links[kind].url) fields[name] = { link: links[kind].url, text: links[kind].url };
        }
        const done = { key, player, links, recordId: row.recordId, fields };
        if (Object.keys(fields).length) batches[player.group].push(done); else await this.linkSaved(done);
      }
      let failed = false;
      this.linksOneByOne = 0;
      for (const group of GROUPS) {
        if (!batches[group].length) continue;
        try { await this.lark.updateMany(group, batches[group]); for (const item of batches[group]) await this.linkSaved(item); }
        catch (error) {
          // One bad row (removed in Lark, for example) must not hold back the others for ever.
          if (Number(error?.code) > 0 && !error.retryable && batches[group].length > 1) {
            for (const item of batches[group]) {
              if (this.linksOneByOne >= 40) { failed = true; break; } // the free plan's 50 calls for one alarm: the rest in 5 minutes
              this.linksOneByOne += 1;
              try { await this.lark.updateMany(group, [item]); await this.linkSaved(item); }
              catch (one) { if (Number(one?.code) > 0 && !one.retryable) await this.storage.delete(item.key); else failed = true; }
            }
          } else if (Number(error?.code) > 0 && !error.retryable) await this.storage.delete(batches[group][0].key);
          else failed = true;
          console.warn("Profile links not saved", String(error?.message || error).slice(0, 120));
        }
      }
      if (failed || waiting.size === 500) await this.storage.put("linksAt", this.now() + LINKS_EVERY_MS);
    });
  }
  async linkSaved({ key, player, links, recordId, fields }) {
    await this.storage.put(`link:${player.key}`, Object.fromEntries(Object.entries(links).map(([kind, link]) => [kind, { ...link, saved: true }])));
    await this.storage.delete(key);
    if (Object.keys(fields).length) this.keepRow(player, { recordId, fields });
  }

  // ---- the clock ----
  // When the copy has something to do: the next page of a reading that is going on, or the next reading.
  async copyDue() {
    const { read, write, inquiries } = await this.switches();
    if (!read && !write && !inquiries) return 0;
    const step = await this.storage.get("copying");
    if (step) return step;
    const last = (await this.storage.get("copiedAt")) || 0;
    if (read || inquiries) return last + COPY_EVERY_MS; // an inquiry counts only for a player with a profile row
    const night = Math.floor(last / DAY_MS) * DAY_MS + COPY_AT_MS;
    return night > last ? night : night + DAY_MS;
  }
  async plan() {
    const times = [await this.copyDue(), await this.book.due(), await this.book.oldDue(), await this.daily.due()].filter(Boolean);
    const linksAt = await this.storage.get("linksAt");
    if (linksAt && (await this.switches()).write) times.push(linksAt);
    if (times.length) await this.storage.setAlarm(Math.max(this.now() + 1_000, Math.min(...times)));
    else await this.storage.deleteAlarm();
  }
  async alarm() {
    // The daily check has an alarm of its own; what else is due comes a second later.
    const dailyAt = await this.daily.due();
    if (dailyAt && dailyAt <= this.now()) { await this.daily.run(); await this.saveUsed(); return this.plan(); }
    const linksAt = await this.storage.get("linksAt");
    if (linksAt && linksAt <= this.now() && (await this.switches()).write) await this.flushLinks();
    const inquiriesAt = await this.book.due();
    const batch = inquiriesAt && inquiriesAt <= this.now();
    // Links that went one by one used this alarm's calls: the inquiries go with the next alarm, a second later.
    if (batch && this.linksOneByOne) { this.linksOneByOne = 0; return this.plan(); }
    if (batch) await this.book.alarm();
    else {
      // The old inquiries, one small step. Never together with a batch: the calls of one alarm are limited.
      const oldAt = await this.book.oldDue();
      if (oldAt && oldAt <= this.now()) await this.book.oldStep();
    }
    const due = await this.copyDue();
    if (due && due <= this.now()) {
      try {
        // One page at a time, a few seconds apart, so agents' lookups are never held up.
        const { done } = await this.copyStep({ restart: !(await this.storage.get("copying")) });
        if (done) await this.storage.delete("copying"); else await this.storage.put("copying", this.now() + COPY_STEP_MS);
      } catch (error) {
        console.warn("Profile copy stopped", String(error?.message || error).slice(0, 120));
        // Begun again from the first page: an old page mark may not be valid any more.
        await this.storage.delete("pass");
        await this.storage.put("copying", this.now() + COPY_RETRY_MS);
      }
    }
    await this.saveUsed();
    await this.plan();
  }
}
