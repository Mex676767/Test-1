// Fills in the date of the last claim of each bonus ("Last 7D", "Grace Activated") in the two Player Profile tables, for the
// claims from before the app wrote these dates by itself. Run it yourself.
//
//   node scripts/bonus-dates.mjs          dry run: how many claims there are for each bonus and table, and how many cells would be
//                                         written. Writes nothing.
//   node scripts/bonus-dates.mjs --save   after a dry run of the last 60 minutes and a typed YES: writes the dates.
//   node scripts/bonus-dates.mjs --save --day-only-ok   the same, also when old claims of December have a day but no time of their case
//
// Where the dates come from:
//   claims              the claim database: the open claims of the claim log (exact time) and the old claims (July to December). A
//                       claim that was undone is left out. An old claim with only a day gets 00:00, one without a date is left out.
//                       An old claim of December with only a day gets the time of its case, when that is from 00:00 of that day to
//                       08:00 of the next one: the day is the day of the shift, and a shift ends at 08:00. When it is not, --save stops.
//                       A case of the claim log whose row is no longer in the December table: the username and brand (nothing
//                       else) come from the two backups of that table. The December table always goes first.
//                       The claim log takes a claim back only when the same agent undoes it. So a claim that is open there, while
//                       its row has no tick at Claim Secret, or a tick for another bonus, can be an undo of another agent. Its row in the December table is there:
//                       left out, so "Claimed" stays what that table says. A claim that the row does not have yet comes by itself (the
//                       app tells the profile Worker), or with a later --save. Its row is only in the backups: the newest one that has it
//                       says. Left out too, but not when the claim is newer than that copy: then it is counted, and shown.
//   ticked by hand      cases of the December table with a bonus and a tick at Claim Secret, but no open claim in the claim
//                       database: the time of the case.
//   Grace Activated     cases with the status "Activated": the time of the case. Not from September and October, where the tables
//                       only know when they were copied. Rows that are no longer in the December table: from five backups of it,
//                       each record ID once, with the time in "Created on". A row that is in the December table counts there only.
//                       "Activated" in an older backup counts also when a newer one has the row with another status; the number of
//                       these is shown. A case that was activated and then claimed has another status now, so it is not in here.
// First it looks if the 18 date columns are in both tables, with the exact names and the type Date. If not, --save stops.
// The profile Worker writes, for each player in the player's own line: a claim or an undo that is made during the run stays right,
// and a newer date is never replaced by an older one. So it can be stopped and run again.
//
// Needs PROFILE_SERVER_URL and PROFILE_SECRET only. It prints bonuses, tables and numbers, never a player. With BONUS_DATES_OUT (a file)
// the same lines go there too.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DATED, DATE_COLUMNS, dateColumn, bonusesIn, GRACE_ACTIVATED, playerOf } from "../functions/_lib/player-profile.js";
import { dayOnly, namesOf } from "../profile-server/src/date-check.js";
import { stopWhenCleaned } from "./case-tables.mjs";
import { goLiveCheck } from "./go-live-check.mjs";
import { createdOn, LEFT_OUT_MONTHS } from "./inquiry-left-out.mjs";

export const DECEMBER = Date.parse("2026-12-01T00:00:00+08:00");
const MONTHS = LEFT_OUT_MONTHS.filter(({ time }) => time).map(({ name, table, time }) => ({ name, table, column: time === "lark" ? "" : time }));
// Copies of the December table with the same record IDs (owner, 31/12/2026), the one to ask first in front.
const BACKUPS = [{ name: "December - Customer approaching backup", table: "tblgf4fwa5s8bwju" }, { name: "December - Customer approaching Copy", table: "tblgN0xcmqFMPGXA" }];
// For the Grace Period activations of removed rows, the newest first (owner, 31/12/2026). "Created on" has the time of the case;
// the created time of such a row is only when the copy was made.
const GRACE_BACKUPS = [{ name: "Backup 28Dec 11PM", table: "tblEOpvf0sBu6tWu" }, { name: "Copy", table: "tblgN0xcmqFMPGXA" }, { name: "Backup -26Dec", table: "tblkJn8WvsOzS8YI" }, { name: "Back up 2", table: "tblLagst7OQ34e25" }, { name: "backup", table: "tblgf4fwa5s8bwju" }];
const LOG_SINCE = Date.parse("2026-12-05T00:00:00+08:00"); // the days the owner counted: ticks without a line in the claim log
const SHIFT_MS = 32 * 3_600_000; // from 00:00 of the day of a shift to its end, 08:00 of the next day (Created Date is that day)
const dayOf = (at) => Math.floor((at + 8 * 3_600_000) / 86_400_000); // in Malaysia
const TABLES = { TC: "Player Profile - TC", ZYRA: "Player Profile - ZYRA" };
const PLAYERS = 50, CASES = 500;
const n = (value) => Number(value || 0).toLocaleString("en-US");
const hasSome = ({ log, hand, act }) => Object.keys(log).length || hand || act; // a case with something to save
const times = (count, one, more = `${one}s`) => `${n(count)} ${count === 1 ? one : more}`;

export async function bonusDates({ url, secret, mode = "dry", dayOnlyOk = false, months = MONTHS, backups = BACKUPS, graceBackups = GRACE_BACKUPS, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  let address;
  try { address = new URL(String(url || "").trim()); } catch (_) { throw new Error("PROFILE_SERVER_URL is empty or not a web address. Set it again in this window."); }
  if (address.protocol !== "https:" && !(address.protocol === "http:" && ["127.0.0.1", "localhost"].includes(address.hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  const base = String(url).trim().replace(/\/+$/, ""), key = String(secret || "").trim();
  if (key.length < 32) throw new Error("PROFILE_SECRET is empty or too short. Set it again in this window.");
  const caseTable = months.at(-1).table; // the table in use
  const lastCheck = goLiveCheck({ part: "bonus-dates", url: base, tables: [...months, ...backups, ...graceBackups].map(({ table }) => table), dryRuns, question, now, log }), dryRun = mode === "save" ? lastCheck.dryRun() : null;

  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${base}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker does not know this PROFILE_SECRET. Set it again in this window.");
      if (response?.status === 404) throw new Error("The profile Worker is still the old version. Deploy it first.");
      if (response?.status === 400 || attempt >= 3) throw new Error(data?.error || `${what}: HTTP ${response?.status}`);
      await pause(2_000 * (attempt + 1)); // everything can safely be asked again
    }
  };
  const pages = async (what, body, mark) => {
    const rows = [];
    let read = 0;
    for (let next = "", more = true; more;) { const page = await ask(what, { ...body, [mark]: next }); rows.push(...page.rows); read += page.read ?? page.rows.length; next = page.next; more = !!next; if (more) await pause(250); }
    return { rows, read };
  };

  await stopWhenCleaned({ url: base, secret: key, fetcher, pause });
  // ---- reading ----
  const on = (await ask("switches")).dates === true;
  if (mode === "save" && !on) throw new Error("PROFILE_BONUS_DATES is not \"on\" in the profile Worker. Nothing was written.");
  const { tables } = await ask("datecolumns"), wrong = tables.flatMap(({ group, problems }) => problems.map((one) => ({ group, ...one })));
  const columnLines = [...tables.map(({ group, right }) => `Date columns in ${TABLES[group]}: ${right} of ${DATE_COLUMNS.length} are right.`),
    ...wrong.map(({ group, column, problem, like }) => `  LOOK, ${TABLES[group]}: ${problem === "type" ? `"${column}" is not of the type Date` : `"${column}" is missing${like ? `. There is a column "${like}": the name must be exactly the same` : ""}`}`)];
  for (const line of columnLines) log(line);
  if (mode === "save" && wrong.length) throw new Error("Not all date columns are right. Nothing was written.");
  log("Reading. This takes a few minutes...");
  const { rows: claims } = await pages("datesource", { what: "claims" }, "after"), { rows: old } = await pages("datesource", { what: "old" }, "after");
  log(`Read ${times(claims.length, "case")} of the claim log and ${times(old.length, "old claim")}.`);
  const { rows: caseRows } = await pages("scan", { what: "cases", table: caseTable }, "pageToken"), cases = new Map(caseRows.map((row) => [row.caseId, row]));
  log(`Read ${times(cases.size, "case")} of Customer Approaching.`);
  // Only whose case it was. Nothing else of a backup row is used (its tick and inquiry are only looked at for the numbers), and it is never a case of its own.
  const owners = [], rowsOf = new Map(), backupOf = async ({ name, table }, body) => {
    let got;
    try { got = await pages("scan", { ...body, table }, "pageToken"); }
    catch (error) { throw new Error(`The backup table "${name}" (${table}) could not be read: ${error.message} Nothing was written.`); }
    if (!got.read) throw new Error(`The backup table "${name}" (${table}) is empty. Nothing was written.`);
    return got;
  };
  for (const { name, table } of backups) {
    const { rows } = await backupOf({ name, table }, { what: "cases" });
    rowsOf.set(table, rows);
    owners.push({ name, found: 0, rows: new Map(rows.filter(({ username }) => username).map(({ caseId, username, brand, claimSecret, inquiry }) => [caseId, { username, brand, claimSecret, inquiry }])) });
    log(`Read ${times(rows.length, "row")} of "${name}".`);
  }
  const activated = [], isGrace = ({ inquiry }) => inquiry.includes("Grace Period");
  const timed = (row, name, column) => {
    const start = Date.parse(`${{ July: "2026-07", August: "2026-08", November: "2026-11", December: "2026-12" }[name]}-01T00:00:00+08:00`), at = column ? createdOn(row.made) : row.createdAt;
    // Not near the month of its table: not the time of the case.
    return { ...row, at: at > 0 && (!column || (at >= start - 31 * 86_400_000 && at < start + 62 * 86_400_000)) ? at : 0 };
  };
  for (const { name, table, column } of months) {
    const { rows, read } = await pages("scan", { what: "activated", table, column }, "pageToken");
    activated.push(...rows.map((row) => timed(row, name, column)));
    log(`Read ${times(read, "case")} of ${name}: ${n(rows.length)} with the status Activated.`);
  }

  const seen = new Set(activated.map(({ caseId }) => caseId)), graceFound = [];
  for (const { name, table } of graceBackups) {
    const { rows, read } = await backupOf({ name, table }, { what: "activated", column: "Created on" }), fresh = rows.filter((row) => isGrace(row) && !cases.has(row.caseId) && !seen.has(row.caseId));
    for (const row of fresh) { seen.add(row.caseId); activated.push({ ...timed(row, "December", "Created on"), backup: true }); }
    graceFound.push({ name, table, found: fresh.length, ids: fresh.map(({ caseId }) => caseId) });
    log(`Read ${times(read, "row")} of "${name}" for the Grace Period activations.`);
  }
  const graceAll = graceFound.reduce((sum, { found }) => sum + found, 0);
  // The scan above gives only the activated rows. Found in an older backup, and a newer one has the same row as something else: claimed
  // since then, or undone. Counted, but shown.
  const copyRows = async (one) => { if (!rowsOf.has(one.table)) rowsOf.set(one.table, (await backupOf(one, { what: "cases" })).rows); return rowsOf.get(one.table); };
  const changed = { all: 0, claimed: 0 }, looked = new Set();
  for (const [i, { name, table }] of graceFound.entries()) { // the newest first: that one says if it was claimed
    const older = new Set(graceFound.slice(i + 1).flatMap(({ ids }) => ids).filter((id) => !looked.has(id)));
    if (!older.size) break;
    for (const { caseId, claimSecret } of await copyRows({ name, table })) if (older.has(caseId)) { looked.add(caseId); changed.all += 1; if (claimSecret) changed.claimed += 1; }
  }

  // ---- whose claims these are ----
  const players = new Map(), counts = new Map(), noColumn = new Map(), only = { all: 0, december: 0, cased: 0 }, left = { noPlayer: 0, noRow: 0, brand: 0 }, unticked = { december: 0, backup: 0 }, otherBonus = { december: 0, backup: 0 };
  let undoneGone = 0;
  const unsureDays = [], doubts = new Map(); // old claims of December without a time; case -> its claims that the row in the backup does not have
  const count = (group, bonus, what) => { const id = `${group}|${bonus}`, one = counts.get(id) || { exact: 0, day: 0, none: 0, hand: 0 }; one[what] += 1; counts.set(id, one); };
  const entry = (player, caseId) => {
    if (!players.has(player.key)) players.set(player.key, { player, cases: new Map() });
    const mine = players.get(player.key).cases;
    if (!mine.has(caseId)) mine.set(caseId, { caseId, log: {} });
    return mine.get(caseId);
  };
  const other = (names) => { for (const name of names) if (!DATED.includes(name)) noColumn.set(name, (noColumn.get(name) || 0) + 1); };
  const logged = new Set(claims.filter(({ open: list }) => list.length).map(({ caseId }) => caseId)), oldCases = new Set(old.map(({ caseId }) => caseId));
  const open = new Map(); // case -> the bonuses the claim database has as claimed
  for (const { caseId, open: list } of claims) {
    open.set(caseId, new Set(list.flatMap(({ inquiry }) => bonusesIn([inquiry]))));
    if (!list.length) { if (!cases.has(caseId)) undoneGone += 1; continue; }
    let row = cases.get(caseId);
    if (!row) { left.noRow += 1; const backup = owners.find(({ rows }) => rows.has(caseId)); if (backup) { backup.found += 1; row = backup.rows.get(caseId); } }
    const player = playerOf(row?.username, row?.brand);
    if (!player) { if (row?.username) left.brand += 1; else left.noPlayer += 1; continue; }
    for (const { inquiry, at } of list) {
      const [bonus] = bonusesIn([inquiry]);
      if (!bonus) { other([inquiry || "(no inquiry)"]); continue; }
      const where = cases.has(caseId) ? "december" : "backup", off = !row.claimSecret ? unticked : !bonusesIn(row.inquiry).includes(bonus) ? otherBonus : null;
      if (off) off[where] += 1;
      if (off && where === "backup") doubts.set(caseId, [...(doubts.get(caseId) || []), { player, bonus, at }]);
      if (off) continue;
      const mine = entry(player, caseId);
      mine.log[bonus] = Math.max(mine.log[bonus] || 0, at);
      count(player.group, bonus, "exact");
    }
  }
  // The claims that the row in the backup does not have: the newest backup with that row says.
  const newest = { ticked: 0, later: 0, not: 0, listed: 0 }, leftOut = [];
  for (const one of new Map([...graceBackups, ...backups].map((backup) => [backup.table, backup])).values()) {
    if (!doubts.size) break;
    const rows = await copyRows(one), copied = rows.reduce((last, { createdAt }) => Math.max(last, createdAt), 0); // its newest row
    for (const { caseId, claimSecret, inquiry } of rows) {
      for (const { player, bonus, at } of doubts.get(caseId) || []) {
        const says = claimSecret && bonusesIn(inquiry).includes(bonus) ? "ticked" : at >= copied ? "later" : "not";
        newest[says] += 1;
        if (says === "not") { leftOut.push({ player, caseId, bonus, at }); continue; }
        const mine = entry(player, caseId);
        mine.log[bonus] = Math.max(mine.log[bonus] || 0, at);
        count(player.group, bonus, "exact");
      }
      doubts.delete(caseId);
    }
  }
  for (const { caseId, username, brand, inquiry, at } of old) {
    const player = playerOf(username, brand), names = namesOf(inquiry), bonuses = bonusesIn(names);
    open.set(caseId, new Set([...(open.get(caseId) || []), ...bonuses]));
    if (!player) { if (username) left.brand += 1; else left.noPlayer += 1; continue; }
    other(bonuses.length ? [] : names.length ? names : ["(no inquiry)"]);
    // A day of December without a time: the case of that shift says when, also when the day is 30/11. Another time, or no case: not guessed.
    let made = 0;
    if (bonuses.length && dayOnly(at)) { only.all += 1; const time = cases.get(caseId)?.createdAt, fits = time >= at && time < at + SHIFT_MS; if (fits || at >= DECEMBER) { only.december += 1; if (fits) { made = time; only.cased += 1; } else unsureDays.push({ key: player.key, bonuses, day: dayOf(at), days: time ? dayOf(time) - dayOf(at) : null }); } }
    for (const bonus of bonuses) {
      count(player.group, bonus, !at ? "none" : dayOnly(at) ? "day" : "exact");
      // The time of a case goes in like one that was ticked by hand: the claim database has 00:00, and the daily check would list it.
      if (made) (entry(player, caseId).hand ||= {})[bonus] = made;
      else if (at) entry(player, caseId).log[bonus] = at;
    }
  }
  // Every ticked case without an open claim in the claim log, and why it does or does not count as ticked by hand.
  const ticked = { old: [0, 0], hand: [0, 0], none: [0, 0], unknown: [0, 0] };
  for (const row of cases.values()) {
    if (!row.claimSecret) continue;
    const player = playerOf(row.username, row.brand), byHand = bonusesIn(row.inquiry).filter((bonus) => !open.get(row.caseId)?.has(bonus));
    if (!logged.has(row.caseId)) {
      const why = byHand.length ? (player && row.createdAt ? "hand" : "unknown") : oldCases.has(row.caseId) ? "old" : "none";
      ticked[why][0] += 1; if (row.createdAt >= LOG_SINCE) ticked[why][1] += 1;
    }
    if (!player || !row.createdAt) continue;
    for (const bonus of byHand) { const mine = entry(player, row.caseId); (mine.hand ||= {})[bonus] = row.createdAt; count(player.group, bonus, "hand"); }
  }
  let notGrace = 0;
  const grace = { tables: 0, backups: 0, noPlayer: 0, noPlayerBackups: 0 };
  for (const { caseId, username, brand, inquiry, at, backup } of activated) {
    const player = playerOf(username, brand);
    if (!isGrace({ inquiry })) { notGrace += 1; continue; }
    if (!player) { grace[backup ? "noPlayerBackups" : "noPlayer"] += 1; continue; }
    grace[backup ? "backups" : "tables"] += 1;
    count(player.group, GRACE_ACTIVATED, at ? "exact" : "none");
    if (at) entry(player, caseId).act = at;
  }

  // For each old claim of December without a time: which way its case is, and if a claim of a later day makes its day unimportant.
  const unknownDays = unsureDays.flatMap(({ key, bonuses, day, days }) => bonuses.map((bonus) => ({ bonus, days,
    later: [...players.get(key).cases.values()].some(({ log: mine, hand }) => [mine[bonus], hand?.[bonus]].some((at) => at && dayOf(at) > day)) })));

  // A claim that was left out because of a backup: the daily check has no row to look at. It knows whose case it is only when something
  // else of that case is saved, and lists the player only when no other claim of the bonus is as new.
  newest.listed = leftOut.filter(({ player, caseId, bonus, at }) => { const mine = players.get(player.key)?.cases; return mine?.has(caseId) && hasSome(mine.get(caseId)) && ![...mine.values()].some(({ log: list, hand }) => (list[bonus] || 0) >= at || (hand?.[bonus] || 0) >= at); }).length;

  // ---- what the profile Worker would do, or does ----
  const groups = [];
  for (const { player, cases: mine } of players.values()) {
    const one = { player: { username: player.username, brand: player.brand }, cases: [...mine.values()].filter(hasSome) }, last = groups.at(-1);
    if (!one.cases.length) continue;
    if (last && last.length < PLAYERS && last.reduce((sum, { cases: list }) => sum + list.length, 0) + one.cases.length <= CASES) last.push(one); else groups.push([one]);
  }
  const all = groups.reduce((sum, group) => sum + group.length, 0);
  const send = async (how, step = () => {}) => {
    const got = { cells: new Map(), all: 0, noRow: 0, several: 0, newer: 0, alone: 0 };
    let done = 0;
    for (const group of groups) {
      const { answers } = await ask("datefill", { players: group, mode: how });
      answers.forEach((answer, i) => {
        const table = playerOf(group[i].player.username, group[i].player.brand).group;
        got.newer += answer.left;
        if (answer.several) got.several += 1; else if (!answer.row) got.noRow += 1;
        else for (const column of answer.columns) { got.cells.set(`${table}|${column}`, (got.cells.get(`${table}|${column}`) || 0) + 1); got.all += 1; }
        if (answer.written === false) got.alone += 1;
      });
      step(done += group.length);
      await pause(how === "save" ? 500 : 100);
    }
    return got;
  };
  const would = on ? await send("check") : null;

  // ---- the numbers ----
  for (const group of ["TC", "ZYRA"]) {
    log(`\n${TABLES[group]}`);
    log(`  ${"".padEnd(28)} exact time   day only   no date   ticked by hand${would ? "   cells to write" : ""}`);
    for (const bonus of [...DATED, GRACE_ACTIVATED]) {
      const one = counts.get(`${group}|${bonus}`) || { exact: 0, day: 0, none: 0, hand: 0 };
      log(`  ${bonus.padEnd(28)} ${n(one.exact).padStart(10)} ${n(one.day).padStart(10)} ${n(one.none).padStart(9)} ${n(one.hand).padStart(16)}${would ? ` ${n(would.cells.get(`${group}|${dateColumn(bonus)}`)).padStart(16)}` : ""}`);
    }
  }
  const sum = (what) => [...counts.values()].reduce((total, one) => total + one[what], 0);
  log(`\nTicked by hand (Claim Secret, but no open claim in the claim database), with the time of the case: ${n(sum("hand"))}`);
  const why = ([all, since]) => `${n(all)} (${n(since)})`, total = Object.values(ticked).reduce(([a, b], [all, since]) => [a + all, b + since], [0, 0]);
  log(`Ticked cases of the December table without an open claim in the claim log: ${why(total)}. In brackets: from 05/12/2026`);
  log(`  in the old claims: ${why(ticked.old)}, ticked by hand: ${why(ticked.hand)}, no bonus with a date column: ${why(ticked.none)}, no player or time: ${why(ticked.unknown)}`);
  log(`Without any date, left out: ${n(sum("none"))}`);
  log(`Old claims with only a day, no time: ${n(only.all)}. They get 00:00${only.cased ? `, but not the ${n(only.cased)} below that get the time of their case` : ""}.`);
  log(`  of these from 01/12/2026 or later: ${n(only.december)}. With the time of their case, in the same shift: ${n(only.cased)}. Not known: ${n(only.december - only.cased)}`);
  for (const { bonus, days, later } of unknownDays) log(`    ${bonus}: ${days === null ? "the case is not in the December table" : `the case is ${times(Math.abs(days), "day")} ${days < 0 ? "before" : "after"} the claim`}, ${later ? "the player has a" : "no"} claim of the same bonus on a later day`);
  if (noColumn.size) log(`Claims of something without a date column, left out: ${[...noColumn].sort((a, b) => b[1] - a[1]).map(([name, amount]) => `${name} ${n(amount)}`).join(", ")}`);
  log(`${unticked.december + unticked.backup ? "LOOK: claims" : "Claims"} that are open in the claim log, but the row has no tick at Claim Secret: ${n(unticked.december)} in the December table, ${n(unticked.backup)} in a backup`);
  log(`${otherBonus.december + otherBonus.backup ? "LOOK: claims" : "Claims"} that are open in the claim log, but the row is ticked for another bonus: ${n(otherBonus.december)} in the December table, ${n(otherBonus.backup)} in a backup`);
  log("  (both: undone by another agent, changed by hand, or not saved in the row). Those in the December table are left out");
  if (unticked.backup + otherBonus.backup) log(`  those in a backup, in the newest backup that has the row: ${n(newest.not)} without the claim, left out; ${n(newest.ticked)} with the claim, counted; ${n(newest.later)} claimed after that copy was made, counted\n  of those left out, the daily check would list: ${n(newest.listed)}`);
  log(`Cases of the claim log with every claim undone that are not in the December table any more: ${n(undoneGone)}`);
  log(`Cases of the claim log that are not in the December table any more: ${n(left.noRow)}. Username and brand found in`);
  for (const { name, found } of owners) log(`  "${name}": ${n(found)}`);
  log(`${left.noPlayer ? "LOOK: claims" : "Claims"} still without a player, left out: ${n(left.noPlayer)}`);
  if (left.brand) log(`Claims of a brand without a profile table, left out: ${n(left.brand)}`);
  if (notGrace) log(`Cases with the status Activated but not the inquiry Grace Period, left out: ${n(notGrace)}`);
  log(`Grace Period activations that are not in the December table any more: ${n(graceAll)}. Found in`);
  for (const { name, found } of graceFound) log(`  "${name}": ${n(found)}`);
  log(`  A newer backup has the row, but not as activated any more: ${n(changed.all)} (claimed: ${n(changed.claimed)}, not claimed: ${n(changed.all - changed.claimed)}). They are counted`);
  log(`Grace Period activations with a player: ${n(grace.tables)} from the tables + ${n(grace.backups)} from the backups = ${n(grace.tables + grace.backups)}. Without a player, or of a brand without a profile table, left out: ${n(grace.noPlayer)} + ${n(grace.noPlayerBackups)}`);
  log("Grace Activated of September and October: left out, these tables do not know the time of a case.");
  if (would) {
    log(`\nPlayers with a date: ${n(all)}. ${n(would.noRow)} of them have no Player Profile row: the app keeps their dates and writes them when the row is there.`);
    if (would.several) log(`LOOK: ${times(would.several, "player")} with 2 or more rows: nothing is written for them.`);
    if (would.newer) log(`Cells that already have a newer date, which stays: ${n(would.newer)}`);
    log(`Cells to write: ${n(would.all)}`);
  } else log(`\nPlayers with a date: ${n(all)}. PROFILE_BONUS_DATES is off, so the cells to write are not counted yet.`);
  const unsure = only.december - only.cased, stop = unsure > 0 && !dayOnlyOk;
  if (stop) log(`\nSTOP: ${times(unsure, "old claim")} from 01/12/2026 or later with only a day, and no case in that same shift. 00:00 can be earlier than the batch of that day. --save does not start: send these numbers to Claude first.`);

  if (wrong.length) log(`\nSTOP: ${times(wrong.length, "date column")} missing or wrong, see the top. --save does not start.`);

  const numbers = [`Old claims with only a day: ${n(only.all)}, from 01/12/2026: ${n(only.december)}, with the time of their case: ${n(only.cased)}`, `Username from a backup: ${owners.map(({ found }) => n(found)).join(" and ")}, still without a player: ${n(left.noPlayer)}`, `Grace Period activations from the backups: ${n(graceAll)}`, `Ticked by hand: ${n(sum("hand"))}`, `Open in the claim log, but not ticked in the row: ${n(unticked.december + unticked.backup)}, ticked for another bonus: ${n(otherBonus.december + otherBonus.backup)}, of these left out: ${n(unticked.december + otherBonus.december + newest.not)}`, `Grace Period activations that a newer backup does not have any more, not claimed: ${n(changed.all - changed.claimed)}`, `Players: ${n(all)}`, `Cells to write: ${would ? n(would.all) : "not counted, the setting is off"}`];
  const answer = { on, wrong, counts, only, hand: sum("hand"), none: sum("none"), players: all, would, noColumn, left, backups: owners.map(({ found }) => found), graceBackups: graceFound.map(({ found }) => found), changed, grace, ticked, unticked, otherBonus, newest, unknownDays, undoneGone, stop };
  if (mode === "dry") {
    if (on) lastCheck.remember(numbers);
    log(`\nDRY RUN: nothing was written.${on ? "" : " Before --save: set PROFILE_BONUS_DATES to \"on\", deploy the profile Worker, and do the dry run again."}`);
    return answer;
  }
  if (stop) throw new Error("Old claims of December have only a day. Nothing was written.");
  await lastCheck.confirm(dryRun, numbers, `This writes ${times(would.all, "date")} into the two Player Profile tables. No other column changes, and no row is added or deleted.`);
  let told = 0;
  const saved = await send("save", (done) => { if (done - told >= 500 || done === all) { told = done; log(`  ${n(done)} of ${n(all)} players`); } });
  // A row that could not be written with the others is written by the app itself, and so is a claim made in between.
  if (saved.alone) { log(`${times(saved.alone, "player")} could not be written together with the others. The app writes them one by one now...`); await pause(3 * 60_000); }
  const after = await send("check");
  await ask("datesfilled", { players: all });
  log(`\nWritten: ${times(saved.all, "date")}.`);
  log(after.all ? `LOOK: ${times(after.all, "cell")} still to write. The app goes on by itself; see Problems on the admin page. You can also run --save again.` : "Checked again: every date is in the profile rows.");
  log("The daily check compares the dates from now on.");
  return { ...answer, saved, after };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = process.argv.slice(2), known = ["--dry-run", "--save", "--day-only-ok"];
  if (options.some((option) => !known.includes(option)) || (options.includes("--dry-run") && options.includes("--save"))) { console.error("Use no option (dry run), --save, or --save --day-only-ok."); process.exit(1); }
  const out = process.env.BONUS_DATES_OUT, keep = (line) => { if (out) try { appendFileSync(out, `${line}\n`); } catch (_) { /* the window shows it */ } };
  bonusDates({ log: (line) => { console.log(line); keep(line); }, url: process.env.PROFILE_SERVER_URL, secret: process.env.PROFILE_SECRET, mode: options.includes("--save") ? "save" : "dry", dayOnlyOk: options.includes("--day-only-ok") })
    .catch((error) => { console.error(`STOPPED: ${error.message}`); keep(`STOPPED: ${error.message}`); process.exitCode = 1; });
}
