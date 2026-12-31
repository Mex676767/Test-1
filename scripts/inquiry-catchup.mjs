// The inquiry catch-up: cases that were saved before their player had a Player Profile row, so their inquiry was not counted.
// Run it yourself.
//
//   node scripts/inquiry-catchup.mjs          dry run. Shows how many cases and players are missing for each brand, how many old
//                                             lines are in the database, and which Player Profile rows have a Total Claim that is
//                                             lower than the claims in the claim database. Writes nothing.
//   node scripts/inquiry-catchup.mjs --add    after a dry run of the last 60 minutes and a typed YES: adds the missing cases to the
//                                             database, the sheet (new lines at the bottom) and the table Player Inquiry. It stops
//                                             above 30 cases. A second run adds nothing. It never changes a Total Claim.
//
// The Worker does the work, with the same code as the daily check (profile-server/src/daily-check.js). This script starts it and
// shows the result. It needs PROFILE_SERVER_URL and PROFILE_SECRET, and prints brands, record IDs and numbers, never a player.
import { pathToFileURL } from "node:url";
import { goLiveCheck } from "./go-live-check.mjs";
import { ADD_LIMIT } from "../profile-server/src/daily-check.js";

export const OLD = { lines: 91_846, count: 108_340 }; // the old lines of the sheet on 28/12/2026
// Lines of the claim log with an amount, undos too, without a Customer Approaching row: 8 lines, RM126 (owner, 30/12/2026).
const NO_ROW = { lines: 8, look: 20 };
const COUNTED = { cases: 9, players: 8 }; // what the owner counted on 30/12/2026
const n = (value) => Number(value || 0).toLocaleString("en-US");
const money = (cents) => `${cents < 0 ? "-" : ""}RM${(Math.abs(cents) / 100).toLocaleString("en-US")}`;
const cases = (one) => `${n(one.cases)} case${one.cases === 1 ? "" : "s"}, ${n(one.players)} player${one.players === 1 ? "" : "s"}`;

export async function inquiryCatchup({ url, secret, mode = "dry", old = OLD, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  if (!url || String(secret || "").length < 32) throw new Error("PROFILE_SERVER_URL or PROFILE_SECRET is empty or too short. Set both again in this window.");
  let address;
  try { address = new URL(url); } catch (_) { throw new Error("PROFILE_SERVER_URL is not a web address. Set it again."); }
  if (address.protocol !== "https:" && !(address.protocol === "http:" && ["127.0.0.1", "localhost"].includes(address.hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  const lastCheck = goLiveCheck({ part: "inquiry-catchup", url, tables: [], dryRuns, question, now, log }), dryRun = mode === "add" ? lastCheck.dryRun() : null;
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${url.replace(/\/+$/, "")}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker does not know this PROFILE_SECRET. Set it again in this window.");
      if (response?.status === 404) throw new Error("The profile Worker is still the old version. Deploy it first.");
      if (response?.status === 400 || attempt >= 3) throw new Error(data?.error || `${what}: HTTP ${response?.status}`);
      await pause(2_000 * (attempt + 1)); // everything can safely be asked again
    }
  };
  // The Worker reads the whole Customer Approaching table: one to three minutes.
  const run = async (how) => {
    const { id } = await ask("checkstart", { mode: how });
    for (let i = 0; i < 300; i++) {
      await pause(5_000);
      const got = await ask("checkresult", { id });
      if (got.error) throw new Error(got.error);
      if (got.done) return got;
      if (!got.running) throw new Error("The result was not found. Run it again.");
    }
    throw new Error("The Worker did not finish in 25 minutes. Send this text to Claude.");
  };
  const oldRight = (got) => got.old.done && got.old.lines === old.lines;
  const numbers = (got) => [
    `Missing inquiries: ${cases(got.missing)}`,
    ...Object.entries(got.missing.brands).sort(([a], [b]) => a.localeCompare(b)).map(([brand, one]) => `  ${brand.padEnd(6)} ${cases(one)}`),
    `Left out, the player has no Player Profile row: ${cases(got.missing.noRow)}`,
    `Old lines in the database: ${n(got.old.lines)} lines, ${n(got.old.count)} inquiries`,
  ];

  log("Reading. This takes one to three minutes...");
  const before = await run("dry");
  if (mode === "dry") {
    log("");
    for (const line of numbers(before)) log(line);
    log(`\nYou counted on 30/12/2026: ${cases(COUNTED)}.${before.missing.cases > ADD_LIMIT ? ` LOOK: more than ${ADD_LIMIT} cases, so --add refuses. Send this text to Claude.` : ""}`);
    log(`Old lines expected: ${n(old.lines)} lines, ${n(old.count)} inquiries. ${!before.old.done ? "LOOK: they are not all in yet." : before.old.lines !== old.lines ? "LOOK: not the same number of lines." : before.old.count !== old.count ? "The lines are OK. LOOK: not the same number of inquiries; an old case that was corrected since can change it by a few." : "OK, the same."}`);
    log(`\nTotal Claim lower than the claims in the claim database: ${n(before.lowAll)} of ${n(before.profiles)} Player Profile rows made since 29/12/2026 (last 7 days).`);
    for (const one of before.low) log(`  ${one.brand.padEnd(6)} ${one.recordId}  profile ${money(one.cents)}, found ${money(one.found)} in ${n(one.claims)} claim(s)${one.noThread.length ? `, without a thread ID: ${one.noThread.join(", ")}` : ""}${one.unticked.length ? `, Claim Secret not ticked: ${one.unticked.join(", ")}` : ""}`);
    if (before.lowAll > before.low.length) log(`  and ${n(before.lowAll - before.low.length)} more`);
    log(`\nNew claims without a row in Customer Approaching: ${n(before.noRow.lines)} lines with an amount, ${money(before.noRow.claimed)} claimed and ${money(before.noRow.undone)} undone. You counted ${NO_ROW.lines} lines and RM126 on 30/12/2026.${before.noRow.lines > NO_ROW.look ? " LOOK: many more. Do not go on, send this text to Claude." : ""}`);
    log(`Claims of these (or without a username) that are still open, so they cannot be given to a player: ${n(before.lostAll)}`);
    for (const one of before.lost) log(`  ${one.brand.padEnd(6)} ${one.caseId}  ${money(one.cents)}`);
    if (before.lostAll > before.lost.length) log(`  and ${n(before.lostAll - before.lost.length)} more`);
    log(`\nClaims whose row in Customer Approaching has no amount or no tick at Claim Secret: ${n(before.emptyAll)}`);
    for (const one of before.empty) log(`  ${one.brand.padEnd(6)} ${one.caseId}  ${money(one.cents)}  ${[one.noAmount && "no amount", one.noSecret && "not ticked"].filter(Boolean).join(", ")}`);
    if (before.emptyAll > before.empty.length) log(`  and ${n(before.emptyAll - before.empty.length)} more`);
    if (before.dates?.error) log(`\nLOOK: the dates of the last claims could not be compared: ${before.dates.error}`);
    else if (before.dates) {
      log(`\nDate of the last claim of a bonus is not the one of the claim database: ${n(before.dates.differAll)} of ${n(before.dates.profiles)} Player Profile rows. Ticked by hand, so not in the claim database (OK): ${n(before.dates.hand)}. Still being written: ${n(before.dates.waiting)}.`);
      for (const one of before.dates.differ) log(`  ${one.brand.padEnd(6)} ${one.recordId}  ${one.columns.map(({ column }) => column).join(", ")}`);
      if (before.dates.differAll > before.dates.differ.length) log(`  and ${n(before.dates.differAll - before.dates.differ.length)} more`);
    }
    if (before.noNew) log(`\nLOOK: the newest case is ${before.newest ? "more than 24 hours old" : "not there: no case was found"}. Is there a new Customer Approaching table? Its ID must be in DAILY_CHECK_TABLES.`);
    lastCheck.remember(numbers(before));
    log("\nDRY RUN: nothing was written.");
    return before;
  }
  if (before.missing.cases > ADD_LIMIT) throw new Error(`${n(before.missing.cases)} cases are missing, more than ${ADD_LIMIT}. Nothing was written. Send this text to Claude.`);
  if (!oldRight(before)) throw new Error(`The old lines are not right: ${n(before.old.lines)} of ${n(old.lines)} are in the database${before.old.done ? "" : ", and they still come in"}. Nothing was written. Send this text to Claude.`);
  if (!before.missing.cases) { log("Nothing is missing. Nothing was written."); return { ...before, added: 0 }; }
  await lastCheck.confirm(dryRun, numbers(before), `This adds ${cases(before.missing)} to the database, to the sheet (new lines at the bottom) and to the table Player Inquiry.`);
  const { batch: earlier } = await ask("inquirystatus"), { missing } = await run("add");
  log(`\nAdded: ${cases(missing)}. The sheet and the table follow within a few minutes. Leave this window open.`);
  let written = false;
  for (let i = 0; i < 40 && !written; i++) { await pause(30_000); const { waiting, failed, batch } = await ask("inquirystatus"); written = !failed && (!waiting || (!!batch && !batch.left && batch.at !== earlier?.at)); } // agents go on saving: a new batch that left nothing is enough
  const after = await run("dry");
  log(written ? "Written to the sheet and the table." : "LOOK: something still waits to be written. The app goes on by itself every 5 minutes. See Problems on the admin page.");
  log(after.missing.cases ? `LOOK: ${cases(after.missing)} are missing now. An agent may have saved them just now: do the dry run again.` : "Checked again: nothing is missing.");
  return { ...after, added: missing.cases, written };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = process.argv.slice(2);
  if (options.length > 1 || (options.length && options[0] !== "--add")) { console.error("Use no option (dry run) or --add."); process.exit(1); }
  inquiryCatchup({ url: process.env.PROFILE_SERVER_URL, secret: process.env.PROFILE_SECRET, mode: options.length ? "add" : "dry" })
    .catch((error) => { console.error(`STOPPED: ${error.message}`); process.exitCode = 1; });
}
