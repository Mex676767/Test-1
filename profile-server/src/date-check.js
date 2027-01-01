// The dates of the last claim of each bonus, seen from outside the player's ledger (bonus-dates.js): the setting, what
// scripts/bonus-dates.mjs asks for, and the daily check's comparison with the claim database. Nothing here corrects a date.
import { bonusesIn, DATE_COLUMNS, DATED, dateColumn, GRACE_ACTIVATED, playerOf, sameTime, timeIn } from "../../functions/_lib/player-profile.js";
import { replacedRows, SETTLES_MS } from "./claim-totals.js";
import { parts } from "./inquiry-cells.js";

export const datesOn = (env) => String(env.PROFILE_BONUS_DATES || "").trim().toLowerCase() === "on";
const DAY_MS = 86_400_000, GMT8 = 8 * 3_600_000;
export const dayOnly = (at) => at > 0 && (at + GMT8) % DAY_MS === 0; // 00:00:00 in Malaysia: a day without a time
// The inquiry of an old claim is one text, with a comma between two of them.
export const namesOf = (inquiry) => String(inquiry ?? "").split(",").map((name) => name.trim()).filter(Boolean);

export async function askClaims(env, what, input) {
  const answer = await env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input);
  if (!answer?.ok) throw new Error(/is not a function/.test(answer?.error) ? "The claim log Worker is still the old version. Deploy it first." : `The claim database: ${answer?.error || "no answer"}`);
  return answer;
}

// ---- for the script ----
// Are the date columns in both profile tables, with exactly these names and the type Date? Only read, also with the setting off.
//   problem: "missing" (like: a column whose name is nearly the same) or "type"
const DATE_TYPE = 5; // Lark's number for Date; "Date created" and a formula that shows a date cannot be written
export async function checkColumns(lark) {
  const near = (name) => String(name).toLowerCase().replace(/[^a-z0-9&]+/g, ""), tables = [];
  for (const group of ["TC", "ZYRA"]) {
    const fields = await lark.columns(group), problems = [];
    for (const column of DATE_COLUMNS) {
      const found = fields.find((field) => field.field_name === column);
      if (!found) problems.push({ column, problem: "missing", like: fields.find((field) => near(field.field_name) === near(column))?.field_name || "" });
      else if (Number(found.type) !== DATE_TYPE) problems.push({ column, problem: "type" });
    }
    tables.push({ group, right: DATE_COLUMNS.length - problems.length, problems });
  }
  return { tables };
}
// One page of the claim database. claims: the open claims of each case; old: the old claims (July to December).
export async function sourceOfDates(env, { what, after }) {
  if (!["claims", "old"].includes(what)) throw Object.assign(new Error("Unknown page."), { status: 400 });
  const { next, rows } = await askClaims(env, what === "claims" ? "claimdates" : "olddates", { after: String(after || "") }), rowNow = replacedRows(env.DAILY_CHECK_REPLACED);
  return { next, rows: rows.map((row) => ({ ...row, caseId: rowNow(row.caseId) })) };
}
// Up to 50 players. Each ledger says which cells have to change, one call to Lark per table writes them all, and each ledger is
// told how it went. When that call does not work, each player's own write does it, with its own tries.
export async function fillDates({ lark, ledger, players, check }) {
  const ask = (player, what, input) => ledger(player).ask("dateLook", { player, what, ...input });
  const answers = await Promise.all(players.map(({ player, cases }) => ask(player, "fill", { cases, check })));
  if (!check) for (const group of ["TC", "ZYRA"]) {
    const mine = answers.map((answer, i) => ({ ...answer, player: players[i].player })).filter((one) => one.player.group === group && one.recordId && one.columns.length);
    if (!mine.length) continue;
    let ok = true;
    try { await lark.updateMany(group, mine); } catch (error) { ok = false; console.warn("Dates of a group not written together", String(error?.message || error).slice(0, 120)); }
    await Promise.all(mine.map(({ player, recordId, fields }) => ask(player, "filled", { ok, recordId, fields })));
    for (const one of mine) answers[players.findIndex(({ player }) => player.key === one.player.key)].written = ok;
  }
  return { answers: answers.map(({ row, several, columns, left, written }) => ({ row, several, columns, left, ...(check ? {} : { written: written ?? true }) })) };
}

// ---- the daily check ----
const clock = (at) => (at ? new Date(at + GMT8).toISOString().replace(/^(\d+)-(\d+)-(\d+)T(\d+:\d+).*$/, "$3/$2/$1 $4") : "empty");
export const dateText = ({ recordId, columns }) => `The date of the last claim is not the one of the claim database. Player Profile row: ${recordId}. `
  + `${columns.map(({ column, cell, last }) => `${column}: profile ${clock(cell)}, claim database ${clock(last)}`).join("; ")}. Nothing was changed.`;

// The last open claim of every bonus of every player, next to the profile rows.
//   differ  -> [{ recordId, brand, columns: [{ column, cell, last }] }]
//   hand    -> dates of cases where Claim Secret was ticked without the Claim button: right, but not in the claim database
//   gone    -> dates of a claim that is not in the claim database any more: right, the app remembers the claim itself
//   undone  -> dates that are right without the claims that their row in Customer Approaching does not have: no tick at Claim
//              Secret, or a tick for another bonus. The claim log keeps a claim open when another agent undid it.
//   waiting -> players whose dates are still on their way (what cannot be written is on the problem list by itself)
//   woken   -> false when a player with a new profile row could not be asked: the next check begins at the same time again
// newRows: profile rows made after this time. An activation is not in the claim database, so nothing differs for a player who
// has only that one. Its ledger waits for a row (the script found none) and is told here that there is one now.
export async function checkDates({ hub, claims, caseOf, rowNow = (id) => id, now, newRows = now }) {
  const last = new Map(), inRow = new Map(), known = new Set(), fresh = new Set(); // inRow: the same without the claims their row does not have
  const newer = (all, player, bonus, at) => { const mine = all.get(player) || new Map(); if (at > (mine.get(bonus) || 0)) mine.set(bonus, at); all.set(player, mine); };
  const put = (player, bonus, at, has = true) => { newer(last, player, bonus, at); if (has) newer(inRow, player, bonus, at); };
  for (let after = "", more = true; more;) {
    const page = await claims("claimdates", { after }), rows = page.rows.map((row) => ({ ...row, caseId: rowNow(row.caseId) })), players = new Map();
    for (const ids of parts(rows.map((row) => row.caseId), 90)) for (const one of hub.all(`SELECT case_id, player FROM case_players WHERE case_id IN (${ids.map(() => "?").join(", ")})`, ...ids)) players.set(one.case_id, one.player);
    for (const { caseId, open, changedAt } of rows) {
      known.add(caseId);
      const row = caseOf(caseId), player = players.get(caseId) || playerOf(row?.username, row?.brand)?.key;
      if (!player) continue; // the check of the totals lists it
      if (changedAt > now - SETTLES_MS) fresh.add(player); // still on its way to the profile
      for (const { inquiry, at } of open) for (const bonus of bonusesIn([inquiry])) put(player, bonus, at, !row || (row.claimSecret === true && bonusesIn(row.inquiry).includes(bonus)));
    }
    after = page.next; more = !!after;
  }
  for (let after = "", more = true; more;) {
    const page = await claims("olddates", { after });
    for (const { caseId, username, brand, inquiry, at } of page.rows) {
      known.add(rowNow(caseId));
      const player = playerOf(username, brand)?.key;
      if (player && at) for (const bonus of bonusesIn(namesOf(inquiry))) put(player, bonus, at);
    }
    after = page.next; more = !!after;
  }
  const found = { differ: [], hand: 0, gone: 0, undone: 0, waiting: 0, profiles: 0, woken: true }, doubtful = [], added = [];
  for (let after = "", more = true; more;) {
    const rows = hub.all("SELECT record_id, player, brand, username, created_at, gone_at, fields FROM rows WHERE record_id > ? ORDER BY record_id LIMIT 500", after);
    for (const { record_id: recordId, player: key, brand, username, created_at: made, gone_at: gone, fields: kept } of rows) {
      if (gone) continue;
      found.profiles += 1;
      const fields = JSON.parse(kept), mine = last.get(key), columns = differing(fields, mine);
      if (columns.length && !fresh.has(key)) doubtful.push({ recordId, key, brand, username, mine, fields });
      else if (made > newRows && !timeIn(fields[GRACE_ACTIVATED])) added.push({ username, brand });
    }
    after = rows.at(-1)?.record_id || ""; more = rows.length === 500;
  }
  for (const group of parts(added, 25)) for (const { status } of await Promise.allSettled(group.map(async ({ username, brand }) => hub.datesOf(playerOf(username, brand))))) if (status === "rejected") found.woken = false;
  // Only for these players: what their ledger knows, and the row as it is in Lark now (the copy can be an hour old).
  for (const group of parts(doubtful, 25)) for (const one of await Promise.all(group.map(async (item) => ({ ...item, answer: await hub.datesOf(playerOf(item.username, item.brand)) })))) {
    const { answer, mine } = one, rows = inRow.get(one.key);
    if (answer.off || answer.pending) { found.waiting += 1; continue; }
    const right = ({ bonus, cell }) => {
      if (sameTime(cell, rows?.get(bonus) || 0)) return "undone"; // differs only because of such a claim
      const ours = answer.dates[bonus];
      if (!ours || !sameTime(ours.at, cell)) return "";
      return ours.by === "hand" ? "hand" : !known.has(ours.caseId) ? "gone" : "";
    };
    let columns = differing(one.fields, mine);
    const count = { hand: 0, gone: 0, undone: 0 };
    const listed = () => columns.filter((column) => { const why = right(column); if (why) count[why] += 1; return !why; });
    let open = listed();
    if (open.length && found.differ.length < 60) {
      const player = playerOf(one.username, one.brand), live = await hub.lark.get(player, one.recordId).catch((error) => { if (Number(error?.code) === 1254043) return null; throw error; });
      if (!live) continue;
      columns = differing(live, mine); Object.assign(count, { hand: 0, gone: 0, undone: 0 }); open = listed();
    }
    found.hand += count.hand; found.gone += count.gone; found.undone += count.undone;
    if (open.length) found.differ.push({ recordId: one.recordId, brand: one.brand, columns: open.map(({ column, cell, last: at }) => ({ column, cell, last: at })) });
  }
  return found;
}
const differing = (fields, mine) => DATED.map((bonus) => ({ bonus, column: dateColumn(bonus), cell: timeIn(fields[dateColumn(bonus)]), last: mine?.get(bonus) || 0 })).filter(({ cell, last }) => !sameTime(cell, last));
