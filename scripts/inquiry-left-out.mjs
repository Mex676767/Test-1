// Players who have a Player Profile row now, but had none when the old inquiry history was copied (28/12/2026 22:16): their
// inquiries from June 2026 on are missing. Run it yourself.
//
//   node scripts/inquiry-left-out.mjs          dry run: how many are missing for each brand and month. Writes nothing.
//   node scripts/inquiry-left-out.mjs --add    after a dry run of the last 60 minutes with the same numbers and the same cases, and
//                                              a typed YES: adds them to the database, the sheet (new lines at the bottom) and the
//                                              table Player Inquiry, and compares. A second run adds nothing.
//
// A player is left out when they have a Player Profile row and not one old line in the sheet. Their cases come from the monthly
// Customer Approaching tables. A case is not counted here when the app has it already (asked by its record ID), or when it is in
// two tables (same record ID, same player and second, or same player, thread and inquiry). What is not certain is kept out of
// the numbers, is never added, and gets a line that starts with LOOK.
// The time of a case is the one the first copy used: the column "Created on" in June, July, August and November, Lark's own
// created time in December (the table in use), and no time in September and October, where "Created on" is the minute the table
// was copied. A case without a time has the first day of its month and "month only", as in the first copy.
//
// Needs PROFILE_SERVER_URL and PROFILE_SECRET, and LARK_APP_ID, LARK_APP_SECRET and LARK_BASE_APP_TOKEN (it only READS Lark
// tables, one call at a time; the profile Worker does the writing). June's table is looked for by its name;
// $env:JUNE_TABLE = "tbl..." sets it by hand. It prints brands, months and numbers, never a player and never a record ID.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { getTenantToken, initEnv, listFields, searchPage, toDisplay } from "../functions/_lib/lark.js";
import { inquiriesOf } from "../functions/_lib/inquiry-groups.js";
import { playerOf } from "../functions/_lib/player-profile.js";
import { COUNTED_UNTIL } from "../profile-server/src/inquiries.js";
import { COPY_ROWS_A_MINUTE, madeAtOnce } from "./case-tables.mjs";
import { dryRunFile, goLiveCheck } from "./go-live-check.mjs";
import { OLD } from "./inquiry-catchup.mjs";
import { chatOf, dateOf, MONTHS } from "./old-claims.mjs";

export const FROM = Date.parse("2026-06-01T00:00:00+08:00");
export const INQUIRY_TABLE = "tblCRhmaNvfJgYVN"; // Player Inquiry, as in profile-server/wrangler.jsonc
const COUNTED = { inquiries: 107, players: 26, brand: "SK", brandInquiries: 103, brandPlayers: 22 }; // the owner, December table, 30/12/2026
const DRY_RUN = { add: 1_340, left: 35 }; // the owner's dry run of 30/12/2026, before the times were right
const NEEDED = ["Username", "Brand", "Inquiry"], WANTED = [...NEEDED, "Thread ID", "link"];
const NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Where the time of a case comes from (owner, 30/12/2026). It is never guessed from how many rows were made in one minute.
const CREATED = "Created on";
export const TIMES = { June: CREATED, July: CREATED, August: CREATED, September: "", October: "", November: CREATED, December: "lark" };
export const LEFT_OUT_MONTHS = MONTHS.map(({ name, table }) => ({ name, table, time: TIMES[name] }));
const PART = 5_000, PLAYERS = 5, CASES = 90, WAIT_MS = 30_000, WAITS = 40, DAY = 86_400_000;
const n = (value) => Number(value || 0).toLocaleString("en-US");
const text = (value) => toDisplay(value).trim();
const monthKey = (name) => `2026-${String(NAMES.indexOf(name) + 1).padStart(2, "0")}`;
const monthStart = (name) => Date.parse(`${monthKey(name)}-01T00:00:00+08:00`);
const monthOf = (ms) => NAMES[new Date(ms + 8 * 3_600_000).getUTCMonth()];
// "Created on" as milliseconds: 0 = empty, NaN = there is something, but it cannot be read.
export function createdOn(value) {
  const plain = text(value), found = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(plain), two = (part) => String(part || 0).padStart(2, "0");
  return found ? Date.parse(`${found[1]}-${two(found[2])}-${two(found[3])}T${two(found[4])}:${found[5]}:${two(found[6])}+08:00`) : dateOf(value);
}
const parts = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
// The same name when a sheet took the zeros off in front, or somebody typed a space.
const loose = (key) => { const [brand, name] = key.split("|"); return `${brand}|${name.replace(/\s+/g, "").replace(/^0+(?=.)/, "")}`; };

// Players, cases and inquiries of a list of { player, names }.
export function sum(list) { return { players: new Set(list.map((one) => one.player.key)).size, cases: list.length, inquiries: list.reduce((all, one) => all + one.names.length, 0) }; }

export async function inquiryLeftOut({ env, mode = "dry", months = LEFT_OUT_MONTHS, oldLines = OLD.lines, inquiryTable = INQUIRY_TABLE, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns = dryRunFile, question, now }) {
  const value = (name) => String(env[name] || "").trim(), url = value("PROFILE_SERVER_URL").replace(/\/+$/, ""), secret = value("PROFILE_SECRET");
  for (const name of ["PROFILE_SERVER_URL", "PROFILE_SECRET", "LARK_APP_ID", "LARK_APP_SECRET", "LARK_BASE_APP_TOKEN"]) if (!value(name)) throw new Error(`${name} is empty. Set it again in this window.`);
  if (secret.length < 32) throw new Error("PROFILE_SECRET is too short. Set it again in this window.");
  let address;
  try { address = new URL(url); } catch (_) { throw new Error("PROFILE_SERVER_URL is not a web address. Set it again."); }
  if (address.protocol !== "https:" && !(address.protocol === "http:" && ["127.0.0.1", "localhost"].includes(address.hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  initEnv({ LARK_APP_ID: value("LARK_APP_ID"), LARK_APP_SECRET: value("LARK_APP_SECRET"), LARK_BASE_APP_TOKEN: value("LARK_BASE_APP_TOKEN") }); // straight to Lark, one call at a time

  const lastCheck = goLiveCheck({ part: "inquiry-left-out", url, tables: [...months.map(({ table }) => table), value("JUNE_TABLE")], dryRuns, question, now, log });
  const dryRun = mode === "add" ? lastCheck.dryRun() : null;

  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${url}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker does not know this PROFILE_SECRET. Set it again in this window.");
      if (response?.status === 404) throw new Error("The profile Worker is still the old version. Deploy it first.");
      if (response?.status === 400 || attempt >= 3) throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(2_000 * (attempt + 1)); // everything can safely be asked again: a case is counted once
    }
  };
  const patient = async (what, read) => {
    for (let attempt = 0; ; attempt++) {
      try { return await read(); }
      catch (error) {
        if (attempt >= 4 || (Number.isFinite(error?.code) && !error.retryable)) throw new Error(`${what}: ${Number.isFinite(error?.code) ? `Lark error ${error.code}` : "no answer from Lark"}. Run it again.`);
        await pause(3_000 * (attempt + 1));
      }
    }
  };
  const readTable = async (name, table, fieldNames) => {
    const rows = [];
    let pageToken = "";
    do {
      const page = await patient(name, () => searchPage(table, [], { pageSize: 500, pageToken, automaticFields: true, fieldNames }));
      rows.push(...page.items); pageToken = page.next; await pause(300);
    } while (pageToken);
    return rows;
  };

  // ---- June: not in the app's list of tables ----
  const june = async () => {
    const byHand = value("JUNE_TABLE");
    if (byHand) { if (!/^tbl[A-Za-z0-9]{6,30}$/.test(byHand)) throw new Error("JUNE_TABLE is not a table ID. It starts with tbl."); return { table: byHand }; }
    const found = [];
    try {
      for (let pageToken = "", more = true; more;) {
        const response = await fetcher(`https://open.larksuite.com/open-apis/bitable/v1/apps/${value("LARK_BASE_APP_TOKEN")}/tables?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, { headers: { Authorization: `Bearer ${await getTenantToken()}` }, signal: AbortSignal.timeout(30_000) });
        const { code, data } = await response.json();
        if (code !== 0) return { why: `Lark did not give the list of tables (error ${code})` };
        found.push(...(data.items || []).filter(({ name }) => /\bjune?\b/i.test(name) && /approach/i.test(name)));
        more = !!data.has_more; pageToken = data.page_token || "";
      }
    } catch (_) { return { why: "Lark did not give the list of tables" }; }
    return found.length === 1 ? { table: found[0].table_id, title: found[0].name } : { why: found.length ? `${found.length} tables have June in their name: ${found.map((one) => one.name).join(", ")}` : "no table with June and Approaching in its name" };
  };

  // Every line of the sheet. old: players with an old line; sums, fresh: per player, all lines and the app's own; cases: per case ID.
  const readSheet = async (end) => {
    const sheet = { old: new Set(), oldLoose: new Set(), sums: new Map(), fresh: new Map(), cases: new Map(), lines: 0 }, add = (map, key, count) => map.set(key, (map.get(key) || 0) + count);
    const { tabs } = await ask("inquirytabs");
    for (const [i, tab] of tabs.entries()) for (let at = 2; at <= tab.rows; at += PART) {
      for (const [line, , brand, username, inquiry, cell, caseId] of (await ask("inquirylines", { tab: tab.id, from: at, to: Math.min(tab.rows, at + PART - 1) })).lines) {
        const isOld = i === 0 && line <= end && !caseId, key = playerOf(username, brand)?.key, count = Number(cell) || 0;
        if (isOld) sheet.lines += 1;
        if (caseId && count > 0) sheet.cases.set(caseId, [...(sheet.cases.get(caseId) || []), inquiry]);
        if (!key) continue;
        add(sheet.sums, key, count);
        if (isOld) { sheet.old.add(key); sheet.oldLoose.add(loose(key)); } else add(sheet.fresh, key, count);
      }
      await pause(200);
    }
    return sheet;
  };
  const readTotals = async () => {
    const totals = new Map();
    for (const { record_id: recordId, fields = {} } of await readTable("Player Inquiry", inquiryTable, ["Username", "Brand", "Total Inquiries", "Last Inquiry", "Last Inquiry Time"])) {
      const key = playerOf(text(fields.Username), text(fields.Brand))?.key, had = totals.get(key);
      if (key) totals.set(key, { recordId, rows: (had?.rows || 0) + 1, total: (had?.total || 0) + (Number(text(fields["Total Inquiries"])) || 0), last: text(fields["Last Inquiry"]), lastAt: Number(text(fields["Last Inquiry Time"])) || 0 });
    }
    return totals;
  };
  const unequal = (sheet, totals) => [...new Set([...sheet.sums.keys(), ...totals.keys()])].filter((key) => (sheet.sums.get(key) || 0) !== (totals.get(key)?.total || 0));

  const look = async () => {
    // ---- who has a profile, and who has old lines ----
    const status = await ask("inquirystatus");
    if (!status.old?.done) throw new Error("The old lines are not all in the database yet, so nothing can be compared.");
    const profiles = new Map();
    for (const group of ["TC", "ZYRA"]) for (let pageToken = "", more = true; more;) {
      const page = await ask("scan", { what: "profiles", group, pageToken });
      for (const row of page.rows) { const player = playerOf(row.username, row.brand); if (player && !profiles.has(player.key)) profiles.set(player.key, { player, createdAt: row.createdAt }); }
      pageToken = page.next; more = !!page.next; await pause(250);
    }
    log(`Read ${n(profiles.size)} players with a Player Profile row.`);
    const end = status.old.all + 1, sheet = await readSheet(end), { old, oldLoose, fresh: counted, lines } = sheet, totalOf = await readTotals(); // right after the sheet, so little can come in between
    log(`Read ${n(lines)} old lines of the sheet.`);
    // With one line too few, a player who has old lines could look left out, and would be counted twice.
    if (lines !== oldLines) throw new Error(`There must be ${n(oldLines)} old lines in the sheet. Nothing can be compared. Send this text to Claude.`);
    const without = [...profiles.values()].filter(({ player }) => !old.has(player.key));

    // ---- every case of the monthly tables that belongs to one of them ----
    const { table: juneTable, title, why } = await june(), notRead = [];
    if (juneTable && months.some(({ table }) => table === juneTable)) throw new Error("JUNE_TABLE is the table of another month.");
    const all12 = juneTable ? [{ name: "June", table: juneTable, time: TIMES.June }, ...months] : months;
    if (!juneTable) notRead.push(`June: ${why}`);
    if (title) log(`June's table: "${title}"`);
    const tables = [];
    for (const { name, table, time } of all12) {
      const names = (await patient(name, () => listFields(table, undefined, { force: true, allowStale: false }))).map((field) => field.field_name), missing = NEEDED.filter((field) => !names.includes(field));
      const column = time === CREATED ? names.find((field) => field.trim().toLowerCase() === CREATED.toLowerCase()) : "";
      if (time === CREATED && !column) missing.push(CREATED);
      if (missing.length) { notRead.push(`${name}: the table has no column ${missing.join(", ")}`); continue; }
      const rows = await readTable(name, table, [...WANTED.filter((field) => names.includes(field)), ...(column ? [column] : [])]);
      // The table in use: a copy of it would have the time of the copy on every row.
      if (time === "lark" && madeAtOnce(rows.map((row) => ({ createdAt: Number(row.created_time) || 0 }))) >= COPY_ROWS_A_MINUTE) { notRead.push(`${name}: this is a copy of the table, so Lark's own created times are not the times of the cases`); continue; }
      const start = monthStart(name), empty = new Set(), odd = new Set(), times = new Map();
      for (const { record_id: id, fields = {}, created_time: made } of rows) {
        const at = column ? createdOn(fields[column]) : time === "lark" ? Number(made) || 0 : 0;
        if (column && !at && !Number.isNaN(at)) empty.add(id);
        // Not readable, or not near the month of the table: not used as a time.
        const fine = at > 0 && (!column || (at >= start - 31 * DAY && at < start + 62 * DAY)); if (column && !fine && !empty.has(id)) odd.add(id);
        times.set(id, fine ? at : 0);
      }
      log(`Read ${n(rows.length)} rows: ${name}. ${column ? `Time from "${column}", empty on ${n(empty.size)}${odd.size ? `, not usable on ${n(odd.size)}` : ""}` : time === "lark" ? "Time from Lark" : "Month only"}`);
      tables.push({ name, table, rows, times, empty, odd });
    }
    const mine = new Map(without.map(({ player }) => [player.key, player])), ids = new Set(), minutes = new Map(), threads = new Map(), rowsOf = new Map(), all = [], later = [];
    let twice = 0, early = 0;
    // The cases with a real time first: when a case is in two tables, the one that knows its time stays.
    const every = tables.flatMap(({ name, table, rows, times, empty, odd }) => rows.map((row) => ({ name, table, row, at: times.get(row.record_id), empty: empty.has(row.record_id), odd: odd.has(row.record_id) })));
    for (const { name, table, at: createdAt, empty, odd, row: { record_id: caseId, fields = {}, last_modified_time: changed } } of [...every.filter(({ at }) => at), ...every.filter(({ at }) => !at)]) {
      const player = playerOf(text(fields.Username), text(fields.Brand)), timed = createdAt > 0;
      if (!player || !mine.has(player.key)) continue;
      const list = inquiriesOf(fields.Inquiry).map((item) => item.name), thread = text(fields["Thread ID"]) || chatOf(String([fields.link].flat()[0]?.link || text(fields.link))).thread;
      rowsOf.set(player.key, [...(rowsOf.get(player.key) || []), { caseId, table, source: name, thread, createdAt, names: list }]);
      if (!list.length) continue;
      if (timed && createdAt < FROM) { early += 1; continue; }
      // Another table has a case of this player in the same second, or in the same minute and not in another chat.
      const minute = `${player.key}|${Math.floor(createdAt / 60_000)}`, near = timed ? minutes.get(minute) || [] : [];
      if (ids.has(caseId) || near.some((other) => other.table !== table && (Math.floor(other.createdAt / 1_000) === Math.floor(createdAt / 1_000) || !(other.thread && thread && other.thread !== thread)))) { twice += 1; continue; }
      const names = thread ? list.filter((inquiry) => { const at = threads.get(`${player.key}|${thread}|${inquiry.toLowerCase()}`); return !at || at === table; }) : list;
      ids.add(caseId);
      if (!names.length) { twice += 1; continue; }
      if (timed) minutes.set(minute, [...near, { table, thread, createdAt }]);
      if (thread) for (const inquiry of names) threads.set(`${player.key}|${thread}|${inquiry.toLowerCase()}`, table);
      const one = { caseId, player: mine.get(player.key), names, createdAt, modifiedAt: Number(changed) || 0, table, source: name, monthOnly: !timed, empty, odd, thread, month: timed ? monthOf(createdAt) : name };
      if (timed && createdAt >= COUNTED_UNTIL) later.push(one); else all.push(one);
    }

    // ---- what the app has already, and what is not certain ----
    const byPlayer = new Map();
    for (const one of all) byPlayer.set(one.player.key, [...(byPlayer.get(one.player.key) || []), one]);
    // A "month only" case without a thread ID, or next to one without: is there a case of the same player in another table that
    // could be the same one? Only a case of that month, or of the month before or after it, can be. No such case: it is in one
    // table only. Two cases with a real time are compared by that time, above.
    const twin = (one) => rowsOf.get(one.player.key).some((other) => {
      if (other.table === one.table || other.caseId === one.caseId || (one.thread && other.thread)) return false;
      const from = monthStart(one.month);
      if (other.createdAt ? !(other.createdAt >= from - 31 * DAY && other.createdAt < from + 62 * DAY) : Math.abs(NAMES.indexOf(other.source) - NAMES.indexOf(one.month)) > 1) return false;
      return !one.thread || other.names.some((name) => one.names.includes(name));
    });
    const known = [], unsure = { name: [], table: [], thread: [], app: [] }, missing = [];
    for (const group of parts([...byPlayer.values()].flatMap((cases) => parts(cases, CASES)), PLAYERS)) {
      const { answers } = await ask("inquiryleftout", { mode: "check", players: group.map(forWorker) });
      group.forEach((cases, p) => cases.forEach((one, c) => {
        const verdict = answers[p][c], { key } = one.player;
        if (["known", "copy"].includes(verdict)) known.push(one);
        else if (oldLoose.has(loose(key))) unsure.name.push(one);
        else if ((totalOf.get(key)?.total || 0) > (counted.get(key) || 0) || totalOf.get(key)?.rows > 1) unsure.table.push(one);
        else if (verdict === "missing") (one.monthOnly && twin(one) ? unsure.thread : missing).push(one);
        else unsure.app.push(one);
      }));
    }

    const code = createHash("sha256").update(missing.map((one) => JSON.stringify([one.caseId, one.player.key, one.monthOnly ? one.month : one.createdAt, one.names])).sort().join("\n")).digest("hex").slice(0, 8);
    return { status, end, sheet, totalOf, without, missing, known, unsure, later, twice, early, notRead, code, unequal: unequal(sheet, totalOf), complete: !notRead.length };
  };
  // Everything that has to be the same at --add. The code stands for the exact list of cases.
  const numbersOf = ({ missing, unsure, code }) => {
    const words = (name, list) => { const { players, cases, inquiries } = sum(list); return `${name.padEnd(10)} ${n(inquiries)} inquiries, ${n(cases)} cases, ${n(players)} players`; };
    return [
      ...[...new Set(missing.map((one) => one.player.brand))].sort().map((brand) => words(brand, missing.filter((one) => one.player.brand === brand))),
      ...NAMES.filter((name) => missing.some((one) => one.month === name)).map((name) => { const list = missing.filter((one) => one.month === name), only = sum(list.filter((one) => one.monthOnly)).inquiries; return `${words(name, list)}: ${n(sum(list).inquiries - only)} with a real time, ${n(only)} month only`; }),
      words("Total", missing), words("Left out", Object.values(unsure).flat()), `List of cases: ${code}`,
    ];
  };
  const show = ({ without, missing, known, unsure, later, twice, early, notRead, totalOf, code, unequal: before0 }) => {
    // ---- the numbers ----
    const table = (heading, keys, of, times = false) => {
      log(`\n${heading.padEnd(12)} players   cases   inquiries${times ? "   real time   month only" : ""}`);
      for (const [name, list] of [...keys.map((key) => [key, missing.filter((one) => of(one) === key)]), ["Total", missing]]) {
        const { players, cases, inquiries } = sum(list), only = sum(list.filter((one) => one.monthOnly)).inquiries;
        log(`  ${name.padEnd(10)} ${n(players).padStart(7)} ${n(cases).padStart(7)} ${n(inquiries).padStart(11)}${times ? ` ${n(inquiries - only).padStart(11)} ${n(only).padStart(12)}` : ""}`);
      }
    };
    const words = (list) => { const { players, inquiries } = sum(list); return `${n(inquiries)} inquiries, ${n(players)} players`; };
    const made = without.filter(({ player }) => missing.some((one) => one.player.key === player.key)), before = made.filter(({ createdAt }) => createdAt && createdAt < COUNTED_UNTIL).length;
    log(`\nMISSING: left out of the first copy, June 2026 to 28/12/2026 22:16`);
    table("By brand", [...new Set(missing.map((one) => one.player.brand))].sort(), (one) => one.player.brand);
    table("By month", NAMES.filter((name) => missing.some((one) => one.month === name)), (one) => one.month, true);
    const empties = NAMES.map((name) => [name, missing.filter((one) => one.empty && one.month === name)]).filter(([, list]) => list.length);
    log(`\n"${CREATED}" is empty, so month only: ${empties.length ? empties.map(([name, list]) => `${name} ${n(sum(list).cases)} cases, ${n(sum(list).inquiries)} inquiries`).join("; ") : "0 cases"}`);
    const odd = missing.filter((one) => one.odd), midnight = missing.filter((one) => !one.monthOnly && (one.createdAt + 8 * 3_600_000) % DAY === 0);
    if (odd.length) log(`LOOK: ${n(odd.length)} cases have a "${CREATED}" that cannot be read or is not near the month of their table, so they are month only.`);
    if (midnight.length) log(`LOOK: ${n(midnight.length)} cases have exactly 00:00:00 as their time. Is that a date without a time?`);
    const december = [...missing, ...known, ...Object.values(unsure).flat()].filter((one) => one.source === "December"), brand = december.filter((one) => one.player.brand === COUNTED.brand);
    log(`\nDecember table, to compare with your count:`);
    log(`  you counted   ${n(COUNTED.inquiries)} inquiries, about ${n(COUNTED.players)} players; ${COUNTED.brand}: ${n(COUNTED.brandInquiries)} inquiries, ${n(COUNTED.brandPlayers)} players`);
    log(`  found here    ${words(december)}; ${COUNTED.brand}: ${words(brand)}`);
    log(`  after 28/12/2026 22:16, not in these numbers (the app counts them itself): ${words(later)}`);
    log(`\nProfile row made after the first copy: ${n(made.length - before)} of the ${n(made.length)} players with something missing${before ? `. LOOK: ${n(before)} had one before it` : ""}.`);
    log(`Not in the numbers, the app has them already: ${words(known)}`);
    log(`Not in the numbers, the same case in two tables: ${n(twice)} cases`);
    if (early) log(`Not in the numbers, made before 1 June 2026: ${n(early)} cases`);
    const byHand = missing.filter((one) => one.modifiedAt >= COUNTED_UNTIL).length;
    if (byHand) log(`LOOK: ${n(byHand)} of the missing cases were changed in Lark after the first copy. If the username or brand was changed there, the case may have been copied under the old name.`);
    if (unsure.name.length) log(`LOOK, not in the numbers: ${words(unsure.name)}: a nearly equal username (zeros in front, a space) has old lines.`);
    if (unsure.table.length) log(`LOOK, not in the numbers: ${words(unsure.table)}: the table Player Inquiry already has a higher total for them than the sheet.`);
    if (unsure.app.length) log(`LOOK, not in the numbers: ${words(unsure.app)}: the app could not compare these cases.`);
    const shown = missing.filter((one) => one.monthOnly && !one.thread), openCases = sum(unsure.thread), sure = sum(shown), all = sum(missing);
    log(`\nMonth only cases where a thread ID is missing: ${n(openCases.cases + sure.cases)}`);
    log(`  in one table only, so they are in the numbers:    ${n(sure.cases)} cases, ${n(sure.inquiries)} inquiries`);
    log(`  could be in two tables, so they are left out:     ${n(openCases.cases)} cases, ${n(openCases.inquiries)} inquiries`);
    if (missing.length) log(`Your dry run before this one: ${n(DRY_RUN.add)} to add, ${n(DRY_RUN.left)} left out. Now: ${n(all.inquiries)} to add, ${n(openCases.inquiries)} left out.${all.inquiries + openCases.inquiries === DRY_RUN.add + DRY_RUN.left ? " Together the same." : ` Together ${n(all.inquiries + openCases.inquiries)}, not ${n(DRY_RUN.add + DRY_RUN.left)}: with real times more cases can be seen in two tables, a case can be from before June, or a player got a profile row since.`}`);
    const people = made.map(({ player }) => ({ now: totalOf.get(player.key), at: missing.filter((one) => one.player.key === player.key && !one.monthOnly).reduce((last, one) => Math.max(last, one.createdAt), 0) }));
    log(`\nIn the sheet: ${n(sum(missing).inquiries)} new lines at the bottom, one for each inquiry, with Count 1 and the Case ID. ${n(sum(missing.filter((one) => one.monthOnly)).inquiries)} of them have the first day of the month and "month only"; the others have the real date and time of the case.`);
    log(`Last Inquiry and Last Inquiry Time: ${n(people.filter(({ now, at }) => at > (now?.lastAt || 0)).length)} players get the newest of these cases, because they have no newer one. ${n(people.filter(({ now, at }) => now?.lastAt && at <= now.lastAt).length)} keep what they have. ${n(people.filter(({ now, at }) => !now?.lastAt && !at).length)} stay empty (only "month only" cases).`);
    log(`Sheet and table Player Inquiry: ${before0.length ? `${n(before0.length)} players do not have the same total` : "the same total for every player"}.`);
    log(`List of cases: ${code}`);
    for (const line of notRead) log(`NOT READ, ${line}.${line.startsWith("June") ? " Its cases are not in these numbers. Set $env:JUNE_TABLE to its table ID and run this again." : ""}`);
  };
  const forWorker = (cases) => ({ player: { username: cases[0].player.username, brand: cases[0].player.brand }, cases: cases.map(({ caseId, createdAt, modifiedAt, names, table, monthOnly, month }) => ({ caseId, modifiedAt, inquiry: names, table, ...(monthOnly ? { month: monthKey(month) } : { createdAt }) })) });

  // Players without the same total in the sheet and the table: only the batch of every 5 minutes, or something else? Both are read
  // again after the next batch. No name: the brand and the two totals are enough to find the row in Lark.
  const explain = async ({ end, unequal: first, missing }) => {
    if (!first.length) return [];
    log(`\n${n(first.length)} players do not have the same total in the sheet and the table. It waits 6 minutes for the next batch and reads both again...`);
    await pause(6 * 60_000);
    const sheet = await readSheet(end), totals = await readTotals(), now = new Set(unequal(sheet, totals)), same = first.filter((key) => now.has(key)), differs = new Map();
    for (let pageToken = "", more = same.length > 0; more;) { const page = await ask("inquirycompare", { pageToken }); page.differs.forEach((one) => differs.set(one.recordId, one)); pageToken = page.next; more = !!page.next; await pause(250); }
    log(`  ${n(first.length - same.length)} were only the normal delay: they are the same now.`);
    const list = same.map((key) => {
      const row = totals.get(key), why = !row ? "no row" : row.rows > 1 ? "two rows" : differs.get(row.recordId)?.waits ? "waits" : differs.has(row.recordId) ? "app" : "old";
      return { brand: key.split("|")[0], sheet: sheet.sums.get(key) || 0, table: row?.total || 0, why, adds: missing.some((one) => one.player.key === key) };
    });
    const WHY = {
      "no row": "NOT a delay: the player has no row in the table", "two rows": "NOT a delay: the player has 2 or more rows in the table", waits: "still the delay: the app has it and writes it with the next batch",
      app: "NOT a delay: the table does not say what the app's database says", old: "NOT a delay, and not from the app: the first copy of the sheet and of the table were not the same, or somebody changed one of them by hand",
    };
    for (const one of list) log(`  ${one.brand.padEnd(6)} sheet ${n(one.sheet)}, table ${n(one.table)}: ${WHY[one.why]}${one.adds ? ". LOOK: this player also has cases to add" : ""}`);
    return list;
  };

  const before = await look(), numbers = numbersOf(before);
  show(before);
  if (mode === "dry") {
    before.explained = await explain(before);
    if (before.complete) lastCheck.remember(numbers);
    log(`\nDRY RUN: nothing was written.${before.complete ? "" : " THE NUMBERS ARE NOT COMPLETE, see NOT READ."}`);
    return before;
  }
  const { missing } = before;
  if (!before.complete) throw new Error("Not every table could be read. Nothing was written.");
  if (JSON.stringify(numbers) !== JSON.stringify(dryRun.numbers)) throw new Error(`NOT THE SAME as the dry run. Nothing was written. Do the dry run again.\nThe dry run said:\n${dryRun.numbers.map((line) => `  ${line}`).join("\n")}\nNow:\n${numbers.map((line) => `  ${line}`).join("\n")}`);
  if (!missing.length) { log("\nNothing is missing. Nothing was written."); return { ...before, added: 0, match: true }; }
  if (before.status.failed) throw new Error("Lark did not take the last inquiries of the app, and they still wait. Nothing was written. Try again later.");
  await lastCheck.confirm(dryRun, numbers, `This adds ${n(sum(missing).inquiries)} inquiries of ${n(sum(missing).cases)} cases to the database, to the sheet (new lines at the bottom) and to the table Player Inquiry. No line is changed or deleted. There is no command that takes them out again.`);

  // ---- the adding: the Worker looks once more at every case ----
  const mine = new Map();
  for (const one of missing) mine.set(one.player.key, [...(mine.get(one.player.key) || []), one]);
  // Kept on this computer, without names: the cases of this run.
  dryRuns.write("inquiry-left-out-added", { cases: [...new Set([...(dryRuns.read("inquiry-left-out-added")?.cases || []), ...missing.map((one) => one.caseId)])] });
  const { batch: earlier } = await ask("inquirystatus"), skipped = [];
  for (const group of parts([...mine.values()].flatMap((cases) => parts(cases, CASES)), PLAYERS)) {
    const { answers } = await ask("inquiryleftout", { mode: "add", players: group.map(forWorker) });
    group.forEach((cases, p) => cases.forEach((one, c) => { if (!["added", "known"].includes(answers[p][c])) skipped.push(one); }));
  }
  log(`\nIn the database: ${n(missing.length - skipped.length)} cases.${skipped.length ? ` LOOK: ${n(skipped.length)} were not added, they changed a moment ago.` : ""} The sheet and the table follow in batches, every 5 minutes. Leave this window open.`);
  for (let i = 0; i < WAITS; i++) { await pause(WAIT_MS); const { waiting, batch } = await ask("inquirystatus"); if (!waiting || (batch && !batch.left && batch.at !== earlier?.at)) break; }

  // ---- the comparison ----
  const compare = async () => {
    const sheet = await readSheet(before.end), totals = await readTotals(), wrong = { cases: 0, totals: 0, last: 0 };
    for (const one of missing) {
      const has = sheet.cases.get(one.caseId) || [];
      if (!skipped.includes(one) && !(has.length === one.names.length && one.names.every((name) => has.some((other) => other.toLowerCase() === name.toLowerCase())))) wrong.cases += 1;
    }
    for (const [key, cases] of mine) {
      const had = before.totalOf.get(key), has = totals.get(key), newest = cases.reduce((last, one) => Math.max(last, one.monthOnly ? 0 : one.createdAt), 0);
      if (has?.rows !== 1 || has.total !== sheet.sums.get(key)) wrong.totals += 1;
      // It is the newer of what the player had and of these cases. An agent may have saved a still newer one meanwhile.
      const minute = (ms) => Math.floor((ms || 0) / 60_000), at = minute(has?.lastAt), wanted = Math.max(minute(had?.lastAt), minute(newest));
      if (at < wanted || (at > wanted && has.lastAt < COUNTED_UNTIL) || (had?.lastAt && has.lastAt === had.lastAt && has.last !== had.last)) wrong.last += 1;
    }
    let differs = 0;
    for (let pageToken = "", more = true; more;) { const page = await ask("inquirycompare", { pageToken }); differs += page.differs.filter((one) => !one.waits).length; pageToken = page.next; more = !!page.next; await pause(250); }
    return { ...wrong, differs, oldLines: sheet.lines, unequal: unequal(sheet, totals).length };
  };
  let got;
  for (let i = 0; i < 3; i++) {
    got = await compare();
    got.match = !got.cases && !got.totals && !got.last && !got.differs && got.oldLines === oldLines;
    if (got.match) break;
    if (i < 2) { log("Not the same yet. It waits 6 minutes for the next batch and reads again..."); await pause(6 * 60_000); }
  }
  const line = (what, wrong) => log(`  ${what.padEnd(58)} ${wrong ? `${n(wrong)} NOT THE SAME` : "OK"}`);
  log("\nChecked:");
  line("Every added case is in the sheet, once", got.cases);
  line("Total of these players, sheet and table Player Inquiry", got.totals);
  line("Last Inquiry did not go back to an older one", got.last);
  line("Table Player Inquiry and the database, all players", got.differs);
  line(`The ${n(oldLines)} old lines of the sheet are all there`, Math.abs(got.oldLines - oldLines));
  log(`  Players without the same total in sheet and table: ${n(got.unequal)} (before: ${n(before.unequal.length)})`);
  log(got.match ? "\nTHEY MATCH." : "\nTHEY DO NOT MATCH YET. Do not run it again now. Send this text to Claude.");
  return { ...before, ...got, added: missing.length - skipped.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.warn = () => {}; // the Lark client's own remarks
  const options = process.argv.slice(2);
  if (options.length > 1 || (options.length && options[0] !== "--add")) { console.error("Use no option (dry run) or --add."); process.exit(1); }
  inquiryLeftOut({ env: process.env, mode: options.length ? "add" : "dry" }).then((got) => { if (got.match === false) process.exitCode = 1; }, (error) => { console.error(`STOPPED: ${error.message}`); process.exitCode = 1; });
}
