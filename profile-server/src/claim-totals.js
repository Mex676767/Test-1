// Are all claims of the claim database in a player's Total Claim? Only sums: nothing here reads or writes anything.
//
// One claim counts once: the same record ID, or the same thread, amount and inquiry under another record ID (a row that is in
// two monthly tables). Never by the chat ID: a player keeps one chat for months. Without a thread nothing is put together,
// and the claim is named, so the admin can look.
import { normalizeInquiries } from "../../functions/_lib/inquiries.js";
import { COUNTERS, NEVER_COUNTS, playerOf } from "../../functions/_lib/player-profile.js";

export const SETTLES_MS = 10 * 60_000; // a claim or an undo made so short ago may still be on its way to the profile
const word = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
// The 12hour Booster never goes into Total Claim (claimOf in player-profile.js), also under its older name.
export function isBooster(inquiry) {
  const all = normalizeInquiries(word(inquiry).split(",").map(word).filter(Boolean));
  return all.includes(NEVER_COUNTS) && !all.some((name) => COUNTERS.includes(name));
}

// The lines of the claim log -> what is still claimed: [{ caseId, brand, inquiry, thread, cents }]. An undo is a line with a
// minus amount. One case can have claims of two programs: those are two claims. `known`: every case that has a line, also when
// nothing is left of it.
export function openClaims(lines, { now }) {
  const cases = new Map(), open = [];
  for (const line of lines) { const key = line.caseId || `clm${line.seq}`; if (!cases.has(key)) cases.set(key, []); cases.get(key).push(line); }
  for (const [caseId, all] of cases) {
    if (all.some((line) => line.at > now - SETTLES_MS)) continue;
    const programs = new Map();
    for (const line of all) {
      const program = line.program.replace(/^undo:/, ""), one = programs.get(program) || { caseId, brand: line.brand, inquiry: "", thread: "", cents: 0 };
      one.cents += line.cents;
      if (line.cents > 0) Object.assign(one, { inquiry: line.inquiry, thread: line.thread });
      programs.set(program, one);
    }
    open.push(...[...programs.values()].filter((one) => one.cents > 0 && !isBooster(one.inquiry)));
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

// profiles: [{ recordId, player, brand, cents (Total Claim: zero or negative) }]; lines: the claim log; old: the old claims of
// these players [{ caseId, player, inquiry, thread, cents }]; caseOf: record ID -> its Customer Approaching row, or nothing;
// waiting: cases whose claim is on the problem list already, because it could not be written to the profile yet.
//   low  -> profiles that say less than the claims there are
//   lost -> claims of the log without a Customer Approaching row (or without a username in it): whose they are is not known
export function compareTotals({ profiles, lines, old, caseOf, waiting = new Set(), now }) {
  const { open, known } = openClaims(lines, { now }), mine = new Map(profiles.map(({ player }) => [player, []])), lost = [];
  for (const claim of open) {
    if (waiting.has(claim.caseId)) continue;
    const row = caseOf(claim.caseId);
    if (!row || !word(row.username)) { lost.push(claim); continue; }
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
  return { low: low.sort((a, b) => (b.found + b.cents) - (a.found + a.cents)), lost };
}
