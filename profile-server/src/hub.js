// What all players share: the switches, the admin's problem list, the newest links and the backup copy of the two tables.
//
// Storage:
//   switches              -> { read, write, inquiries: { on, by, at }, epoch, inquiryEpoch }; an epoch goes up each time the write
//                            switch, or the inquiry switch, is turned ON
//   log:<time>:<n>        -> one switch change
//   problem:<id>          -> what the admin page lists: a claim that could not be written, or two rows for one player
//   pass, ids:<group>:<n> -> the reading of both tables that is going on, and the rows it saw
//   copying, copiedAt     -> when its next step is due; when the last complete one began
//   counts                -> how many rows each table had, and when
//   catchUp               -> { from, to }: the write switch was OFF in this time, and no top-up was run since
//   inquiryCatchUp        -> the same for the switch "Save inquiries"; inquiriesReady -> the old cases were marked as counted
// SQL table rows: the backup copy of the two Lark tables, also what the admin page's player table shows. Lark is the main copy.
//   link:<BRAND|username> -> { tg, lc: { url, at, saved } }; linkq:<...> -> a link that waits for the next batch
import { centsIn, COUNTERS, FILLED_AT, PF, pickRow, playerOf, toRm } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { COUNTED_UNTIL, InquiryBook } from "./inquiries.js";
import { inquiryDetail, inquiryOptions, inquiryReport } from "./inquiry-report.js";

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
export const PAGE_ROWS = 50;
const GROUPS = ["TC", "ZYRA"];
const OFF = { on: false, by: "", at: 0 };

const COLUMNS = ["record_id", "player", "grp", "brand", "username", "name", "words", "tier", "vip", "former", "current", "total", "balance", "claims", "created_at", "gone_at", "fields"];
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rows (record_id TEXT PRIMARY KEY, player TEXT NOT NULL, grp TEXT NOT NULL, brand TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL,
    words TEXT NOT NULL, tier TEXT NOT NULL, vip TEXT NOT NULL, former TEXT NOT NULL, current INTEGER, total INTEGER, balance INTEGER, claims INTEGER,
    created_at INTEGER NOT NULL, gone_at INTEGER NOT NULL, fields TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS rows_player ON rows (player)",
];
const text = (value) => toDisplay(value).trim();
const amount = (value) => { try { return centsIn(value); } catch (_) { return null; } };
// The same content is always the same text, so an unchanged row is not written again.
const inOrder = (value) => (Array.isArray(value) ? value.map(inOrder) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, inOrder(value[key])])) : value);
const rm = (cents) => (cents === null ? null : toRm(cents));
const SORTS = { username: "r.username COLLATE NOCASE", balance: "r.balance", claims: "r.claims", inquiries: "COALESCE(p.total, 0)", lastInquiry: "p.last_inquiry", lastInquiryAt: "NULLIF(p.last_at, 0)" };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class ProfileHub {
  constructor({ storage, sql = storage.sql, lark, inquiries = {}, wake = async () => {}, now = () => Date.now(), background }) {
    Object.assign(this, { storage, sql, lark, wake, now });
    this.line = Promise.resolve();
    this.savedByApp = new Map(); // record id -> when the app itself last changed the row
    for (const statement of SCHEMA) sql.exec(statement);
    this.book = new InquiryBook({ ...inquiries, hub: this, background });
  }
  all(query, ...values) { return this.sql.exec(query, ...values).toArray(); }
  inLine(job) { const turn = this.line.then(job); this.line = turn.catch(() => {}); return turn; }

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
  // The end of --mark-old, in the same way.
  inquiriesGoLive({ by, via = "" }) { return this.turn(["inquiries"], true, { by, via, facts: { inquiriesReady: { at: this.now() } } }); }
  async turn(names, on, { by, via, facts = {} }) {
    const state = await this.state(), at = this.now(), changed = names.filter((name) => state[name].on !== on), put = { ...facts };
    const writeOn = on && changed.includes("write"), inquiriesOn = on && changed.includes("inquiries");
    if (writeOn && !facts.seeded && !(await this.storage.get("seeded"))) throw Object.assign(new Error("The old claims are not saved yet. Run the script with --save-old first."), { status: 400 });
    if (inquiriesOn && !facts.inquiriesReady && !(await this.storage.get("inquiriesReady"))) throw Object.assign(new Error("The old cases are not marked as counted yet. Run the inquiry script with --import and --mark-old first."), { status: 400 });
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
      const players = new Map([...(await this.storage.list({ prefix: "problem:" })).values()].filter((item) => item.kind !== "inquiry").map((item) => [item.player.key, item.player]));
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
  async inquiriesAdded({ epoch }) { const state = await this.state(); if (state.inquiries.on && state.inquiryEpoch === epoch) await this.storage.delete("inquiryCatchUp"); return {}; }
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
      unwritten: [...problems.values()].filter((item) => item.caseId && item.kind !== "inquiry").length,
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
  async find(player) {
    const rows = this.all("SELECT record_id, created_at, fields FROM rows WHERE player = ? AND gone_at = 0", player.key).map((row) => ({ ...row, fields: JSON.parse(row.fields) }));
    const { row, several } = pickRow(rows, player);
    return several ? { several: several.map((item) => item.record_id) } : row ? { recordId: row.record_id, createdAt: row.created_at, fields: row.fields } : null;
  }
  // Reads one page of the two tables into the copy; { done } after the last one.
  copyStep({ restart = false } = {}) {
    return this.inLine(async () => {
      let pass = restart ? null : await this.storage.get("pass");
      if (!pass) { pass = { group: GROUPS[0], pageToken: "", rows: 0, pages: 0 }; await this.storage.put("copiedAt", this.now()); }
      const asked = this.now();
      const { rows, next } = await this.lark.page(pass.group, pass.pageToken);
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
      await this.storage.put(`ids:${pass.group}:${pass.pages}`, rows.map((row) => row.recordId));
      pass = { ...pass, rows: pass.rows + rows.length, pages: pass.pages + 1, pageToken: next };
      if (!next) {
        await this.closeGroup(pass);
        const group = GROUPS[GROUPS.indexOf(pass.group) + 1];
        pass = group ? { group, pageToken: "", rows: 0, pages: 0 } : null;
      }
      if (pass) await this.storage.put("pass", pass); else await this.storage.delete("pass");
      return { done: !pass };
    });
  }
  // One table was read to its end: rows that were not in it are gone, and players with two rows are listed.
  async closeGroup({ group, rows, pages }) {
    const seen = new Set();
    for (let page = 0; page < pages; page++) for (const id of (await this.storage.get(`ids:${group}:${page}`)) || []) seen.add(id);
    for (let page = 0; page < pages; page++) await this.storage.delete(`ids:${group}:${page}`);
    const started = await this.storage.get("copiedAt");
    // An empty answer for a table that had rows is not believed.
    if (rows) for (const { record_id: id } of this.all("SELECT record_id FROM rows WHERE grp = ? AND gone_at = 0", group)) {
      if (!seen.has(id) && (this.savedByApp.get(id) || 0) < started) this.sql.exec("UPDATE rows SET gone_at = ? WHERE record_id = ?", this.now(), id);
    }
    this.sql.exec("DELETE FROM rows WHERE gone_at > 0 AND gone_at < ?", this.now() - COPY_KEEP_MS);
    await this.storage.put("counts", { ...(await this.storage.get("counts")), [group]: { rows, at: this.now() } });
    const several = this.all("SELECT player, brand, username, GROUP_CONCAT(record_id, ', ') AS ids FROM rows WHERE grp = ? AND gone_at = 0 GROUP BY player, username HAVING COUNT(*) > 1", group);
    for (const { brand, username, ids } of several) {
      const player = playerOf(username, brand), id = `two:${player.key}`;
      if (!(await this.problem(id))) await this.report({ id, caseId: "", player, since: this.now(), code: "duplicate", message: `There are 2 or more rows for this player. Rows: ${ids}` });
    }
    for (const item of (await this.storage.list({ prefix: "problem:two:" })).values()) {
      if (item.player.group === group && this.all("SELECT COUNT(*) AS n FROM rows WHERE player = ? AND gone_at = 0", item.player.key)[0].n < 2) await this.clear(item.id);
    }
  }

  // ---- the admin page's player table (read switch ON) ----
  async synced() {
    const counts = (await this.storage.get("counts")) || {};
    const times = GROUPS.map((group) => counts[group]?.at || 0);
    return { syncedAt: Math.min(...times), syncing: !!(await this.storage.get("copying")) };
  }
  async players({ q = "", group = "", brand = "", tier = "", vip = "", former = "", inquiry = "", lastFrom = "", lastTo = "", sort = "username", down = false, page = 1 } = {}) {
    if (!(await this.switches()).read) return { off: true };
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
    const kinds = this.all("SELECT grp, brand, tier, vip, former FROM rows WHERE gone_at = 0 GROUP BY grp, brand, tier, vip, former");
    const each = (column) => [...new Set(kinds.map((kind) => kind[column] || "(empty)"))].sort((x, y) => x.localeCompare(y, "en", { numeric: true }));
    return {
      total, page: at, pages, ...(await this.synced()),
      hasInquiries: this.all("SELECT 1 AS yes FROM inquiries LIMIT 1").length > 0,
      options: { inquiry: { columns: this.options().inquiry, bonus: this.options().bonus }, tier: each("tier"), vip: each("vip"), former: each("former"), brand: GROUPS.flatMap((name) => [...new Set(kinds.filter((kind) => kind.grp === name).map((kind) => kind.brand))].sort().map((code) => ({ group: name, code }))) },
      rows: rows.map(({ record_id: id, current, total: claimed, balance, ...row }) => ({ id, ...row, current: rm(current), total: rm(claimed), balance: rm(balance) })),
    };
  }
  async player(id) {
    const [row] = this.all("SELECT * FROM rows WHERE record_id = ? AND gone_at = 0", String(id));
    if (!row) return null;
    const fields = JSON.parse(row.fields);
    const [person] = this.all("SELECT total, last_inquiry, last_at FROM people WHERE player = ?", row.player);
    const link = (value) => { const url = String(value?.link || text(value)); return /^https:\/\//.test(url) ? url : ""; };
    return {
      id: row.record_id, username: row.username, name: row.name, brand: row.brand, tier: row.tier, vip: row.vip, former: row.former, claims: row.claims,
      wallet: { current: rm(row.current), total: rm(row.total), balance: rm(row.balance) },
      counts: COUNTERS.map((name) => ({ name, count: (amount(fields[name]) || 0) / 100 })),
      inquiries: { total: person?.total || 0, last: person?.last_inquiry || "", lastAt: person?.last_at || 0,
        list: this.all("SELECT col, inquiry AS name, SUM(count) AS count FROM inquiries WHERE player = ? AND count > 0 GROUP BY col, inquiry ORDER BY count DESC, name", row.player) },
      lastClaim: Number(fields[PF.lastClaim]) || 0, tg: link(fields[PF.tgLink]), lc: link(fields[PF.lcLink]),
    };
  }
  // The Refresh button: both tables are read again in the background.
  async refresh() {
    if (!(await this.switches()).read) return { off: true };
    if (!(await this.storage.get("copying")) && this.now() - ((await this.storage.get("copiedAt")) || 0) >= REFRESH_MS) { await this.storage.put("copying", this.now()); await this.plan(); }
    return this.synced();
  }

  // ---- the Inquiry report ----
  reportOf(query) { return inquiryReport((...sql) => this.all(...sql), query); }
  detail(query, how) { return inquiryDetail((...sql) => this.all(...sql), query, how); }
  // Reads every row, so the lists of the filters are kept for a minute.
  options() {
    if (!this.optionsKept || this.now() - this.optionsKept.at > 60_000) this.optionsKept = { at: this.now(), lists: inquiryOptions((...sql) => this.all(...sql)) };
    return this.optionsKept.lists;
  }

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
      for (const group of GROUPS) {
        if (!batches[group].length) continue;
        try { await this.lark.updateMany(group, batches[group]); for (const item of batches[group]) await this.linkSaved(item); }
        catch (error) {
          // One bad row (removed in Lark, for example) must not hold back the others for ever.
          if (Number(error?.code) > 0 && !error.retryable && batches[group].length > 1) {
            for (const item of batches[group]) {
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
    const times = [await this.copyDue(), await this.book.due()].filter(Boolean);
    const linksAt = await this.storage.get("linksAt");
    if (linksAt && (await this.switches()).write) times.push(linksAt);
    if (times.length) await this.storage.setAlarm(Math.max(this.now() + 1_000, Math.min(...times)));
    else await this.storage.deleteAlarm();
  }
  async alarm() {
    const linksAt = await this.storage.get("linksAt");
    if (linksAt && linksAt <= this.now() && (await this.switches()).write) await this.flushLinks();
    const inquiriesAt = await this.book.due();
    if (inquiriesAt && inquiriesAt <= this.now()) await this.book.alarm();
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
    await this.plan();
  }
}
