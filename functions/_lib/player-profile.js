// Player Profile: the rules shared by the widget's server (functions/), the profile Worker (profile-server/) and the
// top-up script (scripts/profile-topup.mjs). Nothing here calls Lark or keeps anything.
// Two Lark tables hold one row per player (Brand + Username). Money is a deduction: Total Claim is zero or negative.
import { normalizeInquiries } from "./inquiries.js";
import { toDisplay } from "./lark.js";

export const PROFILE_BRANDS = {
  TC: ["LPK", "JOM", "SPIN", "PP", "MY", "ACE", "OMG", "DB"],
  ZYRA: ["EZ", "RM", "VS", "ONG", "SK", "BIG", "FUN", "MAX", "RUSH", "HOT", "BM", "JUS", "YES", "SA", "AC", "JK", "OG", "NOW", "ZAS"],
};
export const PF = {
  username: "Username", brand: "Brand", name: "Name", total: "Total Claim", balance: "Balance SW", count: "Total Bonuses Claimed",
  tgLink: "Latest TG Link", lcLink: "Latest LC Link", lastClaim: "Last Claim Date", current: "Current SW",
  tier: "Tier", vip: "VIP Status", former: "Former VVIP",
};
// A counter column has the same name as its Inquiry option.
export const COUNTERS = ["TOP P&L", "TOP LTV", "Grace Period", "7D", "14D", "19D", "24D", "30D", "Birthday", "Telegram RM28", "Reload - Ang Pao", "Redeem Code", "Christmas Promotion"];
export const NEVER_COUNTS = "12hour VIP Deposit Booster";
// The date and time of the last claim of a bonus is in the column "Last <bonus>" (profile-server/src/bonus-dates.js). More
// bonuses than there are counters: these four count as they always did, they only have a date.
export const DATED = [...COUNTERS, "1D", "3D", NEVER_COUNTS, "VS96 Feedback bonus"];
export const GRACE_ACTIVATED = "Grace Activated";
export const dateColumn = (bonus) => (bonus === GRACE_ACTIVATED ? GRACE_ACTIVATED : `Last ${bonus}`);
export const DATE_COLUMNS = [...DATED, GRACE_ACTIVATED].map(dateColumn);
export const bonusesIn = (inquiry) => normalizeInquiries([].concat(inquiry ?? []).map((item) => toDisplay(item).trim()).filter(Boolean)).filter((name) => DATED.includes(name));
// A date cell in milliseconds, 0 when it is empty or no date. Lark may keep a time without its seconds.
export const timeIn = (value) => { try { return Math.max(0, numberIn(value) || 0); } catch (_) { return 0; } };
export const sameTime = (a, b) => (!a || !b ? !a && !b : Math.abs(a - b) < 60_000);
// Lark or the Google script fills in every other column (Tier, Current SW, VIP Status, Former VVIP).
const WRITABLE = new Set([PF.name, PF.total, PF.balance, PF.count, PF.tgLink, PF.lcLink, PF.lastClaim, ...COUNTERS, ...DATE_COLUMNS]);
const NEW_ROW_ONLY = new Set([PF.username, PF.brand]);
export function checkWritable(fields, { newRow = false } = {}) {
  for (const name of Object.keys(fields)) {
    if (!WRITABLE.has(name) && !(newRow && NEW_ROW_ONLY.has(name))) throw new Error(`The app never writes the profile column "${name}".`);
  }
  return fields;
}

export const NAME_MAX = 60;
export function cleanName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  return name && name.length <= NAME_MAX && !/[\u0000-\u001f\u007f]/.test(name) ? name : "";
}

export const groupOf = (brand) => Object.keys(PROFILE_BRANDS).find((group) => PROFILE_BRANDS[group].includes(String(brand ?? "").trim().toUpperCase())) || "";
// Null for a brand without a profile table (AS, for one). `key` ignores capital letters.
export function playerOf(username, brand) {
  const name = String(username ?? "").trim();
  const code = String(brand ?? "").trim().toUpperCase();
  const group = groupOf(code);
  return name && group ? { username: name, brand: code, group, key: `${code}|${name.toLowerCase()}` } : null;
}

// The player's row among the ones found: the exact username first, then ignoring capital letters, only when one matches.
export function pickRow(rows, player) {
  const named = (rows || []).map((row) => ({ row, name: toDisplay(row.fields?.[PF.username]).trim(), brand: toDisplay(row.fields?.[PF.brand]).trim().toUpperCase() }))
    .filter((item) => item.brand === player.brand);
  const exact = named.filter((item) => item.name === player.username);
  const found = exact.length ? exact : named.filter((item) => item.name.toLowerCase() === player.username.toLowerCase());
  return found.length > 1 ? { row: null, several: found.map((item) => item.row) } : { row: found[0]?.row || null, several: null };
}

// Money is counted in whole cents, so nothing is lost to rounding.
export const toCents = (value) => Math.round(Number(Number(value).toFixed(4)) * 100);
export const toRm = (cents) => (cents === 0 ? 0 : cents / 100);
// A Lark cell as a number: null when it is empty. A cell that is not a number throws, so it is never read as 0.
export function numberIn(value) {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) {
    for (const item of value) { const n = numberIn(item); if (n !== null) return n; }
    return null;
  }
  if (typeof value === "object") return numberIn("value" in value ? value.value : value.text);
  const words = String(value).replace(/^\s*RM/i, "").trim();
  if (!words) return null;
  const n = Number(/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(words) ? words.replace(/,/g, "") : words);
  if (!Number.isFinite(n)) throw new Error("A number in Lark could not be read.");
  return n;
}
export const centsIn = (value) => { const n = numberIn(value); return n === null ? null : toCents(n); };

// What a Customer Approaching row says about the Secret Wallet: null, or the claim's cents and its counter ("" = the
// inquiry has none, so only the money counts). Two bonus inquiries on one case: the first one with a counter counts.
export function claimOf({ claimSecret, inquiry, amount } = {}) {
  if (claimSecret !== true) return null;
  const all = normalizeInquiries([].concat(inquiry ?? []).map((item) => toDisplay(item).trim()).filter(Boolean));
  const counter = all.find((item) => COUNTERS.includes(item)) || "";
  if (!all.length || (!counter && all.includes(NEVER_COUNTS))) return null;
  return { cents: toCents(numberIn(amount) ?? 0), counter };
}

// The totals were filled on 28 December 2026, 19:42 Malaysia time. A row made after 21:00 that day already includes every
// claim up to the moment it was made.
export const FILLED_AT = Date.parse("2026-12-28T19:42:00+08:00");
const FILLED_ROWS_UNTIL = Date.parse("2026-12-28T21:00:00+08:00");
export const startOfRow = (createdAt) => (Number(createdAt) >= FILLED_ROWS_UNTIL ? Number(createdAt) : FILLED_AT);

// ---- the claims that were there before the profile was switched on (dry run, saving old claims, top-up) ----
// Bonus Claim Log lines { caseId, at, program, amount } -> each case's lines, oldest first.
export function linesByCase(lines) {
  const byCase = new Map();
  for (const line of [...lines].sort((a, b) => a.at - b.at)) byCase.set(line.caseId, [...(byCase.get(line.caseId) || []), line]);
  return byCase;
}
const isUndo = (line) => /^undo:/.test(line?.program || "");
export const claimedAt = (lines = []) => { const last = lines.at(-1); return last && !isUndo(last) ? last.at : 0; };
// Is this case's claim already in the player's starting total?
//   old     -> made before the start and not changed since: saved as "already applied"
//   new     -> made after the start: the top-up adds it
//   changed -> made before the start, edited or undone after it: listed, never guessed
//   unclear -> nothing says when it was made: listed, never guessed
//   none    -> no Secret Wallet claim, and none was in the starting total
export function sortClaim(row, start, lines = []) {
  const claim = claimOf(row);
  const touchedLater = !(row.modifiedAt > 0) || row.modifiedAt > start;
  const before = lines.filter((line) => line.at <= start).at(-1);
  const held = before && !isUndo(before) ? toCents(before.amount || 0) : null;
  if (!claim) return held !== null && touchedLater ? "changed" : "none";
  if (row.createdAt > start) return "new";
  if (!touchedLater) return "old";
  const later = lines.some((line) => line.at > start);
  if (held === null) return later ? "new" : "unclear";
  return held === claim.cents && !later ? "old" : "changed";
}
