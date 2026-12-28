// Player Inquiry: the one-time work before go-live, and the catch-up later. Run it yourself.
//
//   node scripts/inquiry-import.mjs --import     reads the old rows of the Lark Sheet into the app's own database and compares them
//                                                with the Lark table Player Inquiry. Nothing in Lark changes. A second run adds nothing.
//   node scripts/inquiry-import.mjs --test-row   writes ONE test row with the username 0123 at the end of the sheet. Delete it after looking.
//   node scripts/inquiry-import.mjs              dry run: compares the cases with the old rows. Writes nothing.
//   node scripts/inquiry-import.mjs --mark-old   marks the old cases as already counted (only in the app's database), then turns the counting ON.
//                                                Only after a dry run of the last 60 minutes, and after you typed YES.
//   node scripts/inquiry-import.mjs --add        after --mark-old: counts every case that is not counted yet. A second run adds nothing.
//
// PowerShell: $env:PROFILE_SERVER_URL = "https://..." and $env:PROFILE_SECRET = "..." first. Several Customer Approaching tables:
// $env:CA_TABLES = "tblAAA,tblBBB" (the table in use first). A case that is also in a backup copy counts once.
// --sheet-is-right: go on although the table Player Inquiry and the sheet differ; the table then follows the sheet, player by player.
// It prints brands, case IDs, inquiries and numbers, never player names.
import { pathToFileURL } from "node:url";
import { readCaseTables } from "./case-tables.mjs";
import { goLiveCheck, writeThenTurnOn } from "./go-live-check.mjs";
import { inquiriesOf } from "../functions/_lib/inquiry-groups.js";
import { playerOf } from "../functions/_lib/player-profile.js";
import { COUNTED_UNTIL } from "../profile-server/src/inquiries.js";

const CA_TABLE = "tblrvDBbsHjdJ5QX";
export const EXPECTED = { rows: 91_846, count: 108_340 }; // the old data on 28/12/2026
const PART = 5_000, PLAYERS = 50, LISTED = 200;
const VERDICTS = {
  found: "already in the old data", known: "already counted by the app", new: "made after 28/12/2026 22:16: to be counted",
  missing: "older, NOT in the old data: to be counted", changed: "older, the old data has another inquiry for it: old -1, new +1",
  edited: "counted, but the inquiry was changed since: old -1, new +1", several: "more than one old row fits: admin list",
  copy: "the same case in another table: not counted again", none: "no inquiry chosen: nothing to count", skip: "no Player Profile row: not counted",
};
const time = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

export async function inquiryImport({ url, secret, tables = [CA_TABLE], mode = "check", sheetIsRight = false, expected = EXPECTED, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  if (!url || String(secret || "").length < 32) throw new Error("Set PROFILE_SERVER_URL and PROFILE_SECRET first.");
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && !(protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  const lastCheck = goLiveCheck({ part: "inquiries", url, tables, dryRuns, question, now, log });
  const dryRun = mode === "mark" ? lastCheck.dryRun() : null;
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${url.replace(/\/+$/, "")}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      // Every request here can safely be sent again: a sheet line and a case are each counted once.
      if ([400, 401, 404].includes(response?.status) || attempt >= 3 || what === "inquirytestrow") throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(2_000 * (attempt + 1));
    }
  };
  const compareTable = async () => {
    const differs = [], twice = [];
    let rows = 0, missing = 0, pageToken = "";
    do {
      const page = await ask("inquirycompare", { pageToken });
      rows += page.rows; differs.push(...page.differs); twice.push(...page.twice); missing = page.missing; pageToken = page.next;
      await pause(250);
    } while (pageToken);
    log(`Lark table Player Inquiry: ${rows} rows read, ${differs.length} differ from the sheet, ${twice.length} rows are a second row of the same player.`);
    for (const { brand, recordId, table, here } of differs.slice(0, LISTED)) log(`  differs: ${brand} row ${recordId}: table ${table}, sheet ${here}`);
    for (const recordId of twice.slice(0, LISTED)) log(`  second row: ${recordId}`);
    if (missing) log(`  ${missing} players of the sheet have no row in the table. They get one at their next inquiry.`);
    return { rows, differs: differs.length, twice: twice.length, missing };
  };

  if (mode === "import") {
    const totals = { rows: 0, count: 0, added: 0 }, bad = [], names = new Set();
    let differs = 0;
    for (const tab of (await ask("inquirytabs")).tabs) {
      log(`Reading "${tab.title}" (${tab.rows} lines)`);
      for (let from = 1; from <= tab.rows; from += PART) {
        const part = await ask("inquiryimport", { tab: tab.id, from, to: Math.min(tab.rows, from + PART - 1) });
        totals.rows += part.rows; totals.count += part.count; totals.added += part.added; differs += part.differs;
        bad.push(...part.bad.map((line) => `"${tab.title}" line ${line}`)); part.names.forEach((name) => names.add(name));
        if (part.differs) log(`  Lines ${from} to ${from + PART - 1}: ${part.differs} lines say something else than at the first import. Nothing of this part was added.`);
      }
    }
    const kept = await ask("inquiryimported");
    log(`In the sheet:    ${totals.rows} rows, Count adds up to ${totals.count}`);
    log(`In the database: ${kept.rows} rows, Count adds up to ${kept.count} (${totals.added} rows added now, ${kept.players} players)`);
    if (bad.length) log(`NOT IMPORTED, the date, time, inquiry or count could not be read: ${bad.slice(0, 50).join(", ")}`);
    if (names.size) log(`Inquiry names that are not in the list, counted as Internal bonus: ${[...names].join(", ")}`);
    const same = kept.rows === totals.rows && kept.count === totals.count, asExpected = totals.rows === expected.rows && totals.count === expected.count;
    log(same && !bad.length && !differs ? "OK: the sheet and the database are the same." : "STOP: the sheet and the database are not the same. Do not go on.");
    log(asExpected ? `OK: ${expected.rows} rows and ${expected.count} in total, as expected.` : `LOOK: expected were ${expected.rows} rows and ${expected.count} in total.`);
    return { ...totals, kept, bad, differs, same, asExpected, table: await compareTable() };
  }
  if (mode === "test-row") {
    const answer = await ask("inquirytestrow");
    log(`Test row written: "${answer.tab}", line ${answer.line}. Lark gives the username back as ${JSON.stringify(answer.username)}.`);
    log(answer.kept ? "OK: the 0 at the start is kept. Look at the row in Lark, then delete it." : "STOP: the username changed. Do not go on.");
    return answer;
  }

  const switches = await ask("switches");
  if (mode === "add" && !switches.inquiries) throw new Error("Inquiries are not ON yet. Run --mark-old first.");
  if (!(await ask("inquirystatus")).rows) throw new Error("The old rows are not imported yet. Run the script with --import first.");
  // Before anything was written by the app, the table must say the same as the sheet: later the app writes its own totals.
  if (mode === "mark" && !switches.inquiries) {
    const { differs, twice } = await compareTable();
    if ((differs || twice) && !sheetIsRight) throw new Error("The table Player Inquiry and the sheet are not the same (see the list). Correct them, or add --sheet-is-right to let the table follow the sheet.");
  }
  const readAll = async (label, body) => {
    const rows = [];
    let pageToken = "";
    do { const page = await ask("scan", { ...body, pageToken }); rows.push(...page.rows); pageToken = page.next; await pause(250); } while (pageToken);
    log(`Read ${rows.length} rows: ${label}`);
    return rows;
  };
  const { cases, twice, leftOut } = await readCaseTables({ tables, readAll, log });

  const players = new Map(), nameless = new Map();
  let brands = new Map(), totals, listed, names, added;
  const outside = new Map(); // cases that are not sent to the server
  const count = (brand, verdict, cases = 1, added = 0) => { const line = brands.get(brand) || {}; line[verdict] = (line[verdict] || 0) + cases; line.added = (line.added || 0) + added; brands.set(brand, line); };
  const leave = (row, verdict) => { const line = outside.get(row.brand || "(no brand)") || {}; line[verdict] = (line[verdict] || 0) + 1; outside.set(row.brand || "(no brand)", line); };
  for (const row of cases.values()) {
    if (!row.inquiry?.length) { leave(row, "none"); continue; }
    const player = playerOf(row.username, row.brand);
    if (player) { players.set(player.key, { player: { username: player.username, brand: player.brand }, cases: [...(players.get(player.key)?.cases || []), row] }); continue; }
    if (!row.username && row.createdAt < COUNTED_UNTIL && inquiriesOf(row.inquiry).length) nameless.set(row.brand || "(no brand)", [...(nameless.get(row.brand || "(no brand)") || []), row.caseId]);
    else leave(row, "skip");
  }
  const all = [...players.values()];
  // mode "check" writes nothing. --mark-old goes through the cases twice: to look, and after the YES to mark them.
  const goThrough = async (how) => {
    brands = new Map([...outside].map(([brand, line]) => [brand, { ...line }])); totals = Object.fromEntries(Object.keys(VERDICTS).map((verdict) => [verdict, 0])); listed = []; names = new Set(); added = 0;
    for (let i = 0; i < all.length; i += PLAYERS) {
      const some = all.slice(i, i + PLAYERS);
      const answer = await ask("inquirycases", { mode: how, players: some.map(({ player, cases: list }) => ({ player, cases: list.map(({ caseId, createdAt, modifiedAt, inquiry, table }) => ({ caseId, createdAt, modifiedAt, inquiry, table })) })) });
      if (answer.off) throw new Error("Inquiries were turned OFF meanwhile. Run --mark-old, then this again.");
      some.forEach(({ player, cases: list }, p) => list.forEach((row, c) => {
        const { verdict, added: n = 0, names: unknown = [] } = answer.answers[p][c];
        count(player.brand, verdict, 1, n); added += n; unknown.forEach((name) => names.add(name));
        if (["missing", "changed", "several", "edited"].includes(verdict)) listed.push({ verdict, brand: player.brand, caseId: row.caseId, at: row.createdAt, inquiry: inquiriesOf(row.inquiry).map((item) => item.name) });
      }));
    }
    for (const line of brands.values()) for (const verdict of Object.keys(totals)) totals[verdict] += line[verdict] || 0;
  };
  const numbers = () => [
    ...Object.entries(VERDICTS).filter(([verdict]) => totals[verdict]).map(([verdict, words]) => `${totals[verdict]}  ${words}`),
    ...(namelessCount ? [`${namelessCount}  older, with an inquiry but no username: admin list`] : []), `${added}  inquiries to add with --add`,
  ];
  const namelessCount = [...nameless.values()].flat().length;
  await goThrough(mode === "add" ? "add" : "check");
  if (mode === "check") lastCheck.remember(numbers());
  if (mode === "mark") {
    await lastCheck.confirm(dryRun, numbers(), "This marks the old cases as already counted (nothing in Lark changes) and then turns the counting of inquiries ON for good, on both sites.");
    await writeThenTurnOn({
      isOn: async () => (await ask("switches")).inquiries,
      write: async () => { await goThrough("mark"); for (const [brand, caseIds] of nameless) await ask("inquirynameless", { brand, caseIds }); },
      // The last request, and the only one that turns anything ON.
      turnOn: () => ask("inquirygolive", { by: "Go-live script", via: "script" }),
    });
  }
  if (mode === "add") await ask("inquiryadded", { epoch: switches.inquiryEpoch });

  log(`\n${{ check: "DRY RUN: nothing was written.", mark: "The old cases are marked. Nothing in Lark was changed. Inquiries are saved from now on. Run --add next.", add: "Done. The table and the sheet follow within 5 minutes." }[mode]}`);
  for (const [verdict, words] of Object.entries(VERDICTS)) if (totals[verdict]) log(`${String(totals[verdict]).padStart(7)}  ${words}`);
  if (namelessCount) log(`${String(namelessCount).padStart(7)}  older, with an inquiry but no username: admin list`);
  log(`\nInquiries ${mode === "add" ? "added" : "to add with --add"}: ${added}`);
  for (const [brand, line] of [...brands].sort(([a], [b]) => a.localeCompare(b))) if (line.added || line.changed || line.edited || line.several) log(`  ${brand}: +${line.added || 0}${line.changed || line.edited ? `, ${(line.changed || 0) + (line.edited || 0)} changed` : ""}${line.several ? `, ${line.several} for the admin list` : ""}`);
  for (const verdict of ["missing", "changed", "several", "edited"]) {
    const some = listed.filter((item) => item.verdict === verdict);
    if (some.length) log(`\n${VERDICTS[verdict]}:`);
    for (const { brand, caseId, at, inquiry } of some.slice(0, LISTED)) log(`  ${brand}  ${time(at)}  ${caseId}  ${inquiry.join(" + ")}`);
    if (some.length > LISTED) log(`  and ${some.length - LISTED} more`);
  }
  for (const [brand, ids] of nameless) { log(`\nNo username, ${brand}:`); for (const id of ids.slice(0, LISTED)) log(`  ${id}`); }
  if (names.size) log(`\nInquiry names that are not in the list, counted as Internal bonus: ${[...names].join(", ")}`);
  return { mode, totals, added, listed, nameless: namelessCount, names: [...names], twice, leftOut };
}

const MODES = { "--import": "import", "--test-row": "test-row", "--mark-old": "mark", "--add": "add" };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = process.argv.slice(2), wrong = options.filter((option) => !MODES[option] && option !== "--sheet-is-right"), chosen = options.filter((option) => MODES[option]);
  if (wrong.length || chosen.length > 1) { console.error(`Use one of: (nothing) ${Object.keys(MODES).join(" ")}, and --sheet-is-right when needed.`); process.exit(1); }
  inquiryImport({
    url: process.env.PROFILE_SERVER_URL, secret: process.env.PROFILE_SECRET, mode: MODES[chosen[0]] || "check", sheetIsRight: options.includes("--sheet-is-right"),
    ...(process.env.CA_TABLES ? { tables: process.env.CA_TABLES.split(",").map((table) => table.trim()).filter(Boolean) } : {}),
  }).then((result) => { if (result.same === false || result.kept === false) process.exitCode = 1; }, (error) => { console.error(`STOPPED: ${error.message}`); process.exitCode = 1; });
}
