// The old claims (July to December 2026, the monthly tables) as history in the claim database and in the tab "Old Claims 1".
// Run it yourself.
//
//   node scripts/old-claims.mjs --test     reads 1 row of each monthly table: "OK" or the Lark error code
//   node scripts/old-claims.mjs            dry run: what would be imported, next to the expected numbers. Writes nothing.
//   node scripts/old-claims.mjs --import   after a dry run of the last 60 minutes and after you typed YES: saves the rows in the
//                                          database and in the sheet, then does the check. A second run adds only what is missing.
//   node scripts/old-claims.mjs --check    compares the monthly tables, the database and the sheet. Writes nothing.
//
// The same four with --april-june in front (node scripts/old-claims.mjs --april-june --import) are for April, May and June 2026
// only (old-claims-early.mjs). April and May have one row for each player: one old claim with the total of the month. The dry run
// also says what the daily check and a new profile row would make of them. They are compared with the old claims from July on in
// the claim database and with the December table (it has the claims of the Bonus Claim Log): the tables July to November may be
// deleted. So it needs the claim Worker with "oldclaims", for the dry run too.
//   node scripts/old-claims.mjs --april-june --remove   the way back: takes only these three months out of the database, after YES
//
// Needs LARK_APP_ID, LARK_APP_SECRET and LARK_BASE_APP_TOKEN (it only READS Lark tables), and, except for --test, CLAIM_LOG_URL
// and CLAIM_LOG_SECRET. It never writes to a Lark table, and prints numbers, record IDs and column names, never a player.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { claimAddress } from "../functions/_lib/claim-server.js";
import { initEnv, listFields, searchPage, toDisplay } from "../functions/_lib/lark.js";
import { centsIn } from "../functions/_lib/player-profile.js";
import { stopWhenCleaned } from "./case-tables.mjs";
import { askPerson, goLiveCheck } from "./go-live-check.mjs";
import { centsOfRows, EARLY, PROFILE_TABLES, twins, whatIf } from "./old-claims-early.mjs";

// caseDate: Created Date is the day of the case. In September and October it is only the day the table was copied.
// rows, amounts, cents: what the owner expects (29/12/2026).
export const MONTHS = [
  { name: "July", table: "tblXm48deAlHWlAw", caseDate: true, rows: 2_747, amounts: 1_355, cents: 5_254_150 },
  { name: "August", table: "tblZ9mDW3OOcA951", caseDate: true, rows: 3_563, amounts: 2_083, cents: 7_249_920 },
  { name: "September", table: "tblhWmn8DSHvUo8E", caseDate: false, rows: 3_893, amounts: 2_116, cents: 6_473_700 },
  { name: "October", table: "tbl02hR9F36uTSC9", caseDate: false, rows: 4_649, amounts: 2_664, cents: 10_267_100 },
  { name: "November", table: "tbls7RmkQE9BfNye", caseDate: true, rows: 3_739, amounts: 1_790, cents: 5_948_770 },
  { name: "December", table: "tblrvDBbsHjdJ5QX", caseDate: true, rows: 172, amounts: 168, cents: 677_592 },
];
const WANTED = ["Claim Secret", "Released amount", "Date Claim", "Created Date", "Username", "Brand", "Agent Name", "PIC.", "PIC", "Inquiry", "Chat ID", "Thread ID", "LiveChat Account", "link", "ATL Approved By"];
const NEEDED = ["Claim Secret", "Released amount", "Username"], MONTH_TOTAL = ["Username", "Brand", "Total Claim"];
const TAB_CELLS = 1_990_000, TAB_COLUMNS = 20; // Old Claims 1 has 20 columns or fewer; the limit is Lark's
const LISTED = 30, SAVE_ROWS = 250, SHEET_ROWS = 500;
const count = (n) => Number(n).toLocaleString("en-US");
const money = (cents) => (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const text = (value) => toDisplay(value).trim();
const some = (ids) => `${ids.slice(0, LISTED).join(", ")}${ids.length > LISTED ? ` and ${count(ids.length - LISTED)} more` : ""}`;

// null = empty; NaN = there is something, but it is no number.
export function amountOf(value) {
  const plain = text(value).replace(/^RM/i, "").replace(/[,\s]/g, "");
  return plain === "" ? null : /^-?\d+(\.\d+)?(e-\d+)?$/.test(plain) ? Number(plain) : NaN;
}
// Lark gives a date in milliseconds. 0 = empty; NaN = there is something, but it is no date.
export function dateOf(value) {
  const plain = text(value);
  return plain === "" || plain === "0" ? 0 : /^\d{12,14}$/.test(plain) ? Number(plain) : NaN;
}
// "Created on" as milliseconds: 0 = empty, NaN = there is something, but it cannot be read.
export function createdOn(value) {
  const plain = text(value), found = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(plain), two = (part) => String(part || 0).padStart(2, "0");
  return found ? Date.parse(`${found[1]}-${two(found[2])}-${two(found[3])}T${two(found[4])}:${found[5]}:${two(found[6])}+08:00`) : dateOf(value);
}
// A person column: the English name in Lark, or else the normal name.
export function personOf(value) {
  const list = value && typeof value === "object" && !Array.isArray(value) && "value" in value ? value.value : value;
  return [list].flat().map((one) => (one && typeof one === "object" ? [one.en_name, one.name, one.text].map((name) => String(name ?? "").trim()).find(Boolean) || "" : String(one ?? "").trim())).filter(Boolean).join(", ");
}
// The chat and the thread out of the case's link, for a table without these two columns.
export function chatOf(link) {
  const both = /\/chats\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)/.exec(link), thread = /\/archives\/([A-Za-z0-9]+)/.exec(link);
  return both ? { chat: both[1], thread: both[2] } : { chat: "", thread: thread?.[1] || "" };
}

// tables: [{ month, rows: the records }]; logged: the record IDs in the Bonus Claim Log -> one row for each old claim.
export function collect(tables, logged) {
  const kept = new Map(), found = { noNumber: [], noDate: [], minus: [], twice: new Map(), logged: 0 };
  for (const { month, rows } of tables) for (const { record_id: id, fields = {} } of rows) {
    let amount = amountOf(fields[month.total ? "Total Claim" : "Released amount"]);
    if (month.total) amount = amount === null || Number.isNaN(amount) ? amount : Math.round(amount * 100) / 100; // a formula: 12.300000000000001
    if (Number.isNaN(amount)) { found.noNumber.push(id); amount = null; }
    if (month.total && amount < 0) found.minus.push(id);
    if (amount !== null && amount <= 0) amount = null;
    // The ID gets the month: a table that was copied from the month before has the same record IDs, and both totals count.
    if (month.total) { if (amount !== null) kept.set(`${id}${month.name}`, { month, also: [], amount, claimed: 0, made: 0, fields: { Username: fields.Username, Brand: fields.Brand }, link: chatOf("") }); continue; }
    if (toDisplay(fields["Claim Secret"]) !== "true" && amount === null) continue;
    if (logged.has(id)) { found.logged += 1; continue; }
    const earlier = kept.get(id);
    if (earlier) { // the tables come in the order of the months
      if (earlier.month === month) continue;
      earlier.also.push(month.name);
      const pair = `${earlier.month.name} and ${month.name}`;
      found.twice.set(pair, (found.twice.get(pair) || 0) + 1);
      if (earlier.amount === null) earlier.amount = amount;
      continue;
    }
    const claimed = dateOf(fields["Date Claim"]), made = month.made ? createdOn(fields[month.made]) : month.caseDate ? dateOf(fields["Created Date"]) : 0, link = chatOf(String([fields.link].flat()[0]?.link || text(fields.link)));
    if (Number.isNaN(claimed) || Number.isNaN(made)) found.noDate.push(id);
    kept.set(id, { month, also: [], amount, claimed: claimed || 0, made: made || 0, fields, link });
  }
  const rows = [...kept].map(([id, { month, also, amount, claimed, made, fields, link }]) => ({
    case_id: id, chat: text(fields["Chat ID"]) || link.chat, thread: text(fields["Thread ID"]) || link.thread, account: text(fields["LiveChat Account"]),
    agent: text(fields["Agent Name"]) || personOf(fields["PIC."]) || personOf(fields.PIC), brand: text(fields.Brand), program: "", inquiry: text(fields.Inquiry), amount, at: claimed || made, atl: text(fields["ATL Approved By"]),
    username: text(fields.Username), source: month.name,
    note: [...also.map((name) => `also in ${name} table`), month.total ? "month total, no bonus name" : claimed ? "" : made ? "case date used" : "no date", amount === null ? "no amount" : ""].filter(Boolean).join("; "),
  }));
  const order = new Map(tables.map(({ month }, i) => [month.name, i]));
  rows.sort((a, b) => order.get(a.source) - order.get(b.source) || (a.at || Infinity) - (b.at || Infinity) || (a.case_id < b.case_id ? -1 : 1));
  return { rows, found };
}
const centsOf = (amount) => (amount === null ? null : Math.round(amount * 100));
// [{ source, cents }] -> what each month holds
export function totals(rows, months) {
  const all = new Map(months.map(({ name }) => [name, { rows: 0, amounts: 0, cents: 0 }]));
  for (const { source, cents } of rows) {
    if (!all.has(source)) all.set(source, { rows: 0, amounts: 0, cents: 0 });
    const one = all.get(source);
    one.rows += 1; if (cents !== null) { one.amounts += 1; one.cents += cents; }
  }
  return all;
}
const sumOf = (list) => list.reduce((sum, one) => ({ rows: sum.rows + one.rows, amounts: sum.amounts + one.amounts, cents: sum.cents + one.cents }), { rows: 0, amounts: 0, cents: 0 });
const same = (a, b) => a.rows === b.rows && a.amounts === b.amounts && a.cents === b.cents;
const show = (one) => `${count(one.rows)} / ${count(one.amounts)} / ${money(one.cents)}`;

export async function oldClaims({ env, mode = "dry-run", early = false, months = early ? EARLY : MONTHS, later = MONTHS, newest = MONTHS.at(-1), profileTables = PROFILE_TABLES, reader = null, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  // reader: the jobs Worker (jobs-server/) reads Lark through the profile Worker, and has no keys.
  const { listFields: fieldsOf, searchPage: pageOf } = reader || { listFields, searchPage };
  const lark = reader ? {} : Object.fromEntries(["LARK_APP_ID", "LARK_APP_SECRET", "LARK_BASE_APP_TOKEN"].map((name) => [name, String(env[name] || "").trim()]));
  for (const [name, value] of Object.entries(lark)) if (!value) throw new Error(`${name} is empty. Set it again.`);
  if (!reader) initEnv(lark); // nothing else: the script goes to Lark by itself, one call at a time

  if (mode === "test") {
    let ok = true;
    for (const month of early ? [...months, newest, ...profileTables] : months) {
      try { await pageOf(month.table, [], { pageSize: 1 }); log(`${month.name}: OK`); }
      catch (error) { ok = false; log(`${month.name}: ${Number.isFinite(error?.code) ? `Lark error ${error.code}` : "no answer from Lark"}`); }
      await pause(300);
    }
    return { ok };
  }
  if (!["dry-run", "import", "check", ...(early ? ["remove"] : [])].includes(mode)) throw new Error(`Unknown option. Use no option, --test, --import${early ? ", --check or --remove" : " or --check"}.`);

  const address = claimAddress(env.CLAIM_LOG_URL), secret = String(env.CLAIM_LOG_SECRET || "").trim();
  if (!address) throw new Error("CLAIM_LOG_URL is empty or not a web address. Set it again. You find it in Cloudflare: Workers & Pages, rtn-claim-log, Domains.");
  if (secret.length < 32) throw new Error("CLAIM_LOG_SECRET is empty or too short. Set it again.");
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${address}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker refused the secret: CLAIM_LOG_SECRET here is not the one of the Worker.");
      if (response?.status === 404) throw new Error("The Worker does not know the old claims yet: deploy it again first. Nothing was written.");
      if (response?.status === 400 || attempt >= 3) throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(3_000 * (attempt + 1)); // everything can safely be asked again
    }
  };
  const pages = async (what, first, key) => {
    const rows = [];
    let mark = first;
    do { const page = await ask(what, { [key]: mark }); rows.push(...page.rows); mark = page.next; await pause(200); } while (mark);
    return rows;
  };
  const patient = async (read) => { for (let attempt = 0; ; attempt++) { try { return await read(); } catch (error) { if (attempt >= 4 || (Number.isFinite(error?.code) && !error.retryable)) throw error; await pause(3_000 * (attempt + 1)); } } };
  const readTable = async (month) => {
    const wanted = month.total ? MONTH_TOTAL : [...WANTED, ...(month.made ? [month.made] : [])], needed = month.total ? MONTH_TOTAL : [...NEEDED, ...(month.made ? [month.made] : [])];
    const has = new Set((await patient(() => fieldsOf(month.table, undefined, { force: true }))).map((field) => field.field_name)), missing = wanted.filter((name) => !has.has(name));
    if (missing.some((name) => needed.includes(name))) throw new Error(`${month.name}: the table has no column ${missing.filter((name) => needed.includes(name)).join(", ")}.`);
    const rows = [];
    let pageToken = "";
    do {
      const page = await patient(() => pageOf(month.table, [], { pageToken, fieldNames: wanted.filter((name) => has.has(name)) }));
      rows.push(...page.items); pageToken = page.next;
      await pause(300);
    } while (pageToken);
    log(`Read ${count(rows.length)} rows: ${month.name}${early && month.read ? ` (expected ${count(month.read)}${month.read === rows.length ? "" : ", DIFFERENT"})` : ""}${missing.length ? ` (no column ${missing.join(", ")})` : ""}`);
    return { month, rows };
  };
  const readAll = async () => {
    const tables = [];
    for (const month of months) tables.push(await readTable(month));
    const logged = new Set((await pages("log", "", "pageToken")).map((row) => row.caseId).filter(Boolean));
    log(`Read the Bonus Claim Log: ${count(logged.size)} cases`);
    return early ? withLater(tables, collect(tables, logged)) : collect(tables, logged);
  };
  // April to June: what is in the later months already is left out. all: before that, to compare with the expected numbers.
  const names = new Set(months.map(({ name }) => name)), others = new Set([...MONTHS, ...EARLY].map(({ name }) => name).filter((name) => !names.has(name)));
  const withLater = async (tables, { rows: all, found }) => {
    const database = await pages("oldclaims", "", "after"), old = database.filter(({ source }) => others.has(source)), held = totals(old, later), had = new Set(old.map(({ id }) => id));
    log(`Read the old claims since ${later[0].name} from the claim database: ${show(sumOf([...held.values()]))} (expected ${show(sumOf(later))})`);
    // They are never changed or taken out there. With less than that, a claim could come in twice without anybody seeing it.
    const less = later.filter((month) => ["rows", "amounts", "cents"].some((name) => held.get(month.name)[name] < month[name]));
    if (less.length) throw new Error(`The claim database has less than expected of ${less.map(({ name }) => name).join(", ")}, so the double check is not safe. Nothing was written. Send this text to Claude.`);
    // The claims of the Bonus Claim Log are not among the old claims. They are in the December table, with the player.
    const fresh = collect([await readTable(newest)], new Set()).rows.filter((row) => !had.has(row.case_id));
    const laterRows = [...old.map(({ id, cents, ...row }) => ({ ...row, case_id: id, amount: cents === null ? null : cents / 100 })), ...fresh], here = new Set(laterRows.map((row) => row.case_id));
    const same = all.filter((row) => here.has(row.case_id)), pairs = twins(all.filter((row) => !here.has(row.case_id)), laterRows), out = new Set([...same, ...pairs.sure.map(({ row }) => row)]);
    // Is "Created Date" the day of the case in June too?
    const days = tables.filter(({ month }) => month.made).flatMap(({ month, rows }) => rows.map(({ fields = {} }) => [dateOf(fields["Created Date"]), createdOn(fields[month.made])])).filter(([a, b]) => a && b);
    return { rows: all.filter((row) => !out.has(row)), all, laterRows, database: new Set(database.map(({ id }) => id)), days: { all: days.length, same: days.filter(([a, b]) => Math.floor((a + 28_800_000) / 86_400_000) === Math.floor((b + 28_800_000) / 86_400_000)).length }, found: { ...found, same, pairs } };
  };
  const readProfiles = async () => {
    const rows = [];
    let bad = 0;
    for (const { name, table } of profileTables) {
      const from = rows.length;
      let pageToken = "";
      do {
        const page = await patient(() => pageOf(table, [], { pageToken, automaticFields: true, fieldNames: MONTH_TOTAL }));
        for (const { record_id: recordId, created_time: made, fields = {} } of page.items) {
          try { rows.push({ recordId, createdAt: Number(made) || 0, username: text(fields.Username), brand: text(fields.Brand), cents: centsIn(fields["Total Claim"]) ?? 0 }); } catch (_) { bad += 1; }
        }
        pageToken = page.next;
        await pause(300);
      } while (pageToken);
      log(`Read ${count(rows.length - from)} rows: ${name}`);
    }
    return { rows, bad };
  };
  // Only for April to June: what is left out, and what the app would make of the rest. -> the lines that are shown again before YES
  const reportEarly = async ({ rows, laterRows, database, days, found }) => {
    const { same, pairs: { sure, maybe, own } } = found, shown = (list) => `${count(list.length)} rows (RM${money(centsOfRows(list))})`, pair = (list) => list.length ? `: ${some(list.map(({ row, twin }) => `${row.case_id} = ${twin}`))}` : "";
    log(`\nJune: "Created Date" is the same day as "Created on" in ${count(days.same)} of ${count(days.all)} rows. "Created on" is used.`);
    if (found.minus.length) log(`Total Claim below 0, not taken: ${some(found.minus)}`);
    log(`Left out, the same record ID is in a later month: ${shown(same)}${same.length ? `: ${some(same.map((row) => row.case_id))}` : ""}`);
    log(`Left out, the same claim (thread, amount, inquiry) is in a later month: ${shown(sure.map(({ row }) => row))}${pair(sure)}`);
    log(`LOOK, not left out: same player, amount, inquiry and day in a later month, but not the same thread: ${shown(maybe.map(({ row }) => row))}${pair(maybe)}`);
    log(`The same claim twice inside these months, the app counts it once: ${shown(own.map(({ row }) => row))}`);
    log("");
    const profiles = await readProfiles(), wouldBe = whatIf({ profiles: profiles.rows, early: rows, later: laterRows, now: (now || Date.now)() });
    const gaps = (list, value) => `${count(list.length)} (RM${money(list.reduce((sum, one) => sum + value(one), 0))})`, size = new Set([...database, ...rows.map((row) => row.case_id)]).size;
    const lines = [
      `To import: ${show(sumOf([...totals(rows.map((row) => ({ source: row.source, cents: centsOf(row.amount) })), months).values()]))}`,
      `Daily check, all ${count(profiles.rows.length)} profile rows: Total Claim lower than the claims since July: ${count(wouldBe.before)}. Only because of April to June: ${gaps(wouldBe.fresh, ({ gap }) => gap)}. Lower than before: ${gaps(wouldBe.bigger, ({ gap, was }) => gap - was)}. In the list of today's check: ${count(wouldBe.checked)}`,
      `Players without a profile row: ${count(wouldBe.noRow.players)} (RM${money(wouldBe.noRow.cents)}), ${count(wouldBe.only.players)} of them (RM${money(wouldBe.only.cents)}) have claims from April to June only`,
      `Not for the Player Profile (no username, or a brand without a profile table): ${count(wouldBe.noPlayer.rows)} rows (RM${money(wouldBe.noPlayer.cents)})`,
    ];
    // Stands for exactly these claims: the numbers alone could be the same with another claim.
    lines.push(`List of claims: ${createHash("sha256").update(rows.map((row) => JSON.stringify([row.case_id, row.source, centsOf(row.amount), row.at, row.username, row.brand, row.inquiry])).sort().join("\n")).digest("hex").slice(0, 8)}`);
    for (const line of lines) log(line);
    if (profiles.bad) log(`Total Claim cannot be read in ${count(profiles.bad)} profile rows: left out here.`);
    if (wouldBe.fresh.length) log(`  Profile rows, only because of April to June: ${some(wouldBe.fresh.map((one) => `${one.recordId} RM${money(one.gap)}`))}`);
    if (wouldBe.bigger.length) log(`  Profile rows, lower than before: ${some(wouldBe.bigger.map((one) => `${one.recordId} RM${money(one.gap - one.was)}`))}`);
    log(`The tab "Old Claims 1" would have ${count(size)} lines. With ${TAB_COLUMNS} columns it can have about ${count(Math.floor(TAB_CELLS / TAB_COLUMNS))}.`);
    return { lines, wouldBe };
  };
  const report = ({ all: before, rows: left, found }) => {
    const rows = before || left;
    const mine = totals(rows.map((row) => ({ source: row.source, cents: centsOf(row.amount) })), months), lines = [];
    log("\n              found (rows / with amount / RM)      expected");
    for (const month of months) lines.push(`${month.name.padEnd(10)} ${show(mine.get(month.name)).padEnd(36)} ${show(month).padEnd(30)} ${same(mine.get(month.name), month) ? "OK" : "DIFFERENT"}`);
    const all = sumOf([...mine.values()]), expected = sumOf(months), matches = months.every((month) => same(mine.get(month.name), month));
    lines.push(`${"Total".padEnd(10)} ${show(all).padEnd(36)} ${show(expected).padEnd(30)} ${same(all, expected) ? "OK" : "DIFFERENT"}`);
    for (const line of lines) log(`  ${line}`);
    const notes = (word) => rows.filter((row) => row.note.split("; ").includes(word)).length;
    log(`\nNot taken, they are in the Bonus Claim Log: ${count(found.logged)}`);
    log(`In two tables, kept once: ${[...found.twice].map(([pair, n]) => `${pair} ${count(n)}`).join(", ") || "0"}`);
    log(`Notes: case date used ${count(notes("case date used"))}, no date ${count(notes("no date"))}, no amount ${count(notes("no amount"))}`);
    log(`Usernames that start with 0: ${count(rows.filter((row) => row.username.startsWith("0")).length)}. Without a username: ${count(rows.filter((row) => !row.username).length)}. With a chat or thread ID: ${count(rows.filter((row) => row.chat || row.thread).length)}`);
    const noAgent = rows.filter((row) => !row.agent);
    log(`Without an agent name: ${count(noAgent.length)}${noAgent.length ? ` (${months.map(({ name }) => [name, noAgent.filter((row) => row.source === name).length]).filter(([, n]) => n).map(([name, n]) => `${name} ${count(n)}`).join(", ")})` : ""}`);
    if (found.noNumber.length) log(`Released amount is not a number, taken as "no amount": ${some(found.noNumber)}`);
    if (found.noDate.length) log(`A date could not be read: ${some(found.noDate)}`);
    return { matches, lines };
  };
  const compare = async (rows) => {
    // April to June and the other months do not see each other. A line nobody can place is always shown.
    const everything = await pages("oldlist", "", "after"), sourceOf = new Map(everything.map(({ id, source }) => [id, source]));
    const database = everything.filter(({ source }) => !others.has(source)), sheet = (await pages("oldcompare", 2, "from")).filter(({ id, source }) => !others.has(sourceOf.has(id) ? sourceOf.get(id) : source));
    const here = new Map(rows.map((row) => [row.case_id, row])), saved = new Map(database.map((row) => [row.id, row])), seen = new Set(), problems = [];
    for (const row of rows) { const mine = saved.get(row.case_id); if (!mine) problems.push(`${row.case_id}: not in the database`); else if (mine.cents !== centsOf(row.amount) || mine.at !== row.at || mine.source !== row.source) problems.push(`${row.case_id}: the monthly table now says something else than the database`); }
    const gone = database.filter(({ id }) => !here.has(id)), left = sumOf([...totals(gone, months).values()]);
    for (const { line, id, differs } of sheet) {
      if (differs === null) problems.push(`Sheet line ${line}: not in the database`);
      else if (seen.has(id)) problems.push(`Sheet line ${line}: ${id} is there twice`);
      else if (differs.length) problems.push(`Sheet line ${line}: another value in ${differs.join(", ")}`);
      seen.add(id);
    }
    for (const { id } of database) if (!seen.has(id)) problems.push(`${id}: not in the sheet`);
    const places = [totals(rows.map((row) => ({ source: row.source, cents: centsOf(row.amount) })), months), totals(database, months), totals(sheet, months)];
    log("\n             monthly tables | database | sheet      (rows / with amount / RM)");
    for (const name of new Set(places.flatMap((place) => [...place.keys()]))) log(`  ${String(name || "?").padEnd(10)} ${places.map((place) => show(place.get(name) || sumOf([]))).join("  |  ")}`);
    const [tables, base, tab] = places.map((place) => sumOf([...place.values()])), matches = !problems.length && same(sumOf([tables, left]), base) && same(base, tab);
    log(`  ${"Total".padEnd(10)} ${[tables, base, tab].map(show).join("  |  ")}`);
    if (problems.length) log(`\n${problems.slice(0, LISTED).map((line) => `  ${line}`).join("\n")}${problems.length > LISTED ? `\n  and ${count(problems.length - LISTED)} more` : ""}`);
    if (gone.length) log(`\n${count(gone.length)} rows (${money(left.cents)}) are history here, but no longer in the list of the monthly tables (deleted or changed there, or now in the Bonus Claim Log): ${some(gone.map(({ id }) => id))}`);
    log(`\n${matches ? "ALL THREE MATCH." : "THEY DO NOT MATCH."}`);
    return matches;
  };

  // The way back. A Player Profile total that began with these claims stays as it is.
  const remove = async () => {
    const mine = async () => totals((await pages("oldlist", "", "after")).filter(({ source }) => names.has(source)), months), before = await mine();
    for (const { name } of months) log(`  ${name.padEnd(10)} ${show(before.get(name))}`);
    if (sumOf([...before.values()]).rows) {
      log("\nThese rows are taken out of the claim database. All other months stay. The tables in Lark are not changed.");
      if (String(await (question || askPerson)("Type YES to go on: ")).trim() !== "YES") throw new Error("Not confirmed. Nothing was removed.");
      for (const { name } of months) await ask("oldremove", { source: name });
    }
    const left = sumOf([...(await mine()).values()]).rows, lines = (await pages("oldcompare", 2, "from")).filter(({ source }) => names.has(source)).length;
    log(`\nIn the database now: ${count(left)} rows of these months.`);
    if (lines) log(`In the tab "Old Claims 1": still ${count(lines)} lines. Take them out by hand: filter "Source Table" on ${months.map(({ name }) => name).join(", ")} and delete these lines.`);
    return { matches: !left && !lines, left, lines };
  };

  // Taking the old claims out again does not need the table.
  if (mode !== "remove") await stopWhenCleaned({ url: address, secret, fetcher, pause });
  const check = goLiveCheck({ part: early ? "old-claims-april-june-2" : "old-claims-2", /* 2: a dry run from before the PIC rule does not count */ url: address, tables: months.map((month) => month.table), dryRuns, question, now, log });
  const dryRun = mode === "import" ? check.dryRun() : null;
  if (mode === "import" || mode === "remove") {
    const { sheet, early: known } = await ask("oldsetup");
    // An older Worker would put these months into the dates of the last claims.
    if (early && JSON.stringify(known) !== JSON.stringify(EARLY.map(({ name }) => name))) throw new Error("The claim Worker does not know April, May and June yet: deploy it again first. Nothing was written.");
    if (mode === "import" && sheet !== "ok") throw new Error(`The Worker cannot use the tab for the old claims: ${sheet}`);
  }
  if (mode === "remove") return remove();
  const read = await readAll(), { matches, lines } = report(read);
  if (early && mode !== "check") { const more = await reportEarly(read); lines.push(...more.lines); read.wouldBe = more.wouldBe; }
  if (mode === "dry-run") {
    log(`\nDRY RUN: nothing was written.${matches ? " All numbers are as expected." : " SOME NUMBERS ARE NOT AS EXPECTED. Send this text to Claude before you import."}`);
    check.remember(lines);
    return { matches, ...read };
  }
  if (mode === "check") return { matches: await compare(read.rows), ...read };
  await check.confirm(dryRun, lines, `${matches ? "" : "ATTENTION: some numbers are NOT the ones you expected.\n"}${count(read.rows.length)} old claims go to the database and to the tab "Old Claims 1". Nothing else is changed.`);
  let added = 0, written = 0;
  const logged = [];
  for (let i = 0; i < read.rows.length; i += SAVE_ROWS) { const answer = await ask("oldsave", { rows: read.rows.slice(i, i + SAVE_ROWS) }); added += answer.added; logged.push(...answer.logged); await pause(200); }
  log(`Database: ${count(added)} new, ${count(read.rows.length - added - logged.length)} were already there.`);
  if (logged.length) log(`Came into the Bonus Claim Log meanwhile, not taken: ${some(logged)}`);
  for (let i = 0; i < read.rows.length; i += SHEET_ROWS) { written += (await ask("oldsheet", { ids: read.rows.slice(i, i + SHEET_ROWS).map((row) => row.case_id) })).written; log(`Sheet: ${count(Math.min(i + SHEET_ROWS, read.rows.length))} of ${count(read.rows.length)} done, ${count(written)} new.`); await pause(500); }
  return { matches: await compare(read.rows.filter((row) => !logged.includes(row.case_id))), added, written, ...read };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.warn = () => {}; // the Lark client's own remarks
  const early = process.argv.includes("--april-june"), [option = "--dry-run", ...rest] = process.argv.slice(2).filter((one) => one !== "--april-june");
  try { if (rest.length) throw new Error("Only one option at a time."); const { matches, ok } = await oldClaims({ env: process.env, early, mode: option.replace(/^--/, "") }); if (!(matches ?? ok)) process.exitCode = 1; }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
