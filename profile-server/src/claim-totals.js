// Are all claims of the claim database in a player's Total Claim? Only sums: nothing here reads or writes anything.
//
// One claim counts once: the same record ID, or the same thread, amount and inquiry under another record ID (a row that is in
// two monthly tables). Never by the chat ID: a player keeps one chat for months. Without a thread nothing is put together,
// and the claim is named, so the admin can look.
import { normalizeInquiries } from "../../functions/_lib/inquiries.js";
import { centsIn, COUNTERS, NEVER_COUNTS, playerOf } from "../../functions/_lib/player-profile.js";

export const SETTLES_MS = 10 * 60_000; // a claim or an undo made so short ago may still be on its way to the profile
const word = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
// The inquiry of a claim is one text, with a comma between two of them.
export const inquiryNames = (inquiry) => word(inquiry).split(",").map(word).filter(Boolean);
export const isFresh = (line, now) => line.at > now - SETTLES_MS;
// The 12hour Booster never goes into Total Claim (claimOf in player-profile.js), also under its older name.
export function isBooster(inquiry) {
  const all = normalizeInquiries(inquiryNames(inquiry));
  return all.includes(NEVER_COUNTS) && !all.some((name) => COUNTERS.includes(name));
}

// The lines of the claim log -> what is still claimed: [{ caseId, brand, inquiry, thread, cents, at }]. An undo is a line with a
// minus amount, for everything that was open of that program. Two bonuses on one case are two claims. The same bonus (program
// and inquiry) on one case is one claim, however many lines it has: the newest amount, like in Customer Approaching.
// `known`: every case that has a line, also when nothing is left of it.
// boosters: also the 12hour Boosters, which are not in Total Claim.
export function openClaims(lines, { now, boosters = false }) {
  const cases = new Map(), open = [];
  for (const line of lines) { const key = line.caseId || `clm${line.seq}`; if (!cases.has(key)) cases.set(key, []); cases.get(key).push(line); }
  for (const [caseId, all] of cases) {
    if (all.some((line) => isFresh(line, now))) continue;
    const programs = new Map();
    for (const line of all) { const program = line.program.replace(/^undo:/, ""); programs.set(program, [...(programs.get(program) || []), line]); }
    for (const mine of programs.values()) {
      // From the newest claim back, never more than what the undos left open.
      let left = mine.reduce((sum, line) => sum + line.cents, 0);
      const bonuses = new Set();
      for (const line of mine.filter(({ cents }) => cents > 0).sort((a, b) => b.at - a.at || b.seq - a.seq)) {
        const bonus = word(line.inquiry).toLowerCase(), cents = Math.min(line.cents, left);
        if (bonuses.has(bonus) || cents <= 0) continue;
        bonuses.add(bonus); left -= cents;
        if (boosters || !isBooster(line.inquiry)) open.push({ caseId, brand: line.brand, inquiry: line.inquiry, thread: line.thread, cents, at: line.at });
      }
    }
  }
  return { open, known: new Set(cases.keys()) };
}

// Claims of one player, each once.
export function once(claims) {
  const kept = [], seen = new Map();
  for (const claim of claims) {
    const key = word(claim.thread) ? JSON.stringify([word(claim.thread), claim.cents, word(claim.inquiry).toLowerCase()]) : "";
    if (key && seen.has(key) && seen.get(key) !== claim.caseId) continue;
    if (key) seen.set(key, claim.caseId);
    kept.push(claim);
  }
  return kept;
}

// "old id = new id, ..." -> a claim on a row that was replaced by another one, with the owner's OK, counts as on that row.
export function replacedRows(text) {
  const map = new Map(String(text || "").split(",").map((pair) => pair.split("=").map((id) => id.trim())).filter(([from, to]) => from && to && from !== to));
  // before: the old IDs of a row.
  return Object.assign((id) => map.get(id) || id, { before: (id) => [...map].filter(([, to]) => to === id).map(([from]) => from) });
}
// A Released amount that cannot be read is something an agent or admin typed: not an empty one.
const hasAmount = (value) => { try { return !!centsIn(value); } catch (_) { return true; } };

// profiles: [{ recordId, player, brand, cents (Total Claim: zero or negative) }]; lines: the claim log; old: the old claims of
// these players [{ caseId, player, inquiry, thread, cents }]; caseOf: record ID -> its Customer Approaching row, or nothing;
// waiting: cases whose claim is on the problem list already, because it could not be written to the profile yet.
//   low  -> profiles that say less than the claims there are
//   lost -> claims of the log without a Customer Approaching row (or without a username in it): whose they are is not known.
//           Never an old claim: those have their username in the claim database
//   empty -> claims of the log, of every player, whose row is there but has no amount or no tick at Claim Secret
//   noRow -> the lines of the log with an amount, undos too, whose row is not there: the same count the owner makes by hand
// playerOfCase: case -> the player it was claimed for, for a row that is not there any more; nothing when that was never kept.
export function compareTotals({ profiles, lines, old, caseOf, playerOfCase = () => "", waiting = new Set(), now }) {
  const { open, known } = openClaims(lines, { now }), mine = new Map(profiles.map(({ player }) => [player, []])), lost = [], empty = new Map();
  for (const claim of open) {
    if (waiting.has(claim.caseId)) continue;
    const row = caseOf(claim.caseId);
    if (!row || !word(row.username)) {
      const player = playerOfCase(claim.caseId);
      if (player) mine.get(player)?.push(claim); else lost.push(claim);
      continue;
    }
    const noAmount = !hasAmount(row.amount), noSecret = row.claimSecret !== true;
    if (noAmount || noSecret) {
      const one = empty.get(claim.caseId) || { caseId: claim.caseId, brand: row.brand || claim.brand, cents: 0, bonuses: [], noAmount, noSecret };
      one.cents += claim.cents; one.bonuses.push(claim.inquiry);
      empty.set(claim.caseId, one);
    }
    mine.get(playerOf(row.username, row.brand)?.key)?.push({ ...claim, unticked: row.claimSecret !== true });
  }
  // The claim log is newer than the old claims: a case that is in both counts with what the log says.
  for (const claim of old) if (claim.cents > 0 && !known.has(claim.caseId) && !isBooster(claim.inquiry)) mine.get(claim.player)?.push(claim);
  const low = [];
  for (const profile of profiles) {
    const claims = once(mine.get(profile.player)), cents = claims.reduce((sum, claim) => sum + claim.cents, 0);
    if (-profile.cents >= cents) continue;
    low.push({ ...profile, found: cents, claims: claims.length, noThread: claims.filter((claim) => !word(claim.thread)).map((claim) => claim.caseId), unticked: claims.filter((claim) => claim.unticked).map((claim) => claim.caseId) });
  }
  const without = lines.filter((line) => line.cents && !caseOf(line.caseId) && !playerOfCase(line.caseId)), sum = (sign) => without.reduce((all, { cents }) => all + Math.max(0, sign * cents), 0);
  return { low: low.sort((a, b) => (b.found + b.cents) - (a.found + a.cents)), lost, empty: [...empty.values()], noRow: { lines: without.length, claimed: sum(1), undone: sum(-1) } };
}
