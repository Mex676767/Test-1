// The starting Total Claim of a player without a Player Profile row: the old claims, from the claim database (claim-server).
// The rules are the ones of the daily check (claim-totals.js), so both say the same. Nothing here writes anything.
import { normalizeInquiries } from "../../functions/_lib/inquiries.js";
import { COUNTERS, playerOf } from "../../functions/_lib/player-profile.js";
import { inquiryNames, isBooster, isFresh, once, openClaims, replacedRows } from "./claim-totals.js";
import { askClaims } from "./date-check.js";

const TIMEOUT_MS = 10_000; // nobody waits for it, but the player's next claim stands in line behind this one

// (player, record IDs of the player's cases) -> { lines, old }: the claim log of these cases, and the player's old claims.
export function claimSource(env) {
  const rowNow = replacedRows(env.DAILY_CHECK_REPLACED), named = (rows) => rows.map((row) => ({ ...row, caseId: rowNow(row.caseId) }));
  return async (player, cases) => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The claim database: no answer in time.")), TIMEOUT_MS); });
    try {
      const { lines, old } = await Promise.race([askClaims(env, "playerclaims", { username: player.username.toLowerCase(), cases: [...cases, ...cases.flatMap(rowNow.before)] }), late]);
      return { lines: named(lines), old: named(old) };
    } finally { clearTimeout(timer); }
  };
}

const counterOf = (inquiry) => normalizeInquiries(inquiryNames(inquiry)).find((name) => COUNTERS.includes(name)) || "";
const sum = (claims) => claims.reduce((all, { cents }) => all + cents, 0);

// cases: what the player's ledger knows, record ID -> entry. It goes before the claim database: it has the later edits and undos.
//   base            -> an old claim: in the total, with the amount the ledger has
//   all others      -> not in the total. A claim that waits is written by itself; an undone one is gone
//   not in there    -> what the claim database says. A claim of the last 10 minutes is left out: its own report is on its way
// Answer: cents (a plus number), cases: [{ caseId, cents, counter, counted }], waiting: the cases left out because their own
// report writes them (it waits here, or it is on its way: a claim or an undo of the last 10 minutes), lastAt: the newest claim
// with a date, known: everything the app knows of, also what still waits, for the comparison with P&L.
export function startOf({ player, cases, lines, old, now }) {
  const { open, known } = openClaims(lines, { now }), about = new Map();
  for (const row of old) about.set(row.caseId, row);
  for (const line of [...lines].sort((a, b) => a.at - b.at)) if (line.cents > 0) about.set(line.caseId, line);
  const detail = (caseId) => { const { thread = "", inquiry = "", at = 0 } = about.get(caseId) || {}; return { caseId, thread, inquiry, at }; };
  const bases = [], waiting = [];
  for (const [caseId, entry] of cases) {
    if (entry.state === "base") bases.push({ ...detail(caseId), cents: entry.cents, counter: entry.counter });
    else {
      const claim = entry.want ? entry.want.after : entry.state === "applied" ? entry : null;
      if (claim) waiting.push({ ...detail(caseId), cents: claim.cents, waits: true });
    }
  }
  const mine = old.filter((row) => row.cents > 0 && !known.has(row.caseId) && !isBooster(row.inquiry) && playerOf(row.username, row.brand)?.key === player.key);
  const others = [...open, ...mine].filter(({ caseId }) => !cases.has(caseId)).map((claim) => ({ ...claim, counter: counterOf(claim.inquiry) }));
  // The same claim under another record ID counts once. What the ledger knows comes first, so that is the one that stays.
  const claims = once([...waiting, ...bases, ...others]).filter((claim) => !claim.waits), byCase = new Map();
  for (const { caseId, cents, counter } of claims) {
    const one = byCase.get(caseId) || { caseId, cents: 0, counter: "" };
    byCase.set(caseId, { caseId, cents: one.cents + cents, counter: one.counter || counter });
  }
  const fresh = lines.filter((line) => line.caseId && !cases.has(line.caseId) && isFresh(line, now));
  return {
    cents: sum(claims), lastAt: Math.max(0, ...claims.map(({ at }) => at || 0)), known: sum(claims) + sum(waiting) + sum(fresh.filter(({ cents }) => cents > 0)),
    waiting: [...new Set([...[...cases].filter(([, { want }]) => want).map(([caseId]) => caseId), ...fresh.map(({ caseId }) => caseId)])],
    // Counted like a claim of the app: one for each case, by the first bonus that has a counter.
    cases: [...byCase.values()].map((one) => ({ ...one, counted: !!one.counter && one.cents > 0 })),
  };
}
