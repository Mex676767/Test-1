// Player Inquiry: the go-live, and the catch-up later. Run it yourself.
//
//   node scripts/inquiry-import.mjs --setup    looks if the Worker, the sheet and the table are ready. Writes nothing.
//   node scripts/inquiry-import.mjs            dry run: what is new in Customer Approaching since 28/12/2026 22:16, and what is left
//                                              out and why. Writes nothing.
//   node scripts/inquiry-import.mjs --add      after a dry run of the last 60 minutes and a typed YES: turns the counting ON (it stays
//                                              ON), adds what is new, waits for the sheet and the table, and compares. A second run adds nothing.
//   node scripts/inquiry-import.mjs --compare  only compares Customer Approaching with the sheet and the table. Writes nothing.
//
// The old rows of the sheet come into the app's database by themselves afterwards, a small step at a time (profile-server/src/old-inquiries.js).
//
// PowerShell: $env:PROFILE_SERVER_URL = "https://..." and $env:PROFILE_SECRET = "..." first. Several Customer Approaching tables:
// $env:CA_TABLES = "tblAAA,tblBBB" (the table in use first). A case that is also in a backup copy counts once.
// It prints brands, case IDs, inquiries and numbers, never player names.
import { pathToFileURL } from "node:url";
import { readCaseTables, stopWhenCleaned } from "./case-tables.mjs";
import { goLiveCheck } from "./go-live-check.mjs";
import { inquiriesOf } from "../functions/_lib/inquiry-groups.js";
import { playerOf } from "../functions/_lib/player-profile.js";
import { COUNTED_UNTIL } from "../profile-server/src/inquiries.js";

const CA_TABLE = "tblrvDBbsHjdJ5QX";
export const EXPECTED = { rows: 91_846, count: 108_340 }; // the old lines of the sheet on 28/12/2026
// What the owner counted in Customer Approaching: rows made since then, with and without an inquiry.
export const OWNER = { until: Date.parse("2026-12-29T21:30:00+08:00"), rows: 1_534, filled: 1_410, empty: 124 };
const PART = 5_000, PLAYERS = 50, LISTED = 100, WAIT_MS = 30_000, WAITS = 60;
const FRESH_MS = 10 * 60_000; // a case saved so short ago may still wait for the batch that comes every 5 minutes
const LEFT_OUT = {
  none: "no inquiry chosen yet: added by itself when the agent fills it in", not: "\"No Inquiry\" was chosen: nothing to count",
  noName: "no username in the row", noTable: "a brand without a Player Profile table (AS, for example)", skip: "the player has no Player Profile row", copy: "the same case is there twice (another table): counted once",
};
const time = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
const n = (value) => Number(value || 0).toLocaleString("en-US");
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

export async function inquiryImport({ url, secret, tables = [CA_TABLE], mode = "check", expected = EXPECTED, owner = OWNER, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  if (!url || String(secret || "").length < 32) throw new Error("PROFILE_SERVER_URL or PROFILE_SECRET is empty or too short. Set both again in this window.");
  let address;
  try { address = new URL(url); } catch (_) { throw new Error("PROFILE_SERVER_URL is not a web address. Set it again."); }
  if (address.protocol !== "https:" && !(address.protocol === "http:" && ["127.0.0.1", "localhost"].includes(address.hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  const lastCheck = goLiveCheck({ part: "inquiries-2", url, tables, dryRuns, question, now, log });
  const dryRun = mode === "add" ? lastCheck.dryRun() : null;
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${url.replace(/\/+$/, "")}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker does not know this PROFILE_SECRET. Set it again in this window.");
      if (response?.status === 404) throw new Error("The Worker is still the old version. Deploy it first.");
      // Every request here can safely be sent again: a case is counted once.
      if (response?.status === 400 || attempt >= 3) throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(2_000 * (attempt + 1));
    }
  };
  // The lines of the sheet from `from` on: [line, has a date, brand, username, inquiry, count, case ID].
  const readLines = async ({ id, rows }, from) => {
    const lines = [];
    for (let at = from; at <= rows; at += PART) lines.push(...(await ask("inquirylines", { tab: id, from: at, to: Math.min(rows, at + PART - 1) })).lines);
    return lines;
  };

  if (mode === "setup") {
    const { tab, copy, profiles, end } = await ask("inquirysetup"), { ready, rows } = await ask("inquirystatus");
    log("Worker:            OK, it answers and the secret is right.");
    log(`Sheet:             OK, tab "${tab.title}" can be read, ${n(tab.columns)} columns.`);
    log("Player Inquiry:    OK, the table can be read.");
    log(`Player Profile:    ${copy ? `OK, ${n(profiles)} players.` : "NOT READY: the copy of the two tables is not complete. Wait 10 minutes and run this again."}`);
    const old = (await readLines(tab, 2)).filter(([line, , , , , , caseId]) => line <= end && !caseId), count = old.reduce((sum, line) => sum + (Number(line[5]) || 0), 0), right = old.length === expected.rows && count === expected.count;
    log(`Old lines:         ${right ? "OK" : "LOOK"}, ${n(old.length)} lines, ${n(count)} inquiries (expected ${n(expected.rows)} and ${n(expected.count)}).`);
    log(`Lark's limit:      about ${n(Math.max(0, Math.min(250_000, Math.floor(1_990_000 / tab.columns)) - end))} more lines fit in this tab. Then the app makes "Inquiry Log 2" in the same file.`);
    log(`Counting:          ${ready ? `ON, ${n(rows)} new lines so far.` : "not ON yet."}`);
    log(copy && right ? "\nEVERYTHING IS READY. Nothing was written." : "\nNOT READY YET, see above. Nothing was written.");
    return { ready: copy && right, lines: old.length, count };
  }

  await stopWhenCleaned({ url, secret, fetcher, pause });
  const readAll = async (label, body) => {
    const rows = [];
    let pageToken = "";
    do { const page = await ask("scan", { ...body, pageToken }); rows.push(...page.rows); pageToken = page.next; await pause(250); } while (pageToken);
    log(`Read ${n(rows.length)} rows: ${label}`);
    return rows;
  };

  // ---- Customer Approaching: every row made since 28/12/2026 22:16, and what happens with it ----
  const look = async (how) => {
    const { cases, twice } = await readCaseTables({ tables, readAll, log });
    const fresh = [...cases.values()].filter((row) => row.createdAt >= COUNTED_UNTIL), edited = [...cases.values()].filter((row) => row.createdAt < COUNTED_UNTIL && row.modifiedAt >= COUNTED_UNTIL && row.inquiry?.length);
    const result = { rows: fresh.length, filled: fresh.filter((row) => row.inquiry?.length).length, inquiries: 0, left: Object.fromEntries(Object.keys(LEFT_OUT).map((why) => [why, { rows: 0, inquiries: 0 }])), brands: new Map(), names: new Set(), counted: new Map(), already: 0, toAdd: 0, changed: 0, old: edited.length, twice };
    const upTo = fresh.filter((row) => row.createdAt < owner.until + 60_000);
    result.owner = { rows: upTo.length, filled: upTo.filter((row) => row.inquiry?.length).length };
    const leave = (row, why) => { result.left[why].rows += 1; result.left[why].inquiries += inquiriesOf(row.inquiry).length; };
    const players = new Map();
    for (const row of [...fresh, ...edited]) {
      const isNew = row.createdAt >= COUNTED_UNTIL, player = playerOf(row.username, row.brand), list = inquiriesOf(row.inquiry);
      if (isNew) result.inquiries += list.length;
      if (!row.inquiry?.length) leave(row, "none");
      else if (!list.length && isNew) leave(row, "not");
      else if (!player) { if (isNew) leave(row, row.username ? "noTable" : "noName"); }
      else players.set(player.key, { player: { username: player.username, brand: player.brand }, cases: [...(players.get(player.key)?.cases || []), row] });
    }
    const all = [...players.values()].flatMap(({ player, cases: list }) => Array.from({ length: Math.ceil(list.length / 90) }, (_, i) => ({ player, cases: list.slice(i * 90, (i + 1) * 90) })));
    for (let i = 0; i < all.length; i += PLAYERS) {
      const some = all.slice(i, i + PLAYERS);
      const answer = await ask("inquirycases", { mode: how, players: some.map(({ player, cases: list }) => ({ player, cases: list.map(({ caseId, createdAt, modifiedAt, inquiry, table }) => ({ caseId, createdAt, modifiedAt, inquiry, table })) })) });
      if (answer.off) throw new Error("The counting is not ON. Run --add.");
      some.forEach(({ player, cases: list }, p) => list.forEach((row, c) => {
        const { verdict, names = [] } = answer.answers[p][c], mine = inquiriesOf(row.inquiry);
        names.forEach((name) => result.names.add(name));
        if (row.createdAt < COUNTED_UNTIL) return; // looked at by the app itself, when the old rows are in
        if (verdict === "skip" || verdict === "copy") return leave(row, verdict);
        const brand = result.brands.get(player.brand) || { rows: 0, inquiries: 0 };
        brand.rows += 1; brand.inquiries += mine.length; result.brands.set(player.brand, brand);
        result.counted.set(row.caseId, { row, names: mine.map((item) => item.name) });
        if (verdict === "known") result.already += mine.length; else if (verdict === "edited") result.changed += 1; else result.toAdd += mine.length;
      }));
    }
    return result;
  };
  const wanted = (result) => [...result.counted.values()].reduce((sum, item) => sum + item.names.length, 0);
  // Short lines, without anything that changes by itself between the dry run and the YES except the counts.
  const numbers = (result) => [
    `${n(result.rows)} rows made since 28/12/2026 22:16, ${n(result.filled)} with an inquiry`,
    `${n(result.inquiries)} inquiries in them (a row can have two)`,
    ...Object.entries(LEFT_OUT).filter(([why]) => result.left[why].rows).map(([why, words]) => `left out: ${n(result.left[why].rows)} rows, ${n(result.left[why].inquiries)} inquiries: ${words}`),
    `${n(wanted(result))} inquiries for the sheet and the table: ${n(result.toAdd)} to add${result.changed ? `, ${n(result.changed)} changed rows` : ""}, ${n(result.already)} are counted already`,
  ];
  const show = (result) => {
    log("");
    for (const line of numbers(result)) log(line);
    const { rows, filled } = result.owner, right = rows === owner.rows && filled === owner.filled;
    log(`\nYour check, rows made up to ${time(owner.until)}:   rows / with inquiry / without`);
    log(`  you counted      ${n(owner.rows)} / ${n(owner.filled)} / ${n(owner.empty)}`);
    log(`  now              ${n(rows)} / ${n(filled)} / ${n(rows - filled)}   ${right ? "OK" : rows === owner.rows && filled > owner.filled ? "OK, agents filled in some since" : "NOT THE SAME: rows were deleted, or your count was at another minute"}`);
    log("\nFor the sheet, by brand (rows / inquiries):");
    for (const [brand, line] of [...result.brands].sort(([a], [b]) => a.localeCompare(b))) log(`  ${brand.padEnd(8)} ${n(line.rows)} / ${n(line.inquiries)}`);
    if (result.old) log(`\n${n(result.old)} older rows (made before 28/12/2026 22:17) were saved again since. The app compares them by itself when all old lines are in its database, so none is counted twice.`);
    if (result.names.size) log(`\nInquiry names that are not in the list, counted as Internal bonus: ${[...result.names].join(", ")}`);
  };

  // ---- the comparison: Customer Approaching, the sheet, the table Player Inquiry ----
  const compare = async (known) => {
    const from = Date.now(), status = await ask("inquirystatus");
    if (!status.old) throw new Error("The counting is not ON yet. Run --add first.");
    const result = known || await look("check"), lines = [], { tabs } = await ask("inquirytabs");
    for (const [i, tab] of tabs.entries()) lines.push(...await readLines(tab, i ? 2 : status.old.all + 2));
    const inSheet = new Map();
    let without = 0;
    for (const [, dated, brand, username, inquiry, count, caseId] of lines) {
      if (!caseId) { without += 1; continue; }
      const list = inSheet.get(caseId) || []; inSheet.set(caseId, list);
      for (let k = 0; k < Number(count); k++) list.push({ dated, brand, username, inquiry });
    }
    const missing = [], different = [], total = [...inSheet.values()].reduce((sum, list) => sum + list.length, 0);
    let matched = 0, more = 0;
    const fresh = { rows: 0, inquiries: 0 };
    for (const [caseId, { row, names }] of result.counted) {
      const list = inSheet.get(caseId) || [];
      const right = list.length === names.length && names.every((name) => list.some((line) => same(line.inquiry, name))) && list.every((line) => line.dated && same(line.brand, row.brand) && same(line.username, row.username.trim()));
      if (right) matched += names.length;
      else if (row.modifiedAt > from - FRESH_MS) { fresh.rows += 1; fresh.inquiries += names.length; }
      else (list.length < names.length ? missing : different).push({ caseId, brand: row.brand, wanted: names, has: list.map((line) => line.inquiry) });
    }
    // Not an error: the app never takes a counted inquiry away when a claim is undone or a row is deleted.
    for (const [caseId, list] of inSheet) if (!result.counted.has(caseId)) more += list.length;
    const table = { players: 0, differs: [], gone: [], twice: 0, waits: 0 }, seen = new Set(), differs = [];
    for (let pageToken = "", go = true; go;) {
      const page = await ask("inquirycompare", { pageToken });
      page.seen.forEach((id) => seen.add(id)); differs.push(...page.differs);
      if (!page.next) for (const person of page.people) {
        table.players += 1;
        if (person.twice) table.twice += 1; else if (person.waits) table.waits += 1; else if (!seen.has(person.recordId)) table.gone.push(person);
      }
      pageToken = page.next; go = !!page.next; await pause(250);
    }
    table.differs = differs.filter((one) => !one.waits);
    const { failed } = await ask("inquirystatus"); // the last batches did not get through to Lark
    const match = !missing.length && !different.length && !table.differs.length && !table.gone.length && !table.twice && !failed;
    return { result, match, matched, total, more, without, missing, different, table, fresh, failed };
  };
  const showCompare = ({ result, match, matched, total, more, without, missing, different, table, fresh, failed }) => {
    const wrong = table.differs.length + table.gone.length + table.twice;
    log("\n                                       inquiries");
    log(`Customer Approaching (to be counted)   ${n(wanted(result))}`);
    log(`Sheet, the same cases                  ${n(matched)}   ${missing.length || different.length ? "NOT THE SAME" : "OK"}`);
    if (fresh.rows) log(`Saved in the last 10 minutes           ${n(fresh.inquiries)}   OK, they come with the next batch`);
    if (more) log(`Sheet, other cases                     ${n(more)}   kept: the row was deleted, a claim was undone, or an older case`);
    log(`Sheet, all new lines                   ${n(total)}`);
    log(`Player Inquiry table                   ${n(table.players)} players with a new inquiry, ${wrong ? `${n(wrong)} NOT THE SAME` : "all totals OK"}${table.waits ? `, ${n(table.waits)} come with the next batch` : ""}`);
    if (table.twice) log(`  ${n(table.twice)} players have 2 or more rows in the table. See Problems on the admin page.`);
    if (table.gone.length) log(`  ${n(table.gone.length)} players have no row in the table (removed by hand?). It is made again with their next inquiry.`);
    if (failed) log(`LOOK: Lark did not take the last ${n(failed)} batches. The app keeps everything and tries again every 5 minutes. See Problems on the admin page.`);
    if (without) log(`LOOK: ${n(without)} lines below the old ones have no Case ID. The app did not write them.`);
    for (const [what, list] of [["Not in the sheet", missing], ["Different in the sheet", different]]) {
      if (list.length) log(`\n${what}: ${n(list.length)} cases`);
      for (const { caseId, brand, wanted: names, has } of list.slice(0, LISTED)) log(`  ${brand}  ${caseId}  ${names.join(" + ") || "nothing"}${has.length ? ` (sheet: ${has.join(" + ")})` : ""}`);
    }
    for (const { brand, recordId } of table.differs.slice(0, LISTED)) log(`  table row of ${brand}: ${recordId}`);
    log(match ? "\nTHEY MATCH." : "\nTHEY DO NOT MATCH YET. Wait 6 minutes and run --compare. If it stays, send this text to Claude.");
  };
  // Agents go on working: what is not the same is looked at again after the next batch, up to half an hour.
  const compareUntilDone = async (tries, wait = 6 * 60_000) => {
    let seen;
    for (let i = 0; i < tries; i++) {
      seen = await compare();
      if (seen.match) break;
      if (i < tries - 1) { log(wait < 60_000 ? "Not the same. An agent may have changed a case while this was reading, so it reads once more..." : `${n(seen.missing.length + seen.different.length)} cases and ${n(seen.table.differs.length + seen.table.gone.length)} players wait for the next batch (every 5 minutes)...`); await pause(wait); }
    }
    showCompare(seen);
    const { old } = await ask("inquirystatus");
    if (old && !old.done) log(`\nOld lines in the database: ${n(old.have)} of ${n(old.all)}. The rest comes by itself, 500 lines every 20 seconds.`);
    else if (old) log(`\nAll ${n(old.all)} old lines are in the database since ${time(old.at)}.`);
    return seen;
  };

  if (mode === "compare") return compareUntilDone(2, 10_000);

  const before = await look("check");
  show(before);
  if (mode === "check") {
    lastCheck.remember(numbers(before));
    log("\nDRY RUN: nothing was written.");
    return before;
  }
  await lastCheck.confirm(dryRun, numbers(before), "This turns the counting of inquiries ON (it stays ON) and adds these inquiries to the sheet and to the table Player Inquiry.");
  // ON first: a case an agent saves from now on is counted by the app, and the script then finds it is known.
  await ask("inquirygolive", { by: "Go-live script", via: "script" });
  log("\nThe counting is ON. New inquiries are saved from now on. Waiting 30 seconds until every part of the site knows it.");
  await pause(30_000); // the site asks the Worker at most every 15 seconds if it is ON; the cases are read after that
  const { inquiryEpoch } = await ask("switches"), added = await look("add");
  await ask("inquiryadded", { epoch: inquiryEpoch });
  log(`Added: ${n(added.toAdd)} inquiries${added.changed ? `, ${n(added.changed)} changed rows` : ""}. The sheet and the table follow in batches, every 5 minutes. Leave this window open.`);
  // Agents go on saving, so "nothing waits" may never be true: a batch that began after this and left nothing is enough.
  const { batch: earlier } = await ask("inquirystatus");
  for (let i = 0, last = -1; i < WAITS; i++) {
    const { waiting, batch } = await ask("inquirystatus");
    if (!waiting || (batch && !batch.left && batch.at !== earlier?.at)) break;
    if (waiting !== last) log(`Waiting to be written: ${n(waiting)}`);
    last = waiting; await pause(WAIT_MS);
  }
  return { ...(await compareUntilDone(3)), added: added.toAdd, changed: added.changed };
}

const MODES = { "--setup": "setup", "--add": "add", "--compare": "compare" };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = process.argv.slice(2);
  if (options.length > 1 || options.some((option) => !MODES[option])) { console.error(`Use one of: (nothing) ${Object.keys(MODES).join(" ")}`); process.exit(1); }
  inquiryImport({
    url: process.env.PROFILE_SERVER_URL, secret: process.env.PROFILE_SECRET, mode: MODES[options[0]] || "check",
    ...(process.env.CA_TABLES ? { tables: process.env.CA_TABLES.split(",").map((table) => table.trim()).filter(Boolean) } : {}),
  }).then((result) => { if (result.match === false || result.ready === false) process.exitCode = 1; }, (error) => { console.error(`STOPPED: ${error.message}`); process.exitCode = 1; });
}
