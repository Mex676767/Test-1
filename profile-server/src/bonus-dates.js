// When a player last claimed each bonus ("Last 7D") and last had Grace Period activated ("Grace Activated"), written to the
// player's profile row with the time. Part of the player's ledger, only when the Worker setting PROFILE_BONUS_DATES is "on".
// It is a write of its own, after the claim: a missing column or an answer that does not come can never stop a claim, and
// Total Claim, the counters and Last Claim Date know nothing of it.
//
// What counts comes from what the player has, not from the row: for every case the claims are kept here for good, so an undo
// finds the claim before it without Lark and without the old rows of any table. The newest claim that is still open is the date.
//
// Storage:
//   bd:<case record id> -> { log, off, hand, handAt, act, actOff, moved, known }
//        log     { bonus: time }, claims of the claim log, also the undone ones; off: the last undo. Open = later than `off`
//        hand    { bonus: time }, Claim Secret ticked on the case with this inquiry. Only used when the log has no open claim of
//                that bonus on the case. handAt: the save this was last read from, so a late repeat of an older one changes nothing
//        act, actOff  Grace Period activated, and the last undo of it
//        moved   the case went to another player (another brand)
//        known   the hub knows whose case this is
//   dates -> { dirty: [column], nextAt, hold, tries, since, told, sent: { column: [time] }, noRow, looked }
//        hold    the script is writing this row right now: nothing else is written before then
//        sent    what was written last: only a date of the app may be replaced by an older one or emptied
import { bonusesIn, dateColumn, GRACE_ACTIVATED, sameTime, timeIn } from "../../functions/_lib/player-profile.js";

export const LOG_WAIT_MS = 5_000; // after a claim: its own write to the row goes first
export const HAND_WAIT_MS = 60_000; // after a ticked case: the claim log's line has the exact time and is nearly always a moment away
export const FILL_HOLD_MS = 3 * 60_000; // the script writes the rows of 50 players together: until then the player's own write waits
const UNDO_SKEW_MS = 5 * 60_000; // an undo has the time of the agent's PC, a saved case the time of the server
const RETRY_MS = [10_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000], RETRY_LATER_MS = 60 * 60_000, LISTED_AFTER = 5;
const DAY_MS = 86_400_000, LOOK_DAYS = 30, SENT_KEPT = 5;
const PREFIX = "bd:";
const refused = (error) => Number.isFinite(error?.code) && error.code > 0 && error.retryable !== true;
const isMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
const time = (value) => (Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0);
const TABLES = { TC: "Player Profile - TC", ZYRA: "Player Profile - ZYRA" };

// What is still claimed on one case: bonus -> { at, by }.
export function openOn(entry) {
  const open = new Map();
  if (!entry || entry.moved) return open;
  for (const [bonus, at] of Object.entries(entry.log || {})) if (at > (entry.off || 0)) open.set(bonus, { at, by: "log" });
  for (const [bonus, at] of Object.entries(entry.hand || {})) if (!open.has(bonus)) open.set(bonus, { at, by: "hand" });
  if (entry.act > (entry.actOff || 0)) open.set(GRACE_ACTIVATED, { at: entry.act, by: "log" });
  return open;
}
// The newest one of each bonus over all cases.
export function newest(cases) {
  const last = new Map();
  for (const [caseId, entry] of cases) for (const [bonus, one] of openOn(entry)) if (one.at > (last.get(bonus)?.at || 0)) last.set(bonus, { ...one, caseId });
  return last;
}
// Claims from the script into what is known here: what the app itself heard about a case is never replaced by it.
export function merged(entry = {}, { log = {}, hand = null, act = 0 }) {
  const next = { ...entry, log: { ...entry.log } };
  for (const [bonus, at] of Object.entries(log)) if (time(at) > (next.log[bonus] || 0)) next.log[bonus] = time(at);
  if (hand && entry.handAt === undefined) next.hand = Object.fromEntries(Object.entries(hand).filter(([, at]) => time(at)));
  if (time(act) && !entry.act && !entry.actOff) next.act = time(act);
  return next;
}

export class BonusDates {
  constructor(ledger) { this.ledger = ledger; this.cases = new Map(); this.state = {}; }
  async load() {
    const { storage } = this.ledger;
    for (const [key, entry] of await storage.list({ prefix: PREFIX })) this.cases.set(key.slice(PREFIX.length), entry);
    this.state = { dirty: [], nextAt: null, tries: 0, sent: {}, ...(await storage.get("dates")) };
  }
  now() { return this.ledger.now(); }
  // The cases and what has to be written go into the storage in one step.
  async keep(entries, change = {}) {
    for (const [caseId, entry] of entries) this.cases.set(caseId, entry);
    this.state = { ...this.state, ...change };
    const all = Object.entries({ dates: this.state, ...Object.fromEntries([...entries].map(([caseId, entry]) => [`${PREFIX}${caseId}`, entry])) });
    for (let i = 0; i < all.length; i += 100) await this.ledger.storage.put(Object.fromEntries(all.slice(i, i + 100)));
  }
  // New facts about cases. The columns whose date is another one now have to be written.
  change(entries, waitMs) {
    const before = newest(this.cases), after = newest(new Map([...this.cases, ...entries])), dirty = new Set(this.state.dirty);
    for (const bonus of new Set([...before.keys(), ...after.keys()])) if ((before.get(bonus)?.at || 0) !== (after.get(bonus)?.at || 0)) dirty.add(dateColumn(bonus));
    const more = dirty.size > this.state.dirty.length, nextAt = this.now() + waitMs;
    return this.keep(entries, !dirty.size ? {} : { dirty: [...dirty], since: this.state.dirty.length ? this.state.since : this.now(), ...(more ? { tries: 0, noRow: false, looked: 0 } : {}),
      nextAt: this.state.nextAt && !this.state.tries ? Math.min(this.state.nextAt, nextAt) : more || !this.state.nextAt ? nextAt : this.state.nextAt });
  }

  // ---- what happens ----
  // From the claim log: a claim, an undo (it takes back everything on the case, like the claim log does), Grace Period activated.
  async event({ caseId, kind, inquiry, at: when }) {
    const at = time(when), entry = this.cases.get(caseId) || {}, next = { ...entry };
    if (!at) return {};
    if (kind === "claim") {
      const [bonus] = bonusesIn(inquiry);
      if (!bonus || at <= (entry.log?.[bonus] || 0)) return {};
      next.log = { ...entry.log, [bonus]: at };
    } else if (kind === "undo" || kind === "deactivate") {
      if (at <= (kind === "undo" ? entry.off || 0 : entry.actOff || 0)) return {}; // the same undo again
      next.off = Math.max(entry.off || 0, at);
      if (entry.hand && entry.handAt <= at + UNDO_SKEW_MS) next.hand = {};
      if (kind === "deactivate") next.actOff = at;
    } else if (kind === "activate") {
      if (at <= (entry.act || 0)) return {};
      next.act = at;
    } else return {};
    await this.change(new Map([[caseId, next]]), LOG_WAIT_MS);
    return {};
  }
  // A case was saved. now / was: its bonuses while Claim Secret is ticked, after and before this save.
  async saved({ caseId, now = [], was = [], at: when, createdAt }) {
    const at = time(when), entry = this.cases.get(caseId), names = bonusesIn(now), before = bonusesIn(was);
    if (!at || (!names.length && !before.length && !entry) || at <= (entry?.handAt || 0)) return {};
    // Ticked already before this was switched on: the time of the case, never the time of a later change to it.
    const timeOf = (bonus) => entry?.hand?.[bonus] || (before.includes(bonus) && !entry?.off ? time(createdAt) : at);
    const hand = Object.fromEntries(names.map((bonus) => [bonus, timeOf(bonus)]).filter(([, value]) => value));
    await this.change(new Map([[caseId, { ...entry, moved: undefined, hand, handAt: at }]]), HAND_WAIT_MS);
    return {};
  }
  // The case belongs to another player now (another brand was chosen): here it counts no more, there it does.
  async out({ caseId }) {
    const entry = this.cases.get(caseId);
    if (!entry) return { entry: null };
    if (!entry.moved) await this.change(new Map([[caseId, { ...entry, moved: true }]]), HAND_WAIT_MS);
    return { entry: { ...entry, moved: undefined, known: undefined } };
  }
  async take({ caseId, entry }) {
    const mine = this.cases.get(caseId);
    if (!entry || (mine && !mine.moved)) return {};
    await this.change(new Map([[caseId, { ...entry }]]), HAND_WAIT_MS);
    return {};
  }

  // ---- the work, always in the player's line ----
  due() { const { dirty, nextAt, noRow, hold } = this.state; return dirty.length > 0 && !(hold > this.now()) && ((!!nextAt && nextAt <= this.now()) || (!!noRow && !!this.ledger.row)); }
  get nextAt() { const { dirty, nextAt, hold } = this.state; return dirty.length && nextAt ? Math.max(nextAt, hold || 0) : null; }
  // What to write into these columns: a time, or null for an empty cell. A newer date that is not from the app stays.
  wanted(columns, fields) {
    const last = new Map([...newest(this.cases)].map(([bonus, one]) => [dateColumn(bonus), one.at])), write = {};
    let left = 0;
    for (const column of columns) {
      const value = last.get(column) || 0, cell = timeIn(fields[column]);
      if (sameTime(cell, value)) continue;
      if (cell > value && !(this.state.sent[column] || []).some((sent) => sameTime(sent, cell))) { left += 1; continue; }
      write[column] = value || null;
    }
    return { write, left };
  }
  async row() {
    const { ledger } = this, copied = await ledger.hub.find(ledger.player);
    if (copied?.several) throw new Error("two rows");
    // The copy on this server is enough: whatever the app writes is in it. So a claim costs one more call to Lark, not two.
    if (copied?.recordId && (!ledger.row || ledger.row.recordId === copied.recordId)) return copied;
    if (ledger.row) return ledger.currentRow();
    if (this.state.looked) return null;
    await this.keep([], { looked: 1 });
    return ledger.findRow();
  }
  async work() {
    if (!this.due()) return this.tellCases();
    try {
      const row = await this.row();
      if (!row) await this.wait();
      else await this.write(row);
    } catch (error) { await this.failed(error); }
    await this.tellCases();
  }
  // A player without a profile row: the dates wait here until there is one. Lark is asked once, then only the copy, once a day.
  async wait() {
    const looked = (this.state.looked || 0) + 1;
    await this.keep([], { noRow: true, looked, tries: 0, nextAt: looked <= LOOK_DAYS ? this.now() + DAY_MS : null });
  }
  async write(row) {
    const { ledger } = this, columns = [...this.state.dirty], { write } = this.wanted(columns, row.fields || {}), names = Object.keys(write), done = {}, failures = [];
    if (names.length) {
      // Written down before it is sent: after an unclear answer the date in the row is still known as the app's own.
      await this.keep([], { sent: this.withSent(write) });
      try { await ledger.lark.update(ledger.player, row.recordId, write); Object.assign(done, write); }
      catch (error) {
        if (isMissing(error)) { await ledger.currentRow(); throw error; } // the row was removed in Lark: another one is looked for
        if (!refused(error)) throw error;
        // Lark said no, perhaps because of one column: the others are written without it.
        if (names.length === 1) failures.push([names[0], error]);
        else for (const name of names) {
          try { await ledger.lark.update(ledger.player, row.recordId, { [name]: write[name] }); done[name] = write[name]; }
          catch (one) { if (!refused(one)) throw one; failures.push([name, one]); }
        }
      }
      if (Object.keys(done).length) await ledger.copy(row, done);
    }
    // Claimed or undone again while this was written: that is written next.
    const again = Object.keys(this.wanted(columns, { ...row.fields, ...done }).write), dirty = [...new Set([...again, ...this.state.dirty.filter((column) => !columns.includes(column))])];
    if (failures.length) { await this.keep([], { dirty, noRow: false }); throw Object.assign(new Error("refused"), { columns: failures.map(([name]) => name) }); }
    await this.keep([], { dirty, noRow: false, looked: 0, tries: 0, nextAt: dirty.length ? this.now() + LOG_WAIT_MS : null, since: dirty.length ? this.state.since : null });
    if (this.state.told) { await ledger.hub.clear(this.id()); await this.keep([], { told: false }); }
  }
  withSent(write) {
    const sent = { ...this.state.sent };
    for (const [column, value] of Object.entries(write)) if (value) sent[column] = [...(sent[column] || []).filter((one) => one !== value), value].slice(-SENT_KEPT);
    return sent;
  }
  id() { return `date:${this.ledger.player.key}`; }
  async failed(error) {
    const tries = (this.state.tries || 0) + 1, { player } = this.ledger;
    await this.keep([], { tries, nextAt: this.now() + (RETRY_MS[tries - 1] ?? RETRY_LATER_MS) });
    console.warn("Bonus date not written yet", JSON.stringify({ try: tries, columns: this.state.dirty.length, refused: !!error?.columns }));
    if (!error?.columns && tries < LISTED_AFTER) return;
    const message = error?.columns
      ? `Not written: ${error.columns.join(", ")}. Is there a column with this name in "${TABLES[player.group]}", of the type date? The claim itself is saved. It is tried again every hour.`
      : `The date of a claim could not be written to the player's row (${this.state.dirty.join(", ")}) after ${tries} tries. The claim itself is saved. It is tried again every hour.`;
    const told = await this.ledger.hub.report({ id: this.id(), kind: "dates", caseId: "", player, since: this.state.since || this.now(), code: "dates", message });
    await this.keep([], { told: told !== false });
  }
  async retry() {
    if (!this.state.dirty.length) { await this.ledger.hub.clear(this.id()); return {}; }
    await this.keep([], { nextAt: this.now(), looked: 0 });
    await this.ledger.run();
    return { problem: this.state.dirty.length ? "The date could not be written. It is tried again every hour." : "" };
  }
  // The hub remembers whose case it is, so the daily check does not need the row in Customer Approaching.
  async tellCases() {
    const cases = [...this.cases].filter(([, entry]) => !entry.known && !entry.moved);
    if (!cases.length || !this.ledger.hub.knowCases) return;
    try { await this.ledger.hub.knowCases(this.ledger.player, cases.map(([caseId]) => caseId)); } catch (_) { return; } // with the next change
    const latest = cases.map(([caseId]) => [caseId, this.cases.get(caseId)]).filter(([, entry]) => !entry.moved);
    await this.keep(new Map(latest.map(([caseId, entry]) => [caseId, { ...entry, known: true }])));
  }

  // ---- for the script and the daily check ----
  // cases: [{ caseId, log, hand, act }]. check: only says what would be written. Else the claims are kept, and the answer has the
  // cells for the script to write; `filled` tells how that went. Never an older date over a newer one.
  async fill({ cases, check = false }) {
    const copied = await this.ledger.hub.find(this.ledger.player), row = copied?.recordId ? copied : null, columns = new Set(this.state.dirty), kept = this.cases;
    const entries = new Map(cases.map(({ caseId, ...more }) => [caseId, merged(kept.get(caseId), more)]));
    for (const entry of entries.values()) for (const bonus of openOn(entry).keys()) columns.add(dateColumn(bonus));
    this.cases = new Map([...kept, ...entries]);
    const { write, left } = this.wanted([...columns], row?.fields || {});
    this.cases = kept;
    if (check) return { row: !!row, several: !!copied?.several, columns: Object.keys(write), left };
    const dirty = [...new Set([...this.state.dirty, ...Object.keys(write)])];
    const changed = new Map([...entries].filter(([caseId, entry]) => JSON.stringify(entry) !== JSON.stringify(kept.get(caseId))));
    if (changed.size || dirty.length !== this.state.dirty.length) await this.keep(changed, { dirty, since: dirty.length ? this.state.since || this.now() : null, ...(row ? { sent: this.withSent(write) } : {}),
      ...(!dirty.length ? {} : row ? { nextAt: this.now(), hold: this.now() + FILL_HOLD_MS, tries: 0 } : { noRow: true, looked: LOOK_DAYS + 1, nextAt: null }) }); // the daily check wakes these
    await this.tellCases();
    return { row: !!row, several: !!copied?.several, columns: Object.keys(write), left, ...(row ? { recordId: row.recordId, fields: write } : {}) };
  }
  async filled({ ok, recordId, fields }) {
    const copied = await this.ledger.hub.find(this.ledger.player);
    if (ok && copied?.recordId === recordId) {
      await this.ledger.copy(copied, fields);
      const again = Object.keys(this.wanted([...new Set([...this.state.dirty, ...Object.keys(fields)])], { ...copied.fields, ...fields }).write);
      await this.keep([], { dirty: again, hold: 0, nextAt: again.length ? this.now() : null, since: again.length ? this.state.since || this.now() : null });
    } else await this.keep([], { hold: 0, nextAt: this.state.dirty.length ? this.now() : null });
    return {};
  }
  // What this player's dates should be, and if something still waits to be written.
  async look({ wake = false } = {}) {
    if (wake && this.state.dirty.length && this.state.noRow) await this.keep([], { nextAt: this.now(), looked: 1 });
    return { pending: this.state.dirty.length > 0, dates: Object.fromEntries(newest(this.cases)) };
  }
}
