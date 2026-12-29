// Bonus Claim Log: the first copy, the check, and the end of the test period. Run it yourself.
//
//   node scripts/claim-log.mjs               the check: rows and total amount of the Base table, the database and the Lark Sheet,
//                                            per month, and every line that is not the same. Changes nothing.
//   node scripts/claim-log.mjs --setup       only looks: can the Worker read the Base table and find the tab? Writes nothing.
//   node scripts/claim-log.mjs --start       copies every old row of the Base table into the database and the sheet, then does the
//                                            check. All three match: after you typed YES, /qa-export reads the database.
//                                            A second run adds only what is missing.
//   node scripts/claim-log.mjs --stop-base   the end of the test period: new lines no longer go to the Base table. Only when
//                                            everything matches, and after you typed YES. The table and its rows stay as they are.
//   node scripts/claim-log.mjs --start-base  goes back: writes to the Base table again, also the lines it missed.
//
// PowerShell: $env:CLAIM_LOG_URL = "https://..." and $env:CLAIM_LOG_SECRET = "..." first. It asks the claim log Worker, so no
// Lark key is needed here. It prints counts, amounts, months and record IDs, never a name or a chat.
import { pathToFileURL } from "node:url";
import { askPerson } from "./go-live-check.mjs";
import { claimAddress } from "../functions/_lib/claim-server.js";

const LISTED = 50, BASE_LIMIT = 20_000, DAY_MS = 86_400_000;
const count = (n) => Number(n).toLocaleString("en-US");
const money = (cents) => `RM ${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

// database: its lines; place: the rows of the Base table or of the sheet, each with the line it belongs to (null = none).
// Lines that came in after `cut` are left out everywhere: they may be on their way.
export function compare(database, place, cut, isBase = false) {
  const lines = new Map(database.map((line) => [line.seq, line])), seen = new Set(), months = new Map(), problems = [];
  let rows = 0, cents = 0, empty = 0;
  const gone = { rows: 0, cents: 0, ids: [] }; // was in the Base table, and somebody deleted it there
  for (const row of place) {
    if (row.empty) { empty += 1; continue; }
    const fits = [{ line: row.line, differs: row.differs }, ...(row.others || [])], { line: seq, differs } = fits.find((one) => one.line !== null && !seen.has(one.line)) || fits[0], line = lines.get(seq);
    if ((line?.created ?? row.created ?? 0) > cut || (seq !== null && !line)) { if (seq !== null) seen.add(seq); continue; }
    rows += 1; cents += row.cents;
    const month = months.get(row.month) || { rows: 0, cents: 0 };
    months.set(row.month, { rows: month.rows + 1, cents: month.cents + row.cents });
    if (seq === null) problems.push(`${row.id}: not in the database`);
    else if (seen.has(seq)) problems.push(`${row.id}: the same line a second time`);
    else if (differs?.length) problems.push(`${row.id}: another value in ${differs.join(", ")}`);
    seen.add(seq);
  }
  const missing = [];
  for (const line of database) if (line.created <= cut && !seen.has(line.seq)) {
    if (isBase && line.inBase) { gone.rows += 1; gone.cents += line.cents; gone.ids.push(line.id); } else missing.push(`${line.id}: in the database, but not here`);
  }
  return { rows, cents, months, empty, gone, problems: [...problems, ...missing] };
}
const totalsOf = (database, cut) => compare(database, database.map((line) => ({ ...line, line: line.seq })), cut);

export async function claimLog({ url, secret, mode = "check", fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, question = askPerson }) {
  const address = claimAddress(url);
  secret = String(secret || "").trim();
  if (!address) throw new Error(`CLAIM_LOG_URL ${String(url || "").trim() ? "is not a web address" : "is empty"}. Set it again. Copy the real address from Cloudflare: Workers & Pages, rtn-claim-log, Domains.`);
  if (secret.length < 32) throw new Error(`CLAIM_LOG_SECRET ${secret ? "is too short (it has 32 characters or more)" : "is empty"}. Set it again.`);
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${address}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker refused the secret: CLAIM_LOG_SECRET here is not the one of the Worker.");
      // Every request here can safely be sent again.
      if ([400, 404].includes(response?.status) || attempt >= 3) throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(2_000 * (attempt + 1));
    }
  };
  const troubleOf = (status) => Object.entries(status.trouble).map(([part, text]) => `  ${part}: ${text}`).join("\n");
  // Sends what still waits; stops when nothing moves any more.
  const settle = async () => {
    let last = -1, still = 0;
    for (;;) {
      const status = await ask("sync"), left = status.waitingBase + status.waitingSheet + status.undos;
      if (!left) return status;
      still = left === last ? still + 1 : 0; last = left;
      if (still >= 5) { log(`Still waiting: ${count(status.waitingSheet)} lines for the sheet, ${count(status.waitingBase)} for the Base table, ${count(status.undos)} undos.\n${troubleOf(status)}`); return status; }
      log(`Sending: ${count(status.waitingSheet)} lines for the sheet, ${count(status.waitingBase)} for the Base table.`);
      await pause(3_000);
    }
  };
  const readAll = async (label, what, key, first) => {
    const rows = [];
    let mark = first;
    do { const page = await ask(what, key ? { [key]: mark } : mark); rows.push(...page.rows); mark = page.next; await pause(200); } while (mark);
    log(`Read ${count(rows.length)} rows: ${label}`);
    return rows;
  };

  const check = async () => {
    const { now: cut } = await ask("status"), status = await settle(); // before the last look at the Base table, so nothing is missed in between
    const base = await readAll("Base table", "comparebase", "pageToken", "");
    const sheet = await readAll("Lark Sheet", "comparesheet", "", { tab: 0, from: 2 });
    const database = await readAll("database", "list", "after", 0);
    const places = { "Base table": compare(database, base, cut, true), Database: totalsOf(database, cut), "Lark Sheet": compare(database, sheet, cut) };
    // After the test period the Base table only has to be IN the database, not the other way round.
    const stopped = status.base !== "on";
    if (stopped) places["Base table"].problems = places["Base table"].problems.filter((text) => !text.endsWith("but not here"));
    const main = places.Database;
    log(`\n${"".padEnd(12)}${"Rows".padStart(10)}${"Total amount".padStart(20)}`);
    for (const [name, { rows, cents }] of Object.entries(places)) log(`${name.padEnd(12)}${count(rows).padStart(10)}${money(cents).padStart(20)}`);
    log("\nPer month (Base table | database | sheet)");
    for (const month of [...new Set(Object.values(places).flatMap(({ months }) => [...months.keys()]))].sort()) log(`  ${month}  ${Object.values(places).map(({ months }) => { const { rows, cents } = months.get(month) || { rows: 0, cents: 0 }; return `${count(rows)} rows, ${money(cents)}`; }).join("  |  ")}`);
    if (places["Base table"].empty) log(`\nThe Base table also has ${count(places["Base table"].empty)} empty rows. They are not copied and not counted.`);
    const { gone } = places["Base table"];
    if (gone.rows && !stopped) log(`\n${count(gone.rows)} rows (${money(gone.cents)}) were deleted in the Base table after they were copied. They are still in the database and the sheet:\n${gone.ids.slice(0, LISTED).map((id) => `  ${id}`).join("\n")}`);
    const same = (place) => place.rows + place.gone.rows === main.rows && place.cents + place.gone.cents === main.cents && !place.problems.length;
    const matches = same(places["Lark Sheet"]) && (stopped ? !places["Base table"].problems.length : same(places["Base table"]));
    for (const name of ["Base table", "Lark Sheet"]) {
      const { problems } = places[name];
      if (problems.length) log(`\n${name}, ${count(problems.length)} lines are not the same:\n${problems.slice(0, LISTED).map((text) => `  ${text}`).join("\n")}${problems.length > LISTED ? "\n  ..." : ""}`);
    }
    log(`\n${matches ? (stopped ? "DATABASE AND SHEET MATCH. The Base table is no longer written to; every row in it is in the database." : gone.rows ? "ALL THREE MATCH, apart from the rows deleted in the Base table." : "ALL THREE MATCH.") : "THEY DO NOT MATCH YET."}`);
    // When is it full?
    const lately = database.filter((line) => line.created > cut - 30 * DAY_MS).map((line) => line.created);
    const perDay = lately.length / Math.max(1, (cut - lately.reduce((a, b) => Math.min(a, b), cut)) / DAY_MS);
    if (perDay > 0) {
      const fullOn = (free) => (free <= 0 ? "now" : day(cut + (free / perDay) * DAY_MS));
      log(`\nAbout ${count(Math.round(perDay))} lines a day.`);
      log(`The sheet's tab holds ${count(status.tabRows)} lines and is full around ${fullOn(status.tabRows - status.tabLines)}. The next tab is then made by itself.`);
      if (!stopped) log(`The Base table stops at ${count(BASE_LIMIT)} rows, around ${fullOn(BASE_LIMIT - base.length)}.`);
    }
    return matches;
  };
  const yes = async (text) => { log(`\n${text}`); if (String(await question("Type YES to go on: ")).trim() !== "YES") throw new Error("Not confirmed. Nothing was changed by this step."); };

  const baseHelp = "Check LARK_APP_ID, LARK_APP_SECRET, LARK_BASE_APP_TOKEN (27 characters) and LARK_TABLE_BONUS_CLAIM_LOG.";
  const sheetHelp = "Check LARK_SHEET_CLAIM_LOG, the Sheets permission of the Lark app, and that the app is added to the sheet with \"can edit\".";

  if (mode === "check") return { matches: await check() };
  if (mode === "setup") {
    const { base, sheet } = await ask("setup"), { copied } = await ask("status");
    log("Worker:      OK, it answers and the secret is right.");
    if (base === "ok") {
      const place = compare([], await readAll("Base table", "comparebase", "pageToken", ""), Infinity), dated = place.months.size - (place.months.has("no date") ? 1 : 0);
      log(`Base table:  ${dated ? "OK, the Worker can read it" : "THE WORKER CAN READ IT, BUT IT DOES NOT LOOK LIKE THE BONUS CLAIM LOG"}. ${count(place.rows)} rows, ${money(place.cents)}.`);
      if (!dated) return { matches: false };
    } else log(`Base table:  NOT OK. ${base}\n             ${baseHelp}`);
    log(sheet === "ok" ? `Lark Sheet:  OK, the Worker can open it and found the tab for claims${copied ? "" : " (Claim Log 1, empty)"}.` : `Lark Sheet:  NOT OK. ${sheet}\n             ${sheetHelp}`);
    log("Nothing was written.");
    return { matches: base === "ok" && sheet === "ok" };
  }
  if (mode === "start") {
    const { base, sheet } = await ask("setup");
    if (base !== "ok") throw new Error(`The Worker cannot read the Base table: ${base}\n${baseHelp} Nothing was copied.`);
    if (sheet !== "ok") throw new Error(`The Worker cannot open the Lark Sheet: ${sheet}\n${sheetHelp} Nothing was copied.`);
    let pageToken = "", rows = 0, added = 0;
    do { const page = await ask("copy", { pageToken }); rows += page.rows; added += page.added; pageToken = page.next; log(`Copied: ${count(rows)} rows read, ${count(added)} new in the database.`); await pause(250); } while (pageToken);
    const matches = await check();
    if (!matches) throw new Error("This run did not switch QA export to the database. Look at the lines above, then run the same command again.");
    if ((await ask("status")).readers) { log("QA export already reads the database."); return { matches }; }
    await yes("From now on QA export will read the claims from the database. The Base table is still written to.");
    await ask("readers", { on: true });
    log("Done: QA export reads the database.");
    return { matches };
  }
  if (mode === "stop-base") {
    if (!(await check())) throw new Error("The Base table is still written to. Only stop when everything matches.");
    await yes("New claims will no longer go to the Base table. No row is deleted.\nCheck first that nothing else still reads it: the Player Profile top-up, your own Google scripts, Lark views and automations.\nA site without the claim log settings still writes its own claims there; they are picked up from it.");
    await ask("basetable", { on: false });
    log("Done: new claims go to the database and the sheet only.");
    return { matches: true };
  }
  if (mode === "start-base") {
    await ask("basetable", { on: true });
    log("The Base table is written to again.");
    return { matches: await check() };
  }
  throw new Error("Unknown option. Use no option, --setup, --start, --stop-base or --start-base.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [option = "--check"] = process.argv.slice(2);
  try { const { matches } = await claimLog({ url: process.env.CLAIM_LOG_URL, secret: process.env.CLAIM_LOG_SECRET, mode: option.replace(/^--/, "") }); if (!matches) process.exitCode = 1; }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
