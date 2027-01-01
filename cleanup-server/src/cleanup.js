// The automatic clean-up of Customer Approaching: near Lark's limit of 20,000 rows the oldest rows go, but only the ones that
// are proven to be saved everywhere else (proof.js). Order: copy, prove, read the copy back, delete 100 at a time.
//
// The setting CASE_CLEANUP (wrangler.jsonc):
//   off -> nothing happens by itself. A dry run by hand is possible, a delete is not
//   dry -> counts every hour, copies ahead from 17,000 rows on, a dry run from 18,000 rows on. Deletes only by hand, at most 500 rows
//   on  -> as "dry", and deletes by itself from 19,000 rows on. Not before one delete by hand was finished
//
// A run has steps, one for each alarm, so it can stop anywhere and goes on from what is written down:
//   list   -> the record IDs of the whole table, page by page. Fixed from then on: nothing is added later
//   check  -> 100 rows at a time, from the oldest on: proven, and copied. (dry: only proven; copy: only copied)
//   verify -> every copy is read back and compared. One that is not right: nothing is deleted
//   delete -> 100 rows at a time: read live, proven once more, read live again right before (an agent may have edited one meanwhile),
//             written down as "deleting", deleted, and looked for in Lark
// Nothing runs between 15:00 and 17:45 Malaysia time (P&L, the Google script and the daily check).
//
// SQL tables:
//   copies  -> one row of Customer Approaching, kept for good. gone: when it was deleted; 0 = it is still in the table
//   batches -> what a run did with each 100: state ready | deleting | done | dry, ids, tried (sent to Lark to be deleted), and
//              stays (why rows stay)
// Storage: run -> the run that is going on; page:<n> -> its list; last -> how each kind of run ended; count; firstDelete; used;
//   deleted -> how many rows were deleted in all
import { toDisplay } from "../../functions/_lib/lark.js";
import { parseChatLink, linkUrl } from "../../functions/_lib/ca-row.js";
import { playerOf } from "../../functions/_lib/player-profile.js";
import { ownerOf, prove, REASONS } from "./proof.js";

const MINUTE_MS = 60_000, HOUR_MS = 60 * MINUTE_MS, DAY_MS = 24 * HOUR_MS, GMT8 = 8 * HOUR_MS;
export const KEEP_ROWS = 8_000, RUN_ROWS = 11_000, HAND_ROWS = 500; // the newest rows that always stay; the most rows of one run
export const DELETE_FROM = 19_000, DRY_FROM = 18_000, COPY_FROM = 17_000, FREE_WARNING = 2_000;
const BATCH = 100, PAGES_A_STEP = 3, VERIFY_ROWS = 500, LEDGERS_AT_ONCE = 25, STEP_MS = 1_500;
const QUIET_FROM = 15 * HOUR_MS, QUIET_TO = 17.75 * HOUR_MS; // Malaysia time
const RETRY_MS = [MINUTE_MS, 5 * MINUTE_MS, 10 * MINUTE_MS], TRIES = 12;
const AGAIN_MS = 20 * HOUR_MS, AFTER_TROUBLE_MS = 2 * HOUR_MS, DRY_RUN_MS = HOUR_MS, TOO_LONG_MS = 3 * DAY_MS, SYNCED_MS = 6 * HOUR_MS;
const COUNT_LATE_MS = 4 * HOUR_MS, LISTED = 200, RUNS_KEPT = 10;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const marks = (list) => list.map(() => "?").join(", ");
const parts = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const inOrder = (value) => (Array.isArray(value) ? value.map(inOrder) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, inOrder(value[key])])) : value);
export const sumOf = async (id, createdAt, fields) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([id, createdAt, fields]))))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const word = (value) => toDisplay(value).trim();
// When work may go on: now, or 17:45 when it is between 15:00 and 17:45.
export function allowedAt(now) { const day = Math.floor((now + GMT8) / DAY_MS) * DAY_MS - GMT8, time = now - day; return time >= QUIET_FROM && time < QUIET_TO ? day + QUIET_TO : now; }

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS copies (record_id TEXT PRIMARY KEY, created INTEGER NOT NULL, modified INTEGER NOT NULL, player TEXT NOT NULL, agent TEXT NOT NULL, chat TEXT NOT NULL,
    thread TEXT NOT NULL, account TEXT NOT NULL, ticket TEXT NOT NULL, sum TEXT NOT NULL, run TEXT NOT NULL, copied INTEGER NOT NULL, gone INTEGER NOT NULL, fields TEXT NOT NULL) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS copies_created ON copies (created)",
  "CREATE INDEX IF NOT EXISTS copies_ticket ON copies (created) WHERE ticket <> ''",
  "CREATE INDEX IF NOT EXISTS copies_thread ON copies (thread) WHERE thread <> ''",
  "CREATE TABLE IF NOT EXISTS batches (run TEXT NOT NULL, n INTEGER NOT NULL, state TEXT NOT NULL, ids TEXT NOT NULL, tried TEXT NOT NULL, stays TEXT NOT NULL, PRIMARY KEY (run, n)) WITHOUT ROWID",
];

export class CaseCleanup {
  // hub, ledger, claims: the profile Worker's hub, one player's ledger, and the claim database.
  constructor({ storage, sql = storage.sql, lark, hub, ledger, claims, mode = "off", dailyWrites = 45_000, rowNow = Object.assign((id) => id, { before: () => [] }), now = () => Date.now(), keep = KEEP_ROWS }) {
    this.written = 0; this.saved = 0;
    const counted = (job) => { this.written += 1; return job; };
    this.sql = { exec: (query, ...values) => { const cursor = sql.exec(query, ...values), all = cursor.toArray(); this.written += cursor.rowsWritten || 0; return all; } };
    this.storage = { get: (key) => storage.get(key), list: (options) => storage.list(options), getAlarm: () => storage.getAlarm(), put: (key, value) => counted(storage.put(key, value)), delete: (key) => counted(storage.delete(key)), setAlarm: (at) => counted(storage.setAlarm(at)) };
    Object.assign(this, { lark, hub, ledger, claims, mode: ["dry", "on"].includes(mode) ? mode : "off", dailyWrites, rowNow, now, keep });
    this.line = Promise.resolve();
    for (const statement of SCHEMA) this.sql.exec(statement);
  }
  all(query, ...values) { return this.sql.exec(query, ...values); }
  inLine(job) { const turn = this.line.then(job); this.line = turn.catch(() => {}); return turn; }

  // ---- how many database rows were written today (UTC day): the free plan allows 100,000 for all Workers together ----
  async used() {
    const day = new Date(this.now()).toISOString().slice(0, 10), kept = await this.storage.get("used");
    return { day, written: (kept?.day === day ? kept.written : 0) + this.written - this.saved };
  }
  async saveUsed() { const used = await this.used(); await this.storage.put("used", used); this.saved = this.written; return used; }

  // ---- once an hour ----
  tick() { return this.inLine(() => this.hour()); }
  async hour() {
    const run = await this.storage.get("run");
    if (run) { if (!(await this.storage.getAlarm())) await this.wake(this.now()); return; } // its alarm got lost
    if (this.mode === "off" || allowedAt(this.now()) > this.now()) return;
    try {
      await this.settle();
      await this.storage.put("count", { rows: await this.lark.count(), at: this.now(), error: "" });
    } catch (error) {
      const kept = await this.storage.get("count");
      await this.storage.put("count", { rows: kept?.rows ?? null, at: kept?.at || 0, error: String(error?.message || error).slice(0, 160) });
      return;
    }
    const kind = await this.wanted();
    if (kind) await this.begin({ kind, limit: RUN_ROWS, by: "auto" });
  }
  async wanted() {
    const { rows } = await this.storage.get("count"), last = (await this.storage.get("last")) || {}, rested = (kind) => this.now() - (last[kind]?.at || 0) > (last[kind]?.ok === false ? AFTER_TROUBLE_MS : AGAIN_MS);
    if (rows >= DELETE_FROM && this.mode === "on" && last.hand?.ok && rested("delete")) return "delete";
    if (rows >= DRY_FROM && rested("dry") && rested("delete")) return "dry";
    return rows >= COPY_FROM && rested("copy") && rested("delete") ? "copy" : "";
  }

  // ---- a run ----
  start({ kind, limit, by }) {
    return this.inLine(async () => {
      if (!["dry", "delete"].includes(kind)) throw bad("Unknown run.");
      if (await this.storage.get("run")) throw Object.assign(bad("A run is going on. Only one at a time."), { waits: true });
      if (allowedAt(this.now()) > this.now()) throw Object.assign(bad("Not between 15:00 and 17:45."), { waits: true });
      const most = kind === "delete" ? HAND_ROWS : RUN_ROWS, rows = Math.floor(Number(limit)) || most;
      if (rows < 1 || rows > most) throw bad(`Between 1 and ${most} rows.`);
      if (kind === "delete") {
        if (this.mode === "off") throw bad("CASE_CLEANUP is \"off\": nothing can be deleted.");
        const dry = (await this.storage.get("last"))?.dry;
        if (!dry?.ok || this.now() - dry.at > DRY_RUN_MS) throw bad("There was no dry run in the last 60 minutes.");
      }
      return this.begin({ kind, limit: rows, by: String(by || "").slice(0, 60) || "by hand", hand: true });
    });
  }
  async begin({ kind, limit, by, hand = false }) {
    const run = { id: `${new Date(this.now() + GMT8).toISOString().slice(0, 16)}-${crypto.randomUUID().slice(0, 4)}`, kind, limit, by, hand, startedAt: this.now(), phase: "list", pages: 0, token: "", read: 0, next: 0, n: 0, free: 0, copied: 0, stayed: 0, deleted: 0, elsewhere: 0, oldest: 0, newest: 0, tries: 0, problem: "" };
    await this.forget();
    await this.storage.put("run", run);
    await this.wake(this.now());
    return { id: run.id };
  }
  // Stopped by a person. What was deleted stays deleted, the rest stays where it is.
  stop() { return this.inLine(async () => { const run = await this.storage.get("run"); if (run) await this.finish(run, "Stopped by hand."); return {}; }); }
  async wake(at) { await this.storage.setAlarm(Math.max(at, this.now() + 50)); }
  mayRun(run) { return run.kind === "dry" ? run.hand || this.mode !== "off" : run.kind === "copy" || run.hand ? this.mode !== "off" : this.mode === "on"; }

  alarm() { return this.inLine(() => this.step()); }
  async step() {
    const run = await this.storage.get("run");
    if (!run) return;
    if (this.now() - run.startedAt > TOO_LONG_MS) return this.finish(run, "It took more than 3 days, so it was stopped.");
    if (!this.mayRun(run)) return; // switched off: it waits, and the setting decides if it goes on
    const allowed = allowedAt(this.now());
    if (allowed > this.now()) return this.wake(allowed);
    // Written first, so a step that is cut off is done again.
    await this.wake(this.now() + RETRY_MS[Math.min(run.tries, RETRY_MS.length - 1)]);
    try {
      if (run.phase !== "list" && run.kind !== "dry" && (await this.used()).written > this.dailyWrites) {
        if (run.kind === "copy") return await this.finish(run, "");
        return await this.wake((Math.floor(this.now() / DAY_MS) + 1) * DAY_MS + 5 * MINUTE_MS);
      }
      const next = await this[run.phase](run);
      await this.saveUsed();
      if (next) { await this.storage.put("run", { ...run, ...next, tries: 0, problem: "" }); await this.wake(this.now() + STEP_MS); }
    } catch (error) {
      const problem = String(error?.message || error).slice(0, 200), tries = run.tries + 1;
      console.warn("Clean-up step", run.kind, run.phase, tries, problem);
      if (error?.final || tries >= TRIES) return this.finish(run, problem);
      await this.storage.put("run", { ...(await this.storage.get("run")), tries, problem });
    }
  }
  async finish(run, problem) {
    const last = (await this.storage.get("last")) || {}, { id, kind, by, limit, startedAt, read, free, copied, stayed, deleted, elsewhere, oldest, newest } = run;
    const done = { id, by, limit, startedAt, at: this.now(), ok: !problem, problem, rows: read, free, copied, stayed, deleted, elsewhere, oldest, newest };
    if (kind === "delete") {
      try { done.left = await this.lark.count(); await this.storage.put("count", { rows: done.left, at: this.now(), error: "" }); } catch (_) { done.left = null; }
    }
    await this.storage.put("last", { ...last, [kind]: done, ...(kind === "delete" && run.hand && !problem ? { hand: done } : {}) });
    await this.storage.delete("run");
    await this.forget();
    await this.saveUsed();
    console.log("Clean-up ended", JSON.stringify({ kind, rows: read, free, copied, stayed, deleted, problem }));
  }
  // The list of a run that is over, and what older runs did with each 100.
  async forget() {
    this.table = null; this.oldClaims = null;
    const pages = [...(await this.storage.list({ prefix: "page:" })).keys()];
    for (const some of parts(pages, 100)) await this.storage.delete(some);
    const runs = this.all("SELECT DISTINCT run FROM batches ORDER BY run DESC").map(({ run }) => run).slice(RUNS_KEPT);
    for (const run of runs) this.all("DELETE FROM batches WHERE run = ? AND state <> 'deleting'", run);
  }

  // ---- list ----
  async list(run) {
    if (!run.pages && !run.read) await this.settle();
    let { pages, token, read } = run;
    for (let i = 0; i < PAGES_A_STEP; i++) {
      const { rows, next } = await this.lark.list(token);
      await this.storage.put(`page:${String(pages).padStart(5, "0")}`, rows.map(({ id, createdAt, username, brand }) => [id, createdAt, playerOf(username, brand)?.key || ""]));
      pages += 1; read += rows.length; token = next;
      if (!next) {
        const count = await this.lark.count();
        // Rows that were made meanwhile are fine; a list that is much too short is not the whole table.
        if (read < count * 0.98) throw new Error(`Only ${read} of ${count} rows were read.`);
        this.table = null;
        return { pages, token: "", read, phase: "check" };
      }
    }
    return { pages, token, read };
  }
  // The list in memory: the oldest first, without the newest 8,000.
  async listed(run) {
    if (this.table?.run === run.id) return this.table;
    const rows = new Map();
    for (const page of (await this.storage.list({ prefix: "page:" })).values()) for (const [id, createdAt, player] of page) rows.set(id, { createdAt, player });
    const cases = new Map(), minutes = new Map();
    for (const [id, { createdAt, player }] of rows) if (player) {
      cases.set(player, [...(cases.get(player) || []), id]);
      const minute = `${player}|${Math.floor(createdAt / MINUTE_MS)}`; minutes.set(minute, (minutes.get(minute) || 0) + 1);
    }
    const order = [...rows].sort(([a, x], [b, y]) => x.createdAt - y.createdAt || (a < b ? -1 : 1)).map(([id]) => id);
    this.table = { run: run.id, rows, cases, minutes, order: order.slice(0, Math.max(0, order.length - this.keep)) };
    return this.table;
  }

  // ---- check: prove and copy ----
  async check(run) {
    const { order } = await this.listed(run), ids = order.slice(run.next, run.next + BATCH), room = run.limit - (run.kind === "copy" ? run.next : run.free);
    if (!ids.length || room <= 0) return this.checked(run);
    const { rows, gone } = await this.lark.get(ids), there = ids.filter((id) => rows.has(id)).map((id) => rows.get(id));
    const change = { next: run.next + ids.length, elsewhere: run.elsewhere + gone.size };
    if (run.kind === "copy") return { ...change, copied: run.copied + await this.copy(there, run) };
    const answers = await this.proven(there, run), free = there.filter(({ id }) => !answers.get(id)).slice(0, room), stays = this.staying(answers);
    // The last 100 of a run may have more free rows than it may take: the next ones are for the next run.
    const copied = run.kind === "delete" ? await this.copy(free, run) : 0, times = free.map(({ createdAt }) => createdAt);
    this.all("INSERT OR REPLACE INTO batches (run, n, state, ids, tried, stays) VALUES (?, ?, ?, ?, '[]', ?)", run.id, run.n, run.kind === "dry" ? "dry" : free.length ? "ready" : "done", JSON.stringify(free.map(({ id }) => id)), JSON.stringify(stays));
    return { ...change, n: run.n + 1, free: run.free + free.length, copied: run.copied + copied, stayed: run.stayed + Object.values(stays).flat().length,
      oldest: run.oldest || times[0] || 0, newest: Math.max(run.newest, ...times) };
  }
  async checked(run) {
    if (run.kind === "delete" && run.free) return { phase: "verify", n: 0 };
    await this.finish(run, "");
    return null;
  }
  staying(answers) { const stays = {}; for (const [id, reason] of answers) if (reason) (stays[reason] ||= []).push(id); return stays; }

  // Everything that is known about these rows, read now. A part that does not answer stops the step: no answer is not a proof.
  async proven(rows, run) {
    if (!rows.length) return new Map();
    const table = await this.listed(run), players = new Map(rows.map((row) => [row.id, ownerOf(row)])), keys = new Map([...players.values()].filter(Boolean).map((player) => [player.key, player]));
    const minuteAlone = ({ id, createdAt }, player) => {
      if (!player || table.rows.get(id)?.player !== player.key || table.minutes.get(`${player.key}|${Math.floor(createdAt / MINUTE_MS)}`) !== 1) return false;
      const from = Math.floor(createdAt / MINUTE_MS) * MINUTE_MS;
      return !this.all("SELECT 1 AS yes FROM copies WHERE created >= ? AND created < ? AND player = ? AND gone > 0 LIMIT 1", from, from + MINUTE_MS, player.key).length;
    };
    const facts = await this.hub.cleanupFacts(rows.map((row) => ({ caseId: row.id, player: players.get(row.id)?.key || "", createdAt: row.createdAt, inquiry: [].concat(row.fields.Inquiry ?? []), alone: minuteAlone(row, players.get(row.id)) })));
    if (this.now() - facts.syncedAt > SYNCED_MS) throw new Error("The profile Worker has not read the profile tables for 6 hours.");
    const ledger = {}, ownerOfCase = new Map(), owns = (id, key) => { if (!ownerOfCase.has(id)) ownerOfCase.set(id, key); };
    for (const row of rows) if (players.get(row.id)) owns(row.id, players.get(row.id).key);
    for (const some of parts([...keys.values()], LEDGERS_AT_ONCE)) for (const { key, answer } of await Promise.all(some.map(async (player) => ({ key: player.key, answer: await this.ledger(player, "caseFacts", { caseIds: rows.filter((row) => players.get(row.id)?.key === player.key).map(({ id }) => id) }) })))) {
      Object.assign(ledger, answer.claims);
      for (const id of [...(table.cases.get(key) || []), ...answer.cases]) owns(id, key);
    }
    await this.loadOld(run);
    const old = [...keys.keys()].flatMap((key) => this.oldClaims.byPlayer.get(key) || []);
    for (const { caseId, player } of old) owns(caseId, player);
    const lines = [], undos = [], named = (list) => list.map((one) => ({ ...one, caseId: this.rowNow(one.caseId) }));
    for (const some of parts([...ownerOfCase.keys()].flatMap((id) => [id, ...this.rowNow.before(id)]), 4_000)) { const got = await this.claims("caselines", { cases: some }); lines.push(...named(got.lines)); undos.push(...named(got.undos)); }
    const profiles = new Map([...keys.keys()].map((key) => [key, []]));
    for (const group of ["TC", "ZYRA"]) {
      const wanted = [...keys.keys()].flatMap((key) => (facts.profiles[key] || []).filter((row) => row.group === group).map(({ recordId }) => ({ key, recordId })));
      for (const some of parts(wanted, BATCH)) { const live = await this.lark.profiles(group, some.map(({ recordId }) => recordId)); for (const { key, recordId } of some) { const row = live.get(recordId); if (row && ownerOf(row)?.key === key) profiles.get(key).push({ recordId, fields: row.fields }); } }
    }
    return prove(rows, { profiles, hub: facts.cases, ledger, lines, undos, old, oldCases: this.oldClaims.cases, ownerOfCase: (id) => ownerOfCase.get(id) }, this.now());
  }
  // The old claims never change, so they are read once for a run.
  async loadOld(run) {
    if (this.oldClaims?.run === run.id) return;
    const byPlayer = new Map(), cases = new Set(); // cases: all of them, also without an amount
    for (let after = "", more = true; more;) {
      const page = await this.claims("oldclaims", { after });
      for (const { id, username, brand, thread, inquiry, cents, at } of page.rows) { cases.add(this.rowNow(id)); const player = playerOf(username, brand)?.key; if (player && cents > 0) byPlayer.set(player, [...(byPlayer.get(player) || []), { caseId: this.rowNow(id), player, brand, inquiry, thread, cents, at }]); }
      after = page.next; more = !!after;
    }
    this.oldClaims = { run: run.id, byPlayer, cases };
  }

  // ---- the copy ----
  async entry(row, run) {
    const fields = inOrder(row.fields), link = parseChatLink(linkUrl(row.fields.link));
    return { record_id: row.id, created: row.createdAt, modified: row.modifiedAt, player: ownerOf(row)?.key || "", agent: word(row.fields["Agent Name"]), chat: word(row.fields["Chat ID"]) || link.chatId, thread: word(row.fields["Thread ID"]) || link.threadId,
      account: word(row.fields["LiveChat Account"]), ticket: word(row.fields["Ticket ID"]), sum: await sumOf(row.id, row.createdAt, fields), run: run.id, copied: this.now(), gone: 0, fields: JSON.stringify(fields) };
  }
  // A copy that is there and the same is not written again. -> how many were written
  async copy(rows, run) {
    let written = 0;
    for (const some of parts(rows, 50)) {
      const known = new Map(this.all(`SELECT record_id, modified, sum FROM copies WHERE record_id IN (${marks(some)})`, ...some.map(({ id }) => id)).map((row) => [row.record_id, row]));
      for (const row of some) {
        const entry = await this.entry(row, run), old = known.get(row.id);
        if (old?.sum === entry.sum && old.modified === entry.modified) continue;
        const names = Object.keys(entry);
        this.all(`INSERT OR REPLACE INTO copies (${names.join(", ")}) VALUES (${marks(names)})`, ...Object.values(entry));
        written += 1;
      }
    }
    return written;
  }
  // Is the copy of this row readable and whole, and the same as the row (when it is given)?
  async sameCopies(ids, rows = null) {
    const right = new Set();
    for (const some of parts(ids, 90)) for (const copy of this.all(`SELECT record_id, created, modified, sum, fields FROM copies WHERE record_id IN (${marks(some)})`, ...some)) {
      let sum = "";
      try { sum = await sumOf(copy.record_id, copy.created, JSON.parse(copy.fields)); } catch (_) { }
      const row = rows?.get(copy.record_id);
      if (sum === copy.sum && (!rows || (row && row.modifiedAt === copy.modified && await sumOf(row.id, row.createdAt, inOrder(row.fields)) === sum))) right.add(copy.record_id);
    }
    return right;
  }
  async verify(run) {
    const batches = this.all("SELECT n, ids FROM batches WHERE run = ? AND state = 'ready' AND n >= ? ORDER BY n LIMIT ?", run.id, run.n, VERIFY_ROWS / BATCH), ids = batches.flatMap((one) => JSON.parse(one.ids));
    if (!ids.length) {
      const all = this.all("SELECT ids FROM batches WHERE run = ? AND state = 'ready'", run.id).flatMap((one) => JSON.parse(one.ids));
      if (all.length !== run.free || new Set(all).size !== run.free) throw Object.assign(new Error("The number of copied rows is not right. Nothing was deleted."), { final: true });
      // From here on the table is not complete any more: both Workers know it before the first row goes.
      await this.hub.cleaned({ at: this.now() });
      await this.claims("cleaned", { at: this.now() });
      if (!(await this.storage.get("firstDelete"))) await this.storage.put("firstDelete", this.now());
      return { phase: "delete" };
    }
    const right = await this.sameCopies(ids);
    if (right.size !== ids.length) throw Object.assign(new Error(`${ids.length - right.size} copies are not the same as their rows. Nothing was deleted.`), { final: true });
    return { n: batches.at(-1).n + 1 };
  }

  // ---- delete ----
  // Rows of a delete without a clear answer: Lark says which are still there. They are proven again before the next try.
  async settle() {
    for (const { run, n, ids } of this.all("SELECT run, n, ids FROM batches WHERE state = 'deleting'")) {
      const list = JSON.parse(ids), { gone } = await this.lark.get(list);
      await this.markGone(list.filter((id) => gone.has(id)));
      const left = list.filter((id) => !gone.has(id));
      this.all("UPDATE batches SET state = ?, ids = ? WHERE run = ? AND n = ?", left.length ? "ready" : "done", JSON.stringify(left), run, n);
      const now = await this.storage.get("run");
      if (now?.id === run) await this.storage.put("run", { ...now, deleted: now.deleted + list.length - left.length });
    }
  }
  async markGone(ids) {
    if (!ids.length) return;
    let gone = 0;
    for (const some of parts(ids, 90)) { gone += this.all(`SELECT COUNT(*) AS n FROM copies WHERE gone = 0 AND record_id IN (${marks(some)})`, ...some)[0].n; this.all(`UPDATE copies SET gone = ? WHERE gone = 0 AND record_id IN (${marks(some)})`, this.now(), ...some); }
    await this.storage.put("deleted", ((await this.storage.get("deleted")) || 0) + gone);
  }
  async delete(run) {
    if (this.all("SELECT 1 AS yes FROM batches WHERE run = ? AND state = 'deleting'", run.id).length) {
      await this.settle();
      return { deleted: (await this.storage.get("run")).deleted };
    }
    const [batch] = this.all("SELECT n, ids, tried, stays FROM batches WHERE run = ? AND state = 'ready' ORDER BY n LIMIT 1", run.id);
    if (!batch) { await this.finish(run, ""); return null; }
    // Sent to Lark before, and gone now: Lark was only late. Gone without that: somebody else deleted it, so it is no row of ours.
    const ids = JSON.parse(batch.ids), tried = JSON.parse(batch.tried), { rows, gone } = await this.lark.get(ids), late = tried.filter((id) => gone.has(id)), there = ids.filter((id) => rows.has(id)).map((id) => rows.get(id));
    const answers = await this.proven(there, run), copies = new Map(this.all(`SELECT record_id, modified FROM copies WHERE record_id IN (${marks(ids)})`, ...ids).map((row) => [row.record_id, row.modified]));
    for (const row of there) if (!answers.get(row.id) && copies.get(row.id) !== row.modifiedAt) answers.set(row.id, "changed");
    const free = there.filter(({ id }) => !answers.get(id));
    // A column that Lark works out itself can be another one by now, without an edit: the copy gets what is there now.
    await this.copy(free, run);
    const right = await this.sameCopies(free.map(({ id }) => id), rows);
    for (const { id } of free) if (!right.has(id)) answers.set(id, "changed");
    // The proof takes a while. So each row is read once more right before the delete: one that is not exactly like its copy stays,
    // and one that somebody else deleted meanwhile is not ours.
    const wanted = free.filter(({ id }) => right.has(id)).map(({ id }) => id), last = wanted.length ? await this.lark.get(wanted) : { rows: new Map(), gone: new Set() }, same = await this.sameCopies(wanted, last.rows);
    for (const id of wanted) if (last.rows.has(id) && !same.has(id)) answers.set(id, "changed");
    const go = wanted.filter((id) => same.has(id)), stays = JSON.parse(batch.stays);
    for (const [reason, list] of Object.entries(this.staying(answers))) stays[reason] = [...(stays[reason] || []), ...list];
    await this.markGone(late);
    const others = gone.size - late.length + last.gone.size, kept = there.length - go.length - last.gone.size, change = { stayed: run.stayed + kept, free: run.free - kept - others, elsewhere: run.elsewhere + others, deleted: run.deleted + late.length };
    this.all("UPDATE batches SET state = ?, ids = ?, tried = ?, stays = ? WHERE run = ? AND n = ?", go.length ? "deleting" : "done", JSON.stringify(go), JSON.stringify(go), JSON.stringify(stays), run.id, batch.n);
    await this.storage.put("run", { ...run, ...change });
    if (!go.length) return change;
    await this.lark.remove(go);
    await this.settle();
    const { deleted } = await this.storage.get("run");
    if (deleted < change.deleted + go.length) throw new Error("Rows are still there after the delete.");
    return { ...change, deleted };
  }

  // ---- what others read ----
  // Numbers and record IDs, never a name.
  async status() {
    const [run, last = {}, count, firstDelete, deleted, used] = await Promise.all(["run", "last", "count", "firstDelete", "deleted"].map((key) => this.storage.get(key)).concat(this.used()));
    const shown = [last.delete, last.dry].filter(Boolean).sort((a, b) => b.at - a.at)[0];
    return { mode: this.mode, now: this.now(), rows: count?.rows ?? null, countedAt: count?.at || 0, run: run ? { id: run.id, kind: run.kind, phase: run.phase, startedAt: run.startedAt, looked: run.next, free: run.free, copied: run.copied, deleted: run.deleted, tries: run.tries, problem: run.problem, waits: !this.mayRun(run) } : null,
      last, deleted: deleted || 0, firstDelete: firstDelete || 0, written: used.written, dailyWrites: this.dailyWrites, stays: shown ? this.staysOf(shown.id) : [], warnings: this.warnings({ run, last, count }) };
  }
  staysOf(id) {
    const all = {};
    for (const { stays } of this.all("SELECT stays FROM batches WHERE run = ? ORDER BY n", id)) for (const [reason, ids] of Object.entries(JSON.parse(stays))) all[reason] = [...(all[reason] || []), ...ids];
    return Object.entries(all).map(([code, ids]) => ({ code, reason: REASONS[code] || code, rows: ids.length, ids: ids.slice(0, LISTED) })).sort((a, b) => b.rows - a.rows);
  }
  warnings({ run, last, count }) {
    if (this.mode === "off") return [];
    const list = [], number = (value) => value.toLocaleString("en-US"), newest = [last.delete, last.dry].filter((one) => one?.ok).sort((a, b) => b.at - a.at)[0];
    if (this.now() - (count?.at || 0) > COUNT_LATE_MS && count) list.push(`The table could not be counted since ${Math.round((this.now() - count.at) / HOUR_MS)} hours. ${count.error}`.trim());
    if (count?.rows >= DELETE_FROM && newest && newest.free < FREE_WARNING && newest === last.dry) list.push(`Customer Approaching has ${number(count.rows)} rows, and only ${number(newest.free)} of them can be deleted. Lark stops at 20,000: a person has to look.`);
    if (count?.rows >= DELETE_FROM && !(this.mode === "on" && last.hand?.ok)) list.push(`Customer Approaching has ${number(count.rows)} rows, and nothing is deleted by itself: ${this.mode === "on" ? "the first clean-up by hand was not done yet" : "the setting is \"dry\""}.`);
    if (last.delete?.ok && last.delete.by === "auto" && last.delete.left > COPY_FROM) list.push(`After the last clean-up the table still has ${number(last.delete.left)} rows.`);
    for (const kind of ["delete", "dry", "copy"]) if (last[kind] && !last[kind].ok) list.push(`The last ${kind === "delete" ? "clean-up" : kind === "dry" ? "dry run" : "copying"} stopped: ${last[kind].problem}`);
    if (run?.problem && run.tries >= 3) list.push(`The run has a problem and tries again: ${run.problem}`);
    return list;
  }
  // The deleted rows that were made in this time, oldest first. slim: only what the lists of the site compare. tickets: only rows
  // with a ticket.
  async cases({ from = 0, to = Number.MAX_SAFE_INTEGER, after = "", limit = 500, slim = false, tickets = false }) {
    const [at, id = ""] = String(after || "").split("|"), most = Math.min(Math.max(1, Math.floor(Number(limit)) || 500), slim ? 5_000 : 500), begin = Math.max(Number(from) || 0, Number(at) || 0);
    const rows = this.all(`SELECT ${slim ? "record_id, created, agent, chat, thread, account, ticket" : "record_id, created, modified, fields"} FROM copies WHERE created >= ? AND created < ? AND gone > 0${tickets ? " AND ticket <> ''" : ""} AND (created > ? OR record_id > ?) ORDER BY created, record_id LIMIT ?`, begin, Number(to) || 0, after ? Number(at) : -1, id, most);
    return { rows: rows.map((row) => (slim ? row : this.record(row))), next: rows.length === most ? `${rows.at(-1).created}|${rows.at(-1).record_id}` : "" };
  }
  async thread({ threadId }) { return { rows: this.all("SELECT record_id, created, modified, fields FROM copies WHERE thread = ? AND thread <> '' AND gone > 0 ORDER BY created", String(threadId || "")).map((row) => this.record(row)) }; }
  record(row) { return { record_id: row.record_id, created_time: row.created, last_modified_time: row.modified, fields: JSON.parse(row.fields) }; }
}
