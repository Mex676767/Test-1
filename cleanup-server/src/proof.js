// May this row of Customer Approaching be deleted? Only rules: nothing here reads or writes anything. One "no" and the row stays.
import { inquiriesOf, INTERNAL } from "../../functions/_lib/inquiry-groups.js";
import { normalizeInquiries } from "../../functions/_lib/inquiries.js";
import { bonusesIn, centsIn, claimOf, dateColumn, GRACE_ACTIVATED, PF, playerOf, timeIn } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { compareTotals, inquiryNames, openClaims } from "../../profile-server/src/claim-totals.js";

const DAY_MS = 86_400_000, MINUTE_MS = 60_000;
export const ACTIVATED_MS = 14 * DAY_MS; // the 1D row of Grace Period still needs the 3D row of the days before

// Why a row stays, as the admin reads it: one reason for each check. A reason of the ledger also says its state and if it is RM0
// ("ledger-state|undone, RM0"); reasonText reads that.
export const REASONS = {
  edited: "made or changed in the last 24 hours",
  activated: "Status Activated, younger than 14 days",
  birthday: "Birthday with the Status Given",
  dob: "has a Player D.O.B",
  file: "has a file",
  player: "no username, or a brand without a profile table, but a claim or an inquiry",
  noprofile: "the player has no Player Profile row",
  twoprofiles: "the player has 2 or more Player Profile rows",
  "claim-untick": "an amount or a claim, but Claim Secret is not ticked",
  "claim-none": "ticked, but the claim database has no claim for it",
  "claim-undone": "ticked, but the claim was undone in the claim database",
  "claim-old": "no amount on the row, or another player, but the case is in the old claims",
  "claim-line": "no amount on the row, but the line in the claim database is not exactly RM0, or has no time",
  "claim-amount": "another amount in the claim database",
  "claim-bonus": "a bonus in the claim database that is not on the row",
  "claim-more": "a bonus on the row that is not in the claim database",
  "claim-nobonus": "a line in the claim database without a bonus",
  "undo-waits": "an undo still waits in the claim database",
  "ledger-none": "the player's ledger does not know the claim",
  "ledger-waits": "the claim still waits in the player's ledger",
  "ledger-state": "the player's ledger has the claim in another state",
  "ledger-amount": "another amount in the player's ledger",
  "ledger-bonus": "another bonus in the player's ledger",
  "ledger-extra": "the player's ledger has a claim, but the row has none for Total Claim",
  total: "Total Claim is lower than the player's claims",
  nodate: "a bonus that has no date in the Player Profile",
  date: "the Player Profile does not have the date of this bonus",
  "owner-none": "it is not kept whose claim it was",
  "owner-other": "the claim is kept for another player",
  inquiry: "the inquiry is not counted, or is different in the inquiry database",
  unread: "a number on the row could not be read",
  changed: "changed while the clean-up was running",
};

export const reasonText = (code) => { const [name, more] = String(code).split("|"); return `${REASONS[name] || name}${more ? ` (${more})` : ""}`; };
const HELD = ["applied", "base"], STATES = ["new", "unknown", "undone", ...HELD];
const ofLedger = (name, { state, cents }) => `${name}|${STATES.includes(state) ? state : "no known state"}, ${cents === 0 ? "RM0" : "not RM0"}`;
// The player's ledger against the claim of the row (null = none for Total Claim, like the 12hour Booster). '' = the same.
// noMoney: no entry is fine too, and the bonus must be the same.
function ledgerReason(entry, claim, noMoney) {
  if (entry?.pending) return ofLedger("ledger-waits", entry);
  if (!entry) return claim && !noMoney ? "ledger-none" : "";
  if (!claim && HELD.includes(entry.state)) return ofLedger("ledger-extra", entry);
  if (!HELD.includes(entry.state)) return claim || noMoney ? ofLedger("ledger-state", entry) : "";
  if (entry.cents !== claim.cents) return ofLedger("ledger-amount", entry);
  return noMoney && entry.counter !== claim.counter ? ofLedger("ledger-bonus", entry) : "";
}

const word = (value) => toDisplay(value).trim();
const listOf = (value) => [].concat(value ?? []).map(word).filter(Boolean);
const given = (row) => /^given$/i.test(word(row.fields.Status)), activated = (row) => /^activated$/i.test(word(row.fields.Status));
const hasFile = (value) => (Array.isArray(value) ? value.some(hasFile) : !!value && typeof value === "object" && ("file_token" in value || "tmp_url" in value));
const isSet = (value) => (Array.isArray(value) ? value.some(isSet) : value !== null && value !== undefined && value !== "");
export const ownerOf = (row) => playerOf(word(row.fields.Username), word(row.fields.Brand));
const BONUS_COLUMNS = new Set([INTERNAL, "Complaint"]);
// A bonus whose "Claimed" column in Lark reads this table, because the profile has no date for it.
const undated = (names) => inquiriesOf(names).some(({ name, column }) => BONUS_COLUMNS.has(column) && !bonusesIn([name]).length);
const bonusOnly = (names) => inquiriesOf(names).filter(({ column }) => column === INTERNAL);

// What the row alone says. '' = nothing against it.
export function rowReason(row, now) {
  const { fields } = row, names = listOf(fields.Inquiry);
  if (!(row.createdAt > 0) || !(row.modifiedAt > 0) || row.createdAt > now - DAY_MS || row.modifiedAt > now - DAY_MS) return "edited";
  if (Object.values(fields).some(hasFile)) return "file";
  if (isSet(fields["Player D.O.B"])) return "dob";
  if (activated(row) && row.createdAt > now - ACTIVATED_MS) return "activated";
  if (given(row) && bonusesIn(names).includes("Birthday")) return "birthday";
  if ((given(row) || fields["Claim Secret"] === true) && undated(names)) return "nodate";
  return "";
}

// rows: [{ id, createdAt, modifiedAt, fields }] as they are in Lark now. facts:
//   profiles -> player -> [{ recordId, fields }], live; hub -> case -> { player, inquiry } (cleanup-facts.js)
//   ledger -> case -> { state, cents, pending }; lines, undos -> the claim log of every case of these players
//   old -> the old claims of these players [{ caseId, player, inquiry, thread, cents, at }]; ownerOfCase -> case -> player
//   oldCases -> every case of the old claims, of every player and also without an amount (a Set)
// Answer: case -> '' (may go) or why it stays.
export function prove(rows, { profiles, hub, ledger, lines, undos, old, oldCases, ownerOfCase }, now) {
  const { open } = openClaims(lines, { now, boosters: true }), openOn = new Map(), newest = new Map(), waits = new Set(), logged = new Set(lines.map(({ caseId }) => caseId)), oldOn = new Map(old.map((one) => [one.caseId, one]));
  for (const claim of open) openOn.set(claim.caseId, [...(openOn.get(claim.caseId) || []), claim]);
  for (const { caseId, at } of [...lines, ...undos]) newest.set(caseId, Math.max(newest.get(caseId) || 0, at));
  for (const undo of undos) if (undo.waits) waits.add(undo.caseId);
  // Claim Secret ticked, without money: nothing at all in the amount, and the claim database has no undo and no old claim of this
  // case. Its lines are all exactly RM0 (the app logs Redeem Code, Ang Pao, Christmas and the 12hour Booster like that), or it has
  // none (ticked by hand). `amount` is missing when the claim Worker is older: then the row stays.
  const undone = new Set(undos.map(({ caseId }) => caseId)), linesOn = new Map();
  for (const line of lines) linesOn.set(line.caseId, [...(linesOn.get(line.caseId) || []), line]);
  const isRm0 = ({ amount, at, program }) => amount === 0 && at > 0 && !/^undo/i.test(program);
  const noMoney = (row) => row.fields["Claim Secret"] === true && !isSet(row.fields["Released amount"]) && !undone.has(row.id) && !oldCases.has(row.id) && (linesOn.get(row.id) || []).every(isRm0);
  // Ticked, but no open claim with money. Only the words: the row stays.
  const noClaim = (row) => {
    const mine = linesOn.get(row.id) || [];
    if (undone.has(row.id) || mine.some(({ program }) => /^undo/i.test(program))) return "claim-undone";
    if (oldCases.has(row.id)) return "claim-old";
    return !mine.length ? "claim-none" : isSet(row.fields["Released amount"]) ? "claim-amount" : "claim-line";
  };
  const one = (player) => profiles.get(player.key)?.length === 1 ? profiles.get(player.key)[0] : null;
  const totals = []; // of the players with one row
  for (const [key, mine] of profiles) if (mine.length === 1) { let cents = null; try { cents = centsIn(mine[0].fields[PF.total]) ?? 0; } catch (_) { } totals.push({ recordId: mine[0].recordId, player: key, brand: "", cents: cents ?? 0, unread: cents === null }); }
  const low = new Set([...totals.filter(({ unread }) => unread), ...compareTotals({ profiles: totals, lines, old, caseOf: () => null, playerOfCase: ownerOfCase, now }).low].map(({ player }) => player));

  const look = (row) => {
    const alone = rowReason(row, now);
    if (alone) return alone;
    const { fields } = row, names = listOf(fields.Inquiry), player = ownerOf(row), ticked = fields["Claim Secret"] === true;
    let amount, claim;
    try { amount = centsIn(fields["Released amount"]); claim = claimOf({ claimSecret: ticked, inquiry: names, amount: fields["Released amount"] }); } catch (_) { return "unread"; }
    // The old claims only count for a case the claim log does not know, like everywhere else.
    const before = logged.has(row.id) ? null : oldOn.get(row.id), claims = openOn.get(row.id) || (before?.cents > 0 ? [before] : []);
    const hasClaim = ticked || !!amount || claims.length > 0 || !!before, hasInquiry = inquiriesOf(names).length > 0, needsDate = (given(row) && bonusOnly(names).length > 0) || activated(row);
    if (newest.get(row.id) > now - DAY_MS) return "edited";
    if (waits.has(row.id)) return "undo-waits";
    const facts = hub[row.id];
    if (!hasClaim && !hasInquiry && !needsDate) return facts.inquiry === "none" ? "" : "inquiry"; // an empty row
    if (!player) return "player";
    if (!profiles.get(player.key)?.length) return "noprofile";
    const profile = one(player);
    if (!profile) return "twoprofiles";
    const hasDate = (bonus, at) => timeIn(profile.fields[dateColumn(bonus)]) >= Math.max(1, at - MINUTE_MS);

    let dated = claims; // the claims whose own time was compared with the profile
    if (noMoney(row)) {
      const held = ledgerReason(ledger[row.id], claim, true), bonuses = bonusesIn(names), mine = linesOn.get(row.id) || [];
      // The app keeps an entry for every tick, also of RM0 (and --save-old did for the old rows). RM0 and the same bonus as on the
      // row: nothing of it is in Total Claim. Anything else in the ledger keeps the row.
      if (held) return held;
      if (facts.player && facts.player !== player.key) return "owner-other";
      if (mine.length) {
        // The row and the lines say the same bonuses. Each one has its date, not older than its claim.
        const onRow = inquiriesOf(names), claimed = new Set(mine.flatMap(({ inquiry }) => inquiriesOf(inquiryNames(inquiry)).map(({ name }) => name)));
        if (mine.some(({ inquiry }) => !inquiryNames(inquiry).length)) return "claim-nobonus";
        if ([...claimed].some((name) => !onRow.some((one) => one.name === name))) return "claim-bonus";
        if (onRow.some(({ name, column }) => [INTERNAL, "Website bonus"].includes(column) && !claimed.has(name))) return "claim-more";
        // The daily check needs the player of a logged claim when the row is gone.
        if (!facts.player) return "owner-none";
        for (const { inquiry, at } of mine) {
          const its = bonusesIn(inquiryNames(inquiry));
          if (!its.length) return "nodate";
          if (!its.every((bonus) => hasDate(bonus, at))) return "date";
        }
        dated = mine;
      }
      // The tick is what the "Claimed" column reads, whatever the Status says. So its bonus needs its date in the profile.
      if (!bonuses.length) return "nodate";
      if (!mine.length && !bonuses.every((bonus) => hasDate(bonus, row.createdAt))) return "date";
    } else if (hasClaim) {
      // The table and the claim database say the same: the amount, and every claimed bonus is on the row.
      const inRow = new Set(normalizeInquiries(names).map((name) => name.toLowerCase())), sum = claims.reduce((all, { cents }) => all + cents, 0);
      if (!ticked) return "claim-untick";
      if (!claims.length) return noClaim(row);
      if (sum !== (amount ?? 0)) return "claim-amount";
      if (claims.some(({ inquiry }) => !normalizeInquiries(inquiryNames(inquiry)).every((name) => inRow.has(name.toLowerCase())))) return "claim-bonus";
      if (before && before.player !== player.key) return "claim-old";
      if (facts.player !== player.key) return facts.player ? "owner-other" : "owner-none";
      // The player's ledger wrote exactly this claim into Total Claim. The 12hour Booster never goes into it.
      const held = ledgerReason(ledger[row.id], claim, false);
      if (held) return held;
      if (low.has(player.key)) return "total";
      for (const { inquiry, at } of claims) {
        const bonuses = bonusesIn(inquiryNames(inquiry));
        if (!bonuses.length) return "nodate";
        if (!bonuses.every((bonus) => hasDate(bonus, at))) return "date";
      }
    } else if (ledger[row.id]?.pending) return ofLedger("ledger-waits", ledger[row.id]);
    // Every other bonus of a row that says Given: its "Claimed" column must not go back to "no".
    const claimed = new Set(dated.flatMap(({ inquiry }) => bonusesIn(inquiryNames(inquiry))));
    if (given(row) && bonusesIn(names).some((bonus) => !claimed.has(bonus) && !hasDate(bonus, row.createdAt))) return "date";
    if (activated(row) && !hasDate(GRACE_ACTIVATED, row.createdAt)) return "date";
    return hasInquiry ? (["same", "old"].includes(facts.inquiry) ? "" : "inquiry") : facts.inquiry === "none" ? "" : "inquiry";
  };
  return new Map(rows.map((row) => [row.id, look(row)]));
}
