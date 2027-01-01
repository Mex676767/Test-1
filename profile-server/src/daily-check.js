// The daily check, 17:00 Malaysia time (P&L and the Google script are done by about 16:00). Off unless DAILY_CHECK is "on".
//   1. Missing inquiries: a case that was saved before its player had a Player Profile row was not counted (inquiries.js, take).
//      When the row is there now, the case is counted, with the same code, the same key and the time the case was made.
//   2. Total Claim lower than the claims in the claim database: goes on the admin's problem list. It never changes a total.
//   3. The date of the last claim of each bonus is the one of the claim database (date-check.js). It never changes a date. Only
//      with PROFILE_BONUS_DATES "on", and after scripts/bonus-dates.mjs --save.
// It looks 7 days back, so what comes in late (a late P&L sync, a day without Lark) is found on one of the next days.
//
// scripts/inquiry-catchup.mjs runs the same thing by hand: "dry" only counts, "add" does part 1 for all cases since the go-live.
//
// Storage: checkAt -> when the next daily check is due; checkTries -> how often it failed today; checkLast -> what the last one
// did; checkAsk -> a run the script asked for; checkResult -> its result. seen:low:<record id>, seen:lost, seen:empty -> what the admin took
// off the list. Lark's Customer Approaching table is read once, page by page; the claim database is asked directly.
import { inquiriesOf } from "../../functions/_lib/inquiry-groups.js";
import { centsIn, PF, playerOf, toRm } from "../../functions/_lib/player-profile.js";
import { readCaseTables } from "../../scripts/case-tables.mjs";
import { replacedRows, compareTotals } from "./claim-totals.js";
import { checkDates, datesOn, dateText } from "./date-check.js";
import { COUNTED_UNTIL } from "./inquiries.js";
import { FIRST_NEW, parts, refused } from "./inquiry-cells.js";

const DAY_MS = 86_400_000, CHECK_AT_MS = 9 * 3_600_000; // 17:00 in Malaysia, in UTC
export const LOOK_BACK_MS = 7 * DAY_MS;
// The rows filled in on 28/12/2026 were compared with P&L by the owner.
export const PROFILES_FROM = Date.parse("2026-12-29T00:00:00+08:00");
export const NO_NEW_MS = DAY_MS; // no new case for so long: probably a new month's table that is not in DAILY_CHECK_TABLES
export const ADD_LIMIT = 30; // more missing cases than this by hand: something else is wrong
const RETRY_MS = 10 * 60_000, TRIES = 6, ASK_TRIES = 2, LISTED = 50, LOST_LISTED = 30, SEEN_KEPT = 5_000;
const PLAYERS = 50, NAMES = 90;

export const nextCheck = (now) => { const today = Math.floor(now / DAY_MS) * DAY_MS + CHECK_AT_MS; return today > now ? today : today + DAY_MS; };
const rm = (cents) => `RM${toRm(cents).toLocaleString("en-US")}`;
const signed = (cents) => `${cents < 0 ? "-" : ""}${rm(Math.abs(cents))}`;
const some = (ids, most = 10) => `${ids.slice(0, most).join(", ")}${ids.length > most ? ` and ${ids.length - most} more` : ""}`;

export function dailyOf(env) {
  return {
    on: String(env.DAILY_CHECK || "").trim().toLowerCase() === "on",
    dates: datesOn(env),
    rowNow: replacedRows(env.DAILY_CHECK_REPLACED),
    tables: String(env.DAILY_CHECK_TABLES || "").split(",").map((table) => table.trim()).filter(Boolean),
    claims: async (what, input) => {
      const answer = await env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input);
      if (!answer?.ok) throw new Error(/is not a function/.test(answer?.error) ? "The claim log Worker is still the old version. Deploy it first." : `The claim database: ${answer?.error || "no answer"}`);
      return answer;
    },
  };
}

export class DailyCheck {
  constructor({ hub, on = false, dates = false, tables = [], claims = null, rowNow = (id) => id }) { Object.assign(this, { hub, on, dates, tables, claims, rowNow, storage: hub.storage, now: hub.now }); }

  // ---- the clock ----
  async due() {
    const ask = await this.storage.get("checkAsk"), at = await this.storage.get("checkAt");
    // Turned on: the first check is the next 17:00. Turned off: nothing is kept, so turning it on again starts the same way.
    if (this.on && !at) { const next = nextCheck(this.now()); await this.storage.put("checkAt", next); return ask ? Math.min(ask.at, next) : next; }
    if (!this.on && at) await this.storage.delete("checkAt");
    const times = [ask?.at, this.on ? at : 0].filter(Boolean);
    return times.length ? Math.min(...times) : 0;
  }
  // One run for one alarm. The next try is written down first, so a run that is cut off is done again; that is safe, a case
  // counts once.
  async run() {
    const ask = await this.storage.get("checkAsk");
    if (ask && ask.at <= this.now()) return this.asked(ask);
    const tries = ((await this.storage.get("checkTries")) || 0) + 1, last = tries >= TRIES, next = nextCheck(this.now());
    await this.storage.put({ checkTries: last ? 0 : tries, checkAt: last ? next : this.now() + RETRY_MS });
    try {
      const got = await this.check({ since: this.now() - LOOK_BACK_MS, add: true });
      await this.list(got);
      await this.storage.put({ checkAt: nextCheck(this.now()), checkTries: 0, checkLast: { at: this.now(), added: got.missing.cases, players: got.missing.players, low: got.low.length, lost: got.lost.length, empty: got.empty.length, newest: got.newest, noNew: got.noNew, ...(got.dates && !got.dates.error ? { dates: { differ: got.dates.differ.length, hand: got.dates.hand, gone: got.dates.gone, undone: got.dates.undone, waiting: got.dates.waiting } } : {}) } });
      await this.hub.clear("daily:failed");
    } catch (error) {
      const reason = String(error?.message || error).slice(0, 160);
      console.warn("Daily check stopped", tries, reason);
      if (last) await this.report("daily:failed", "failed", `The daily check could not be done today: ${reason} It is tried again tomorrow and then looks 7 days back.`);
    }
  }
  async status() { return { on: this.on, next: this.on ? (await this.storage.get("checkAt")) || 0 : 0, last: (await this.storage.get("checkLast")) || null }; }

  // ---- by hand ----
  async start(mode) {
    if (mode === "add" && !(await this.hub.switches()).inquiries) throw refused("The counting of inquiries is not ON.");
    const running = await this.storage.get("checkAsk");
    if (running && running.mode !== mode) throw refused("Another check is still running. Wait 5 minutes and try again.");
    if (running) return { id: running.id };
    const id = crypto.randomUUID();
    await this.storage.put("checkAsk", { id, mode, at: this.now(), tries: 0 });
    await this.hub.plan();
    return { id };
  }
  async result(id) { const kept = await this.storage.get("checkResult"); return kept?.id === id ? kept : { id, running: (await this.storage.get("checkAsk"))?.id === id }; }
  async asked(ask) {
    if (ask.tries >= ASK_TRIES) return this.finish(ask, { error: "It was cut off twice. Try again later." });
    await this.storage.put("checkAsk", { ...ask, tries: ask.tries + 1, at: this.now() + RETRY_MS });
    try {
      const add = ask.mode === "add", got = await this.check({ since: COUNTED_UNTIL, add, limit: ADD_LIMIT, totals: !add });
      // The message about a forgotten table goes away with a dry run too, not only at the next 17:00.
      const last = await this.storage.get("checkLast"); if (last) await this.storage.put("checkLast", { ...last, newest: got.newest, noNew: got.noNew });
      await this.finish(ask, { ...got, old: await this.oldLines(), low: got.low.slice(0, LISTED), lowAll: got.low.length, lost: got.lost.slice(0, LISTED), lostAll: got.lost.length, empty: got.empty.slice(0, LISTED), emptyAll: got.empty.length, ...(got.dates ? { dates: { ...got.dates, ...(got.dates.differ ? { differ: got.dates.differ.slice(0, LISTED), differAll: got.dates.differ.length } : {}) } } : {}) });
    } catch (error) { await this.finish(ask, { error: String(error?.message || error).slice(0, 200) }); }
  }
  async finish({ id, mode }, result) { await this.storage.put("checkResult", { id, mode, at: this.now(), done: true, ...result }); await this.storage.delete("checkAsk"); }
  // The old lines of the inquiry sheet in the database, counted there.
  async oldLines() {
    const { done, end } = await this.hub.book.load(), [{ lines, count }] = this.hub.all(`SELECT COUNT(*) AS lines, COALESCE(SUM(count), 0) AS count FROM inquiries WHERE id < ${FIRST_NEW}`);
    return { done: done === true, all: end ? end - 1 : 0, lines, count };
  }

  // ---- the check itself ----
  async check({ since, add, limit = 0, totals = true }) {
    if (!this.tables.length) throw new Error("DAILY_CHECK_TABLES is empty in wrangler.jsonc.");
    const readAll = async (_label, { table }) => { const rows = []; let next = ""; do { const page = await this.hub.lark.cases(table, next); rows.push(...page.rows); next = page.next; } while (next); return rows; };
    const { cases, leftOut } = await readCaseTables({ tables: this.tables, readAll, log: () => {} });
    if (leftOut.length) throw new Error(`${leftOut.join(", ")} is a copy of another table. Take it out of DAILY_CHECK_TABLES.`);
    const missing = await this.missing([...cases.values()].filter((row) => row.createdAt >= Math.max(since, COUNTED_UNTIL)), { add, limit });
    const newest = Math.max(0, ...[...cases.values()].map((row) => row.createdAt));
    return { missing, newest, noNew: this.now() - newest > NO_NEW_MS, ...(totals ? await this.totals(cases) : { low: [], lost: [], empty: [], noRow: null, profiles: 0 }), ...(totals ? await this.checkDates(cases) : {}) };
  }
  // What goes wrong here does not take the other two parts with it.
  async checkDates(cases) {
    const filled = await this.storage.get("datesFilled"), now = this.now();
    if (!this.dates || !filled) return {};
    try {
      // A day more: the copy of the tables can be behind, and a row can be older than its place in it.
      const newRows = ((await this.storage.get("datesWoken")) || filled.at) - DAY_MS;
      const { woken, ...dates } = await checkDates({ hub: this.hub, claims: this.claims, rowNow: this.rowNow, now, newRows, caseOf: (id) => cases.get(id) });
      if (woken) await this.storage.put("datesWoken", now);
      return { dates };
    }
    catch (error) { return { dates: { error: String(error?.message || error).slice(0, 160) } }; }
  }
  // Cases with an inquiry that counts, a player with a Player Profile row, and nothing saved.
  async missing(rows, { add, limit }) {
    const players = new Map(), noRow = { cases: 0, players: 0 }, brands = {}, found = [];
    for (const row of rows) {
      const player = playerOf(row.username, row.brand);
      if (!player || !inquiriesOf(row.inquiry).length) continue;
      if (!players.has(player.key)) players.set(player.key, { player: { username: player.username, brand: player.brand }, cases: [] });
      players.get(player.key).cases.push(row);
    }
    const ask = async (mode, list) => { const got = await this.hub.book.cases({ mode, players: list, onlyMissing: true }); if (got.off) throw new Error("The counting of inquiries is not ON."); return got.answers; };
    for (const group of parts([...players.values()], PLAYERS)) (await ask("check", group)).forEach((answers, i) => {
      const { player, cases } = group[i], mine = cases.filter((_, c) => answers[c].verdict === "new");
      if (answers.some(({ verdict }) => verdict === "skip")) { noRow.cases += cases.length; noRow.players += 1; }
      if (!mine.length) return;
      const brand = brands[player.brand] ||= { cases: 0, players: 0 };
      brand.cases += mine.length; brand.players += 1;
      found.push({ player, cases: mine });
    });
    const count = found.reduce((sum, one) => sum + one.cases.length, 0);
    if (add && limit && count > limit) throw new Error(`${count} cases are missing, more than ${limit}. Nothing was added.`);
    if (add) for (const group of parts(found, PLAYERS)) await ask("add", group);
    return { cases: count, players: found.length, brands, noRow };
  }
  async totals(cases) {
    const from = Math.max(PROFILES_FROM, this.now() - LOOK_BACK_MS), lines = [], old = [];
    const profiles = this.hub.all("SELECT record_id AS recordId, player, grp, brand, username, total FROM rows WHERE gone_at = 0 AND created_at >= ?", from).map(({ total, ...row }) => ({ ...row, cents: total || 0 }));
    for (let after = 0, more = true; more;) { const page = await this.claims("claimlines", { after }); lines.push(...page.rows.map((line) => ({ ...line, caseId: this.rowNow(line.caseId) }))); after = page.next; more = !!after; }
    for (const group of parts([...new Set(profiles.map((row) => row.username.trim().toLowerCase()))], NAMES)) {
      for (const { username, brand, ...claim } of (await this.claims("oldof", { usernames: group })).rows) { const player = playerOf(username, brand)?.key; if (player) old.push({ ...claim, player }); }
    }
    const waiting = new Set([...(await this.storage.list({ prefix: "problem:" })).values()].filter((item) => item.caseId && !item.kind).map((item) => item.caseId));
    // A row of Customer Approaching can be deleted one day: whose claim it was is kept here.
    const players = new Map(), gone = [...new Set(lines.map((line) => line.caseId).filter((id) => id && !cases.get(id)?.username))];
    for (const ids of parts(gone, NAMES)) for (const one of this.hub.all(`SELECT case_id, player FROM case_players WHERE case_id IN (${ids.map(() => "?").join(", ")})`, ...ids)) players.set(one.case_id, one.player);
    const compare = (list) => compareTotals({ profiles: list, lines, old, waiting, now: this.now(), caseOf: (id) => cases.get(id), playerOfCase: (id) => players.get(id) });
    const first = compare(profiles), sure = [];
    // The copy can be an hour old: before a player is listed, the row is read in Lark once more.
    for (const { username, grp, player: key, ...row } of first.low) {
      const cents = sure.length < LISTED ? await this.liveTotal({ username, brand: row.brand, group: grp, key }, row.recordId) : row.cents;
      if (cents !== null && -cents < row.found) sure.push({ ...row, cents });
    }
    return { low: sure, lost: first.lost.map(({ caseId, brand, cents }) => ({ caseId, brand, cents })), empty: first.empty, noRow: first.noRow, profiles: profiles.length };
  }
  // Total Claim as it is in Lark now; null when the row is gone.
  async liveTotal(player, recordId) {
    const { row, several } = await this.hub.lark.find(player), now = (several || [row]).find((one) => one?.recordId === recordId);
    return now ? centsIn(now.fields[PF.total]) ?? 0 : null;
  }

  // ---- the admin's problem list ----
  // A line that is there keeps its time; its text gets the new numbers.
  async report(id, code, message, more = {}) {
    const known = await this.hub.problem(id);
    await this.hub.report({ id, kind: "check", caseId: "", player: { brand: more.brand || "" }, since: known?.since || this.now(), code, message, ...more });
  }
  lowText({ recordId, cents, found, claims, noThread, unticked }) {
    return `Total Claim is lower than the claims in the claim database. Player Profile row: ${recordId}. Profile total: ${signed(cents)}. Total found: ${rm(found)} in ${claims} claim${claims === 1 ? "" : "s"}. Nothing was changed.`
      + (noThread.length ? ` Without a thread ID, so each was counted by itself: ${some(noThread)}.` : "") + (unticked.length ? ` Claim Secret is not ticked in: ${some(unticked)}.` : "");
  }
  emptyText({ caseId, cents, bonuses, noAmount, noSecret }) {
    return `${bonuses.length > 1 ? "Claims" : "A claim"} of ${rm(cents)} (${bonuses.join(", ")}) in the claim database, but the row in Customer Approaching has ${[noAmount && "no Released amount", noSecret && "no tick at Claim Secret"].filter(Boolean).join(" and ")}. Row: ${caseId}. Nothing was changed.`;
  }
  // One line for each row, of every player. It goes off the list by itself when the row is filled in or the claim is undone.
  async listEmpty(empty) {
    const seen = new Set((await this.storage.get("seen:empty")) || []), open = empty.filter(({ caseId }) => !seen.has(caseId)), now = new Set(open.map(({ caseId }) => `empty:${caseId}`));
    const listed = new Set([...(await this.storage.list({ prefix: "problem:empty:" })).keys()].map((key) => key.slice("problem:".length)));
    for (const id of listed) if (!now.has(id)) { await this.hub.clear(id); listed.delete(id); }
    let more = 0;
    for (const one of open) {
      const id = `empty:${one.caseId}`;
      if (!listed.has(id) && listed.size >= LISTED) { more += 1; continue; }
      listed.add(id);
      await this.report(id, "empty", this.emptyText(one), { brand: one.brand, recordId: one.caseId });
    }
    if (more) await this.report("lost:moreempty", "more", `${more} more claims have a row in Customer Approaching without an amount or without a tick at Claim Secret. Only ${LISTED} are listed at a time.`); else await this.hub.clear("lost:moreempty");
  }
  // One line for each profile row with a date that differs. It goes off the list by itself when the dates are the same.
  async listDates(dates) {
    if (!dates) return;
    if (dates.error) return this.report("daily:dates", "failed", `The dates of the last claims could not be compared today: ${dates.error} It is tried again tomorrow.`);
    await this.hub.clear("daily:dates");
    const listed = new Set([...(await this.storage.list({ prefix: "problem:dates:" })).keys()].map((key) => key.slice("problem:".length))), now = new Set(dates.differ.map(({ recordId }) => `dates:${recordId}`));
    for (const id of listed) if (!now.has(id)) { await this.hub.clear(id); listed.delete(id); }
    let more = 0;
    for (const one of dates.differ) {
      const id = `dates:${one.recordId}`, print = JSON.stringify(one.columns);
      if ((await this.storage.get(`seen:${id}`)) === print) { await this.hub.clear(id); listed.delete(id); continue; }
      if (!listed.has(id) && listed.size >= LISTED) { more += 1; continue; }
      listed.add(id);
      await this.report(id, "dates", dateText(one), { brand: one.brand, recordId: one.recordId, print });
    }
    if (more) await this.report("lost:moredates", "more", `${more} more Player Profile rows have a date of the last claim that is not the one of the claim database. Only ${LISTED} are listed at a time.`); else await this.hub.clear("lost:moredates");
  }
  // Listed until the admin takes it off. After that only when more is missing than the admin saw.
  async list({ low, lost, empty, dates }) {
    await this.listEmpty(empty);
    await this.listDates(dates);
    const listed = new Set((await this.storage.list({ prefix: "problem:low:" })).keys()), more = [];
    for (const one of low) {
      const id = `low:${one.recordId}`, gap = one.found + one.cents;
      if (gap <= ((await this.storage.get(`seen:${id}`)) || 0)) continue;
      if (!listed.has(`problem:${id}`) && listed.size >= LISTED) { more.push(one); continue; }
      listed.add(`problem:${id}`);
      await this.report(id, "low", this.lowText(one), { brand: one.brand, recordId: one.recordId, found: one.found, gap });
    }
    if (more.length) await this.report("lost:more", "more", `${more.length} more Player Profile rows have a Total Claim that is lower than the claims in the claim database. Only ${LISTED} are listed at a time.`); else await this.hub.clear("lost:more");
    const seen = new Set((await this.storage.get("seen:lost")) || []), open = lost.filter(({ caseId }) => !seen.has(caseId));
    if (!open.length) return this.hub.clear("lost:claims");
    await this.report("lost:claims", "lost", `${open.length} claim${open.length === 1 ? "" : "s"} in the claim database without a player: the row in Customer Approaching was not found, or it has no username. ${some(open.map(({ caseId, brand, cents }) => `${brand} ${caseId} ${rm(cents)}`), LOST_LISTED)}`, { ids: open.map(({ caseId }) => caseId) });
  }
  async resolve(id, how) {
    const item = await this.hub.problem(id);
    if (!item) return {};
    if (how === "accept") {
      if (id.startsWith("low:")) await this.storage.put(`seen:${id}`, item.gap);
      if (id.startsWith("dates:")) await this.storage.put(`seen:${id}`, item.print);
      if (id === "lost:claims") await this.storage.put("seen:lost", [...new Set([...((await this.storage.get("seen:lost")) || []), ...item.ids])].slice(-SEEN_KEPT));
      if (id.startsWith("empty:")) await this.storage.put("seen:empty", [...new Set([...((await this.storage.get("seen:empty")) || []), item.recordId])].slice(-SEEN_KEPT));
      await this.hub.clear(id);
      return {};
    }
    if (!id.startsWith("low:")) return { problem: "This is looked at again with the next daily check." };
    // Corrected in Lark? Then it goes off the list.
    const [row] = this.hub.all("SELECT username, brand, grp, player FROM rows WHERE record_id = ?", item.recordId);
    const cents = row ? await this.liveTotal({ username: row.username, brand: row.brand, group: row.grp, key: row.player }, item.recordId) : null;
    if (cents === null || -cents >= item.found) { await this.hub.clear(id); return {}; }
    return { problem: `Total Claim is still lower: ${signed(cents)}, and the claims are ${rm(item.found)}.` };
  }
}
