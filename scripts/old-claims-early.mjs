// April, May and June 2026 for scripts/old-claims.mjs: the three tables, and what they would do. Only sums: nothing here reads
// or writes anything.
import { playerOf } from "../functions/_lib/player-profile.js";
import { compareTotals } from "../profile-server/src/claim-totals.js";
import { LOOK_BACK_MS, PROFILES_FROM } from "../profile-server/src/daily-check.js";

// total: one row for each PLAYER with the total of the month, not one for each claim: no bonus, no chat and no day.
// made: the column with the time of the case. read: the rows of the table. The numbers are the QA side's count of 31/12/2026.
export const EARLY = [
  { name: "April", table: "tblj7WlJrpYJXzzb", total: true, read: 4_930, rows: 295, amounts: 295, cents: 2_143_979 },
  { name: "May", table: "tblYIZrWH7cy1kSv", total: true, read: 7_557, rows: 482, amounts: 482, cents: 3_907_800 },
  { name: "June", table: "tbl1TZnN1UjAyq43", caseDate: true, made: "Created on", read: 19_114, rows: 4_593, amounts: 1_025, cents: 4_274_850 },
];
export const PROFILE_TABLES = [{ name: "Player Profile ZYRA", table: "tbll61ZM9rgj2QoA" }, { name: "Player Profile TC", table: "tblO1cEAauDvqN6q" }]; // as in profile-server/wrangler.jsonc

const DAY = 86_400_000, dayOf = (at) => Math.floor((at + 8 * 3_600_000) / DAY);
const centsOf = (amount) => (amount === null ? null : Math.round(amount * 100));
const word = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const sum = (rows) => rows.reduce((all, { amount }) => all + (centsOf(amount) || 0), 0);

// Is a claim of `rows` also in `later` (the tables from July on) under another record ID?
//   sure  -> the same thread, amount and inquiry: the rule of the daily check (once in claim-totals.js). Not imported
//   maybe -> the same player, amount, inquiry and day, but another thread or none. Imported, and shown: somebody has to look
//   own   -> rows that are twice in `rows` by the first rule. Imported; the app counts such a claim once
export function twins(rows, later) {
  const thread = ({ thread, amount, inquiry }) => (word(thread) ? JSON.stringify([word(thread), centsOf(amount), word(inquiry)]) : "");
  const day = ({ username, brand, amount, inquiry, at }) => (word(username) && amount && at ? JSON.stringify([word(brand), word(username), centsOf(amount), word(inquiry), dayOf(at)]) : "");
  const threads = new Map(later.map((row) => [thread(row), row.case_id])), days = new Map(later.map((row) => [day(row), row.case_id])), seen = new Set();
  const found = { sure: [], maybe: [], own: [] };
  for (const row of rows) {
    const key = thread(row);
    if (key && threads.has(key)) { found.sure.push({ row, twin: threads.get(key) }); continue; }
    if (key && seen.has(key)) found.own.push({ row }); else seen.add(key);
    if (day(row) && days.has(day(row))) found.maybe.push({ row, twin: days.get(day(row)) });
  }
  return found;
}

// What the daily check would say with the old claims `early`, next to what it says without them.
// profiles: [{ recordId, createdAt, username, brand, cents }]; later: the claims from July on, out of the monthly tables.
//   fresh, bigger -> profile rows that are lower than their claims only because of `early`, or lower than before. checked: how
//                    many of them the daily check looks at now (it only looks at new rows)
//   noRow         -> players with claims in `early` and no profile row; only: without any later claim
export function whatIf({ profiles, early, later, now }) {
  const known = profiles.map((row) => ({ ...row, player: playerOf(row.username, row.brand)?.key })).filter((row) => row.player), noPlayer = [];
  const claims = (rows, lost) => rows.filter(({ amount }) => amount).flatMap((row) => {
    const player = playerOf(row.username, row.brand)?.key;
    if (!player) { lost?.push(row); return []; }
    return [{ caseId: row.case_id, player, inquiry: row.inquiry, thread: row.thread, cents: centsOf(row.amount) }];
  });
  const first = claims(later), more = claims(early, noPlayer);
  const low = (old) => new Map(compareTotals({ profiles: known, lines: [], old, caseOf: () => null, now }).low.map((one) => [one.recordId, one]));
  const before = low(first), after = low([...first, ...more]), from = Math.max(PROFILES_FROM, now - LOOK_BACK_MS);
  const list = [...after.values()].map((one) => ({ ...one, gap: one.found + one.cents, was: before.has(one.recordId) ? before.get(one.recordId).found + one.cents : 0 }));
  const has = new Set(known.map(({ player }) => player)), hasLater = new Set(first.map(({ player }) => player)), without = more.filter(({ player }) => !has.has(player));
  const people = (rows) => ({ players: new Set(rows.map(({ player }) => player)).size, cents: rows.reduce((all, { cents }) => all + cents, 0) });
  const changed = list.filter(({ gap, was }) => gap > was);
  return {
    before: before.size, fresh: changed.filter(({ was }) => !was), bigger: changed.filter(({ was }) => was), checked: changed.filter(({ createdAt }) => createdAt >= from).length,
    noRow: people(without), only: people(without.filter(({ player }) => !hasLater.has(player))), noPlayer: { rows: noPlayer.length, cents: sum(noPlayer) },
  };
}
export const centsOfRows = sum;
