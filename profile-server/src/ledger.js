// One player's claims. Cloudflare runs one of these per player (Brand + Username), and everything that touches Lark waits
// its turn in `line`, so two claims at the same moment are written one after the other and both count.
//
// Storage:
//   row                -> { recordId, ours, startAt, startEnd }: the player's profile row; ours = added by the app
//   start              -> { cents, wallet, inPnl, name, username, at, end, epoch }: the starting total of a player without a row, read from P&L BEFORE the
//                         new claim was saved. Every retry uses this number.
//   write              -> the write that is on its way to Lark. It holds final totals, never "add 18": after an unclear answer the
//                         row is read again, and the totals say whether the write arrived.
//   case:<record id>   -> one claim: { state, cents, counter, counted, at, want?, tries?, nextAt?, since?, problem? }
//        state: new (seen, nothing applied) | unknown (an old claim nobody saved here) | applied | base (in the starting total)
//               | undone.   `want` is the change still to be written: while it is there the claim is pending.
//   bd:<record id>, dates -> the date of the last claim of each bonus (bonus-dates.js), only with PROFILE_BONUS_DATES "on"
import { checkWritable, centsIn, COUNTERS, numberIn, PF, startOfRow, toRm } from "../../functions/_lib/player-profile.js";
import { malaysiaMidnight } from "../../functions/_lib/lark.js";
import { BonusDates } from "./bonus-dates.js";

export const RETRY_MS = [10_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
// After that every hour, for as long as it takes: P&L's "Left Secret Wallet" only knows the claims that are in the profile.
export const RETRY_LATER_MS = 60 * 60_000;
export const KEEP_MS = 120 * 86_400_000;
const LISTED_AFTER = 5; // failed tries
const DUPLICATE_CHECK_MS = 60_000;
const SAFETY_MS = 45_000;
const BEING_SAVED_MS = 10 * 60_000;

// Something an admin has to look at: it is not tried again by itself.
class Problem extends Error { constructor(code, message) { super(message); this.code = code; this.problem = true; } }
const PROBLEMS = {
  old: "This claim is from before the start time and was not saved as already applied. Nothing was changed in the profile.",
  start: "The starting total could not be read before the claim was saved. Add the player's row with a total that includes this claim, then press Retry.",
  time: "It is not clear if the starting total already includes this claim.",
  duplicate: "There are 2 or more rows for this player.",
  limit: "The change would put Total Claim above 0 or a counter below 0.",
  value: "The claim amount is below 0.",
  changed: "Somebody changed the row while this claim was being written.",
  gone: "The player's row is no longer in the table.",
  unreadable: "A number on the profile row or in P&L could not be read.",
};
const problem = (code) => new Problem(code, PROBLEMS[code]);
// Can a total (0 or below) have this claim in it? A total of -10 cannot have a claim of 18. P&L's "Left Secret Wallet" is first
// counted from the cases and later from the profile, where a player without a row has 0: this is right for both.
const canHave = (total, cents) => total <= -cents;
const holds = (entry) => entry?.state === "applied" || entry?.state === "base";
const missing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
// Lark said no: the write did not happen. Everything else is unclear (no answer, a timeout, a busy server).
const refused = (error) => Number.isFinite(error?.code) && error.code > 0 && error.retryable !== true;

export class PlayerLedger {
  constructor({ storage, lark, hub, now = () => Date.now(), background = (promise) => { promise.catch(() => {}); }, bonusDates = false }) {
    Object.assign(this, { storage, lark, hub, now, background });
    this.dates = bonusDates ? new BonusDates(this) : null;
    this.line = Promise.resolve();
    this.cases = new Map();
    this.ready = null;
  }
  load() {
    this.ready ||= (async () => {
      for (const [key, entry] of await this.storage.list({ prefix: "case:" })) this.cases.set(key.slice(5), entry);
      const kept = await this.storage.get(["row", "start", "write", "player", "checkAt"]);
      this.row = kept.get("row") || null; this.start = kept.get("start") || null; this.write = kept.get("write") || null;
      this.player = kept.get("player") || null; this.checkAt = kept.get("checkAt") || 0;
      await this.dates?.load();
    })().catch((error) => { this.ready = null; throw error; });
    return this.ready;
  }
  inLine(job) {
    const turn = this.line.then(job);
    this.line = turn.catch(() => {});
    return turn;
  }
  async keep(changes) {
    for (const [key, value] of Object.entries(changes)) {
      if (key.startsWith("case:")) this.cases.set(key.slice(5), value); else this[key] = value;
    }
    const kept = Object.entries(changes).filter(([, value]) => value !== null);
    for (let i = 0; i < kept.length; i += 100) await this.storage.put(Object.fromEntries(kept.slice(i, i + 100)));
    const gone = Object.keys(changes).filter((key) => changes[key] === null);
    if (gone.length) await this.storage.delete(gone);
  }
  async know(player) { await this.load(); if (!this.player) await this.keep({ player }); }

  // ---- finding the row ----
  async findRow() {
    const { row, several } = await this.lark.find(this.player);
    if (several) throw problem("duplicate");
    if (row) { await this.keep({ row: { recordId: row.recordId, ours: false, startAt: startOfRow(row.createdAt) } }); return row; }
    // Lark's search can miss a name written with other capital letters or spaces: the copy on this server is asked too.
    const copied = await this.hub.find(this.player);
    if (copied?.several) throw problem("duplicate");
    if (!copied?.recordId) return null;
    const read = await this.lark.get(this.player, copied.recordId).catch((error) => { if (missing(error)) return null; throw error; });
    if (!read) return null;
    await this.keep({ row: { recordId: copied.recordId, ours: false, startAt: startOfRow(copied.createdAt) } });
    return { recordId: copied.recordId, createdAt: copied.createdAt, fields: read };
  }
  async currentRow() {
    if (!this.row) return this.findRow();
    // The nightly copy saw two rows for this player. Lark is asked again, because an admin may have removed one.
    if ((await this.hub.find(this.player))?.several) {
      const { row, several } = await this.lark.find(this.player);
      if (several) throw problem("duplicate");
      if (row) await this.hub.only(this.player, row.recordId);
      if (row && row.recordId !== this.row.recordId) await this.keep({ row: { recordId: row.recordId, ours: false, startAt: startOfRow(row.createdAt) } });
    }
    try { return { recordId: this.row.recordId, fields: await this.lark.get(this.player, this.row.recordId) }; }
    catch (error) { if (!missing(error)) throw error; }
    // The row was removed in Lark. A new one is only looked for; adding one with a guessed total is up to an admin.
    const was = this.row;
    await this.keep({ row: null });
    const found = await this.findRow();
    if (!found) { await this.keep({ row: was }); throw problem("gone"); }
    return found;
  }

  // The starting total, read once and kept. A write switch that was OFF in between makes it out of date (epoch).
  async needStart(epoch) {
    if (this.start && this.start.epoch === epoch) return this.start;
    const at = this.now();
    const read = await this.lark.startTotal(this.player);
    // Read somewhere between `at` and `end`: a claim saved in between may or may not be in it.
    const { found, cents = 0, wallet = 0, name = "", username = "" } = read;
    await this.keep({ start: { cents, wallet, inPnl: found, name, username, at, end: this.now(), epoch } });
    return this.start;
  }

  // ---- called by the widget's server ----
  // Just before a NEW claim is saved in Customer Approaching: the case is noted, and a player without a row gets the starting total.
  async prepare({ player, caseId }) {
    await this.know(player);
    const { write, epoch } = await this.hub.switches();
    if (!write) return { off: true };
    if (!this.cases.has(caseId)) await this.keep({ [`case:${caseId}`]: { state: "new", at: 0, changedAt: this.now() } });
    if (!this.row) await this.inLine(async () => { if (!this.row && !(await this.findRow())) await this.needStart(epoch); });
    return {};
  }

  // A case was saved. `after` is its claim now (null = none), `before` its claim just before the save.
  // from..until: the claim was saved somewhere in this time. `at` puts the reports of one case in order. `topup`: read from the
  // Customer Approaching table by the top-up instead of reported by a save.
  async event({ player, ...report }) { return this.events({ player, reports: [report] }); }
  async events({ player, reports }) {
    await this.know(player);
    if (!(await this.hub.switches()).write) return { off: true };
    const changes = {};
    for (const report of reports) {
      const entry = this.accepts(report);
      if (!entry) continue;
      const { after = null, createdAt = 0, table = "", at, topup = false } = report;
      const claimAt = report.claimAt || report.until;
      // Changed again before it was written: it was still first claimed at the earlier time.
      const first = entry.want && !holds(entry) && entry.want.after ? entry.want : null;
      const want = { after, createdAt, table, at, from: first ? Math.min(first.from, report.from) : report.from, until: report.until, claimAt: first ? first.claimAt : claimAt, topup };
      changes[`case:${report.caseId}`] = { ...entry, want, tries: 0, nextAt: this.now(), since: entry.want ? entry.since : this.now(), problem: null, changedAt: this.now() };
    }
    if (!Object.keys(changes).length) return {};
    await this.keep(changes);
    await this.storage.setAlarm(this.now() + SAFETY_MS);
    this.background(this.run());
    return { pending: Object.keys(changes).length };
  }
  accepts({ caseId, before = null, after = null, at, topup = false }) {
    const entry = this.cases.get(caseId);
    if (!entry) return !after && (topup || !before) ? null : { state: before ? "unknown" : "new", at: 0 };
    if (at < (entry.want?.at ?? entry.at)) return null; // a late repeat of an older save
    if (!topup) return entry;
    // The top-up knows that this claim is from after the start. A claim that is being saved right now is left alone.
    if (entry.state === "unknown") return { ...entry, state: "new", want: undefined };
    return entry.want || (entry.state === "new" && this.now() - entry.changedAt < BEING_SAVED_MS) ? null : entry;
  }

  // An old claim, already in the starting total. Nothing is written, and what is known already stays as it is.
  async seed({ player, claims }) {
    await this.know(player);
    let saved = 0;
    const changes = {};
    for (const { caseId, cents, counter, at } of claims) {
      if (this.cases.has(caseId)) continue;
      changes[`case:${caseId}`] = { state: "base", cents, counter, at, changedAt: this.now() };
      saved++;
    }
    if (saved) { await this.keep(changes); await this.plan(); }
    return { saved, known: claims.length - saved };
  }
  async known({ caseIds }) {
    await this.load();
    return Object.fromEntries(caseIds.filter((id) => this.cases.has(id)).map((id) => {
      const { state, cents = 0, counter = "", want } = this.cases.get(id);
      return [id, { state, cents, counter, pending: !!want }];
    }));
  }

  // ---- the date of the last claim of each bonus (bonus-dates.js) ----
  // event: from the claim log; saved: a case was saved; out, take: a case that moved to another brand.
  async date({ player, what, ...input }) {
    if (!this.dates || !(await this.hub.switches()).write) return { off: true };
    await this.know(player);
    const answer = await this.dates[what](input);
    await this.plan();
    return answer;
  }
  // fill, filled, look: for the script and the daily check. In the player's line, so no claim is written in between.
  async dateLook({ player, what, ...input }) {
    if (!this.dates) return { off: true };
    await this.know(player);
    const answer = await this.inLine(() => this.dates[what](input));
    if (!input.check) await this.plan((await this.hub.switches()).write);
    return answer;
  }
  async retryDates() { await this.load(); return this.dates ? this.dates.retry() : {}; }

  // An agent corrected the name. The only other thing that may add a row.
  async name({ player, name }) {
    await this.know(player);
    return this.inLine(async () => {
      const { epoch } = await this.hub.switches();
      if (this.write) await this.settleWrite();
      const row = await this.currentRow();
      if (row) {
        await this.lark.update(this.player, row.recordId, checkWritable({ [PF.name]: name }));
        await this.copy(row, { [PF.name]: name });
        return { name };
      }
      if (await this.addRow({ start: await this.needStart(epoch), name, next: {} })) return { name };
      const added = await this.currentRow(); // the Google script was faster
      await this.lark.update(this.player, added.recordId, checkWritable({ [PF.name]: name }));
      await this.copy(added, { [PF.name]: name });
      return { name };
    });
  }

  // ---- the admin page ----
  async retry({ caseId }) {
    await this.load();
    const entry = this.cases.get(caseId);
    if (!entry?.want) { await this.checkDuplicates(); return {}; }
    await this.keep({ [`case:${caseId}`]: { ...entry, tries: 0, nextAt: this.now(), problem: null } });
    await this.run();
    if (!this.cases.get(caseId)?.want) await this.wakeOthers();
    return { problem: this.cases.get(caseId)?.problem?.message || "" };
  }
  // The admin corrected the row by hand: the claim is taken over as it is now, and nothing is written.
  async accept({ caseId }) {
    await this.load();
    await this.inLine(async () => {
      const entry = this.cases.get(caseId);
      if (!entry?.want) return;
      const { after, at } = entry.want;
      await this.keep({
        [`case:${caseId}`]: this.entryFor({ ...entry, told: undefined }, after, at, !!after?.counter),
        ...(this.write?.caseId === caseId ? { write: null } : {}),
      });
      await this.hub.clear(caseId);
    });
    await this.wakeOthers();
    return {};
  }
  // Claims of this player that had to wait for the one that was just solved.
  async wakeOthers() {
    const changes = {};
    for (const [caseId, entry] of this.cases) if (entry.want && (entry.problem?.code === "waiting" || entry.behind)) changes[`case:${caseId}`] = { ...entry, tries: 0, nextAt: this.now(), problem: null };
    await this.keep(changes);
    await this.run();
  }

  // ---- the work ----
  run() { return this.inLine(() => this.work()); }
  async work() {
    await this.load();
    const switches = await this.hub.switches();
    // OFF: what is pending waits, untouched. Turning the switch ON again wakes this player.
    if (switches.write) {
      const due = [...this.cases].filter(([, entry]) => entry.want && entry.nextAt && entry.nextAt <= this.now()).sort((a, b) => a[1].want.at - b[1].want.at).map(([caseId]) => caseId);
      // A write without a clear answer comes first: nothing else may be written before it is settled.
      const open = due.length && this.write?.caseId;
      if (open && this.cases.get(open)?.want && this.cases.get(open).nextAt) due.unshift(open);
      for (const caseId of new Set(due)) await this.tryCase(caseId, switches.epoch);
      if (this.checkAt && this.checkAt <= this.now()) await this.checkDuplicates().catch(() => {});
      if (this.dates) await this.dates.work().catch((error) => console.warn("Bonus dates", String(error?.message || error).slice(0, 120)));
    } else {
      for (const [caseId, entry] of this.cases) if (entry.want && !entry.told) { await this.tell(caseId, entry, null); await this.keep({ [`case:${caseId}`]: { ...this.cases.get(caseId), told: true } }); }
    }
    await this.plan(switches.write);
  }
  tell(caseId, entry, listed) {
    return this.hub.report({ id: caseId, caseId, player: this.player, since: entry.since, ...(listed || { code: "pending", message: "Waiting to be written to the profile." }) });
  }
  async tryCase(caseId, epoch) {
    try {
      if (this.write) await this.settleWrite();
      if (this.cases.get(caseId)?.want) await this.apply(caseId, epoch); // settleWrite may have finished it
      await this.untell(caseId);
    } catch (error) {
      const entry = this.cases.get(caseId);
      const tries = (entry.tries || 0) + 1;
      const waits = !!this.write && this.write.caseId !== caseId; // another write of this player is not settled
      const listed = error?.problem && !waits ? { code: error.code, message: error.message }
        : waits && tries >= LISTED_AFTER ? { code: "waiting", message: "Another claim of this player has to be solved first." }
        : tries >= LISTED_AFTER ? { code: "failed", message: `Lark did not take the change after ${tries} tries. It is tried again every hour.` } : null;
      const wait = error?.problem && !waits ? null : RETRY_MS[tries - 1] ?? RETRY_LATER_MS;
      const told = await this.tell(caseId, entry, listed);
      // The list on the admin page must have it: when it could not be told, the next try tells it again.
      const nextAt = wait ? this.now() + wait : told ? null : this.now() + RETRY_MS[2];
      const latest = this.cases.get(caseId);
      // Changed again meanwhile: that change has its own turn.
      await this.keep({ [`case:${caseId}`]: latest.want === entry.want ? { ...entry, tries, nextAt, problem: listed, behind: waits, told: true } : { ...latest, told: true } });
      console.warn("Profile not written yet", JSON.stringify({ case: caseId, try: tries, reason: listed?.code || "lark" }));
    }
  }

  async untell(caseId) {
    const entry = this.cases.get(caseId);
    if (!entry?.told || entry.want) return;
    await this.hub.clear(caseId);
    await this.keep({ [`case:${caseId}`]: { ...this.cases.get(caseId), told: undefined } });
  }

  // The claim as it is kept once `after` counts.
  entryFor(entry, after, at, counted) {
    return after
      ? { state: entry.state === "base" ? "base" : "applied", cents: after.cents, counter: after.counter, counted, at, changedAt: this.now(), told: entry.told }
      : { state: "undone", cents: 0, counter: "", counted: false, at, changedAt: this.now(), told: entry.told };
  }

  async apply(caseId, epoch) {
    const entry = this.cases.get(caseId);
    const { after, at, from, until, claimAt, topup } = entry.want;
    const settle = (counted, state = entry.state, more = {}) => {
      const settled = this.entryFor({ ...entry, state }, after, at, counted);
      return this.keep({ [`case:${caseId}`]: this.withNewer(caseId, settled, at), ...more });
    };
    if (after && !(after.cents >= 0)) throw problem("value");

    // Nothing changed since it was applied, or there was never anything: a repeat, a refresh, a second tab.
    if (holds(entry) && after && entry.cents === after.cents && entry.counter === after.counter) return settle(entry.counted);
    if (!holds(entry) && !after && entry.state !== "unknown") return settle(false);

    let row;
    try { row = await this.currentRow(); }
    catch (error) { if (error?.message?.startsWith("A number")) throw problem("unreadable"); throw error; }

    if (!row) {
      if (entry.state === "unknown") throw problem("old");
      if (entry.state === "applied") throw problem("gone");
      if (entry.state === "base") {
        // An old claim of a player without a row. P&L follows Customer Approaching by itself; only a starting total that was
        // already read has to follow too.
        const behind = this.start?.inPnl && canHave(this.start.cents, entry.cents) && !this.includes(this.start, from, until);
        return settle(undefined, "base", behind ? { start: { ...this.start, cents: this.start.cents + entry.cents - (after?.cents || 0) } } : {});
      }
      if (!topup && !(this.start?.epoch === epoch)) {
        // P&L was not read before the claim. Read now, a total that cannot have the claim in it is still a good start.
        const late = await this.lark.startTotal(this.player);
        if (late.found && after.cents > 0 && canHave(late.cents, after.cents)) throw problem("start");
      }
      const start = await this.needStart(epoch);
      const cents = start.inPnl && canHave(start.cents, after.cents) && this.includes(start, from, until) ? 0 : after.cents;
      const next = { [`case:${caseId}`]: this.entryFor({ ...entry, state: "applied" }, after, at, !!after.counter) };
      if (await this.addRow({ start, name: start.name, minus: cents, counter: after.counter, claimAt, caseId, next, wantAt: at })) return;
      return this.apply(caseId, epoch); // the Google script added the row a moment ago
    }

    const ours = this.row.ours;
    let included = false;
    if (entry.state === "unknown") {
      // A claim that was there before anybody saved it here. Made on a case newer than the start: it is not in the total yet.
      const createdAt = entry.want.createdAt || (entry.want.table && await this.lark.caseCreatedAt(entry.want.table, caseId)) || 0;
      if (!(createdAt > (this.row.startEnd || this.row.startAt))) throw problem("old");
      if (!after) return settle(false);
    } else if (!holds(entry)) {
      // The total the row began with: read from P&L for a row the app added; for the others what is there now, without what the app added.
      const began = ours ? (this.start?.inPnl ? this.start.cents : 1) : this.totalOf(row) + [...this.cases.values()].reduce((sum, item) => sum + (item.state === "applied" ? item.cents : 0), 0);
      included = canHave(began, after.cents) && this.includes({ at: this.row.startAt, end: this.row.startEnd || this.row.startAt }, from, until);
      // A row the Google script added after this claim: its totals and its counters have the claim already.
      if (included && !ours) return settle(undefined, "base");
    } else if (entry.state === "base" && ours && !(this.start?.inPnl && (this.start.cents < 0 || entry.cents === 0))) {
      throw problem("old"); // the total started without this old claim
    }

    const wasCounted = holds(entry) && !!entry.counter && (entry.counted ?? !ours);
    const leaveUncounted = entry.state === "base" && ours && entry.counted !== true;
    const counted = !!after?.counter && !leaveUncounted;
    const money = included ? 0 : (holds(entry) ? entry.cents : 0) - (after?.cents || 0);
    const steps = new Map();
    if (wasCounted) steps.set(entry.counter, -1);
    if (counted) steps.set(after.counter, (steps.get(after.counter) || 0) + 1);
    const next = { [`case:${caseId}`]: this.entryFor(entry, after, at, counted) };

    let target, before;
    try {
      const f = row.fields;
      const total = centsIn(f[PF.total]) ?? 0;
      const newTotal = total + money;
      const counts = [[PF.count, Number(counted) - Number(wasCounted)], ...steps].filter(([, step]) => step).map(([name, step]) => [name, (numberIn(f[name]) ?? 0) + step]);
      if ((money && newTotal > 0) || counts.some(([, value]) => value < 0)) throw problem("limit");
      const current = centsIn(f[PF.current]);
      target = Object.fromEntries(counts);
      if (money) {
        target[PF.total] = toRm(newTotal);
        target[PF.balance] = toRm(current === null ? (centsIn(f[PF.balance]) ?? 0) + money : current + newTotal);
      }
      // Undoing or editing never moves the date; a new claim only moves it forward.
      const day = malaysiaMidnight(claimAt);
      if (after && !holds(entry) && day > malaysiaMidnight(numberIn(f[PF.lastClaim]) ?? 0)) target[PF.lastClaim] = day;
      before = Object.fromEntries(Object.keys(target).map((name) => [name, f[name] ?? null]));
    } catch (error) { throw error?.problem ? error : problem("unreadable"); }
    if (!Object.keys(target).length) return settle(counted);
    await this.keep({ write: { caseId, wantAt: at, recordId: row.recordId, createdAt: row.createdAt || 0, target: checkWritable(target), before, next } });
    await this.send(row);
  }

  totalOf(row) { try { return centsIn(row.fields[PF.total]) ?? 0; } catch (_) { throw problem("unreadable"); } }

  // The agent changed the case again while this was being written: that change is next.
  withNewer(caseId, settled, at) {
    const latest = this.cases.get(caseId);
    return latest?.want && latest.want.at > at ? { ...settled, want: latest.want, tries: 0, nextAt: this.now(), since: latest.since, problem: null } : settled;
  }

  // Is a claim that was saved between `from` and `until` part of a total that was read between `at` and `end`?
  includes({ at, end }, from, until) {
    if (from >= end) return false;
    if (until <= at) return true;
    throw problem("time");
  }

  async addRow({ start, name, minus = 0, counter = "", claimAt = 0, caseId = "", next, wantAt = 0 }) {
    const cents = start.cents - minus;
    if (cents > 0) throw problem("limit");
    // Checked again right before adding, so there is never a second row for one player.
    this.row = null;
    if (await this.findRow()) return false;
    // Total Claim starts from the number read before the claim, but the wallet can have changed since (a P&L sync): read now.
    const wallet = await this.walletNow(start);
    const target = {
      [PF.username]: start.username || this.player.username, [PF.brand]: this.player.brand, ...(name ? { [PF.name]: name } : {}),
      [PF.total]: toRm(cents), [PF.count]: counter ? 1 : 0, ...Object.fromEntries(COUNTERS.map((item) => [item, item === counter ? 1 : 0])),
      ...(claimAt ? { [PF.lastClaim]: malaysiaMidnight(claimAt) } : {}),
      // A player who is not in P&L has no Current SW. For the others Lark fills it in, and the next claim uses it.
      [PF.balance]: toRm(cents + wallet),
    };
    await this.keep({ write: { caseId, wantAt, create: true, startAt: start.at, startEnd: start.end, inPnl: start.inPnl, token: `${this.player.key}|${start.at}`, target: checkWritable(target, { newRow: true }), next } });
    await this.send(null);
    return true;
  }

  async walletNow({ inPnl }) { return inPnl ? (await this.lark.startTotal(this.player)).wallet || 0 : 0; }

  async send(row) {
    const { create, recordId, target, token } = this.write;
    let made = null;
    try {
      if (create) made = await this.lark.create(this.player, target, token);
      else await this.lark.update(this.player, recordId, target);
    } catch (error) {
      if (refused(error)) await this.keep({ write: null });
      throw error;
    }
    await this.finish(create ? { recordId: made.recordId, createdAt: made.createdAt || this.now(), fields: {} } : row);
  }
  // The write is in Lark: the claim counts from now on, in one step with forgetting the write.
  async finish(row) {
    const { create, next, target, caseId, wantAt, startAt, startEnd } = this.write;
    const changes = { ...next, write: null };
    // `told` is from now, not from when the write began: it may have come onto the problem list since.
    if (caseId) changes[`case:${caseId}`] = { ...this.withNewer(caseId, next[`case:${caseId}`], wantAt), told: this.cases.get(caseId)?.told };
    if (create) { changes.row = { recordId: row.recordId, ours: true, startAt, startEnd }; changes.checkAt = this.now() + DUPLICATE_CHECK_MS; }
    await this.keep(changes);
    await this.copy(row, target);
    if (caseId) await this.untell(caseId);
  }
  // A write without a clear answer: the row itself says whether it arrived. Never written again blindly.
  async settleWrite() {
    const { create, recordId, target, before } = this.write;
    const compared = [PF.total, PF.count, ...COUNTERS].filter((name) => name in target);
    const same = (fields, wanted) => compared.every((name) => (centsIn(fields?.[name]) ?? 0) === (centsIn(wanted[name]) ?? 0));
    if (create) {
      const { row, several } = await this.lark.find(this.player);
      if (several) throw problem("duplicate");
      // Not there: asked again with the same token, for which Lark never makes a second row.
      if (!row) {
        await this.keep({ write: { ...this.write, target: { ...target, [PF.balance]: toRm(centsIn(target[PF.total]) + await this.walletNow(this.write)) } } });
        return this.send(null);
      }
      if (same(row.fields, target)) return this.finish(row);
      // Somebody else's row (the Google script): start again from that one.
      await this.keep({ write: null, row: { recordId: row.recordId, ours: false, startAt: startOfRow(row.createdAt) } });
      return;
    }
    const fields = await this.lark.get(this.player, recordId).catch((error) => { if (missing(error)) throw problem("gone"); throw error; });
    const row = { recordId, createdAt: this.write.createdAt, fields };
    if (!compared.length) return this.send(row); // only a date: the same again does no harm
    if (same(fields, target)) return this.finish(row);
    if (same(fields, before)) { await this.keep({ write: null }); return; }
    throw problem("changed");
  }

  async copy(row, changes) {
    try { await this.hub.keepRow(this.player, { recordId: row.recordId, createdAt: row.createdAt || 0, fields: { ...row.fields, ...changes } }); } catch (_) { }
  }
  async checkDuplicates() {
    if (!this.player) return;
    const { several } = await this.lark.find(this.player);
    if (several) await this.hub.report({ id: `two:${this.player.key}`, caseId: "", player: this.player, since: this.now(), code: "duplicate", message: `${PROBLEMS.duplicate} Rows: ${several.map((row) => row.recordId).join(", ")}` });
    else await this.hub.clear(`two:${this.player.key}`);
    await this.keep({ checkAt: null });
  }

  // The next moment this player has something to do: a retry, the check for a second row, or forgetting old claims.
  async plan(on = true) {
    const old = this.now() - KEEP_MS;
    const forget = [...this.cases].filter(([, entry]) => !entry.want && entry.changedAt < old).map(([id]) => id);
    for (const id of forget) this.cases.delete(id);
    for (let i = 0; i < forget.length; i += 100) await this.storage.delete(forget.slice(i, i + 100).map((id) => `case:${id}`));
    const times = [...this.cases.values()].map((entry) => (entry.want ? (on ? entry.nextAt : null) : entry.changedAt + KEEP_MS + 1)).filter(Boolean);
    if (this.checkAt && on) times.push(this.checkAt);
    if (this.dates?.nextAt && on) times.push(this.dates.nextAt);
    if (times.length) await this.storage.setAlarm(Math.max(this.now() + 1_000, Math.min(...times)));
    else await this.storage.deleteAlarm();
  }
}
