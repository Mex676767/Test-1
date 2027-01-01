// The clean-up of Customer Approaching, by hand. Run it yourself.
//
//   node scripts/case-cleanup.mjs              dry run. Shows how many rows can be deleted, and why the others stay. Deletes nothing.
//   node scripts/case-cleanup.mjs --status     how many rows the table has, the last runs, and warnings. Starts nothing.
//   node scripts/case-cleanup.mjs --delete     after a dry run of the last 60 minutes and a typed YES: deletes the 500 oldest rows
//                                              that are proven to be saved. Each is copied first. It cannot be undone.
//   node scripts/case-cleanup.mjs --stop       stops the run that is going on. What was deleted stays deleted.
//   node scripts/case-cleanup.mjs --save-copy  saves the copy of all deleted rows as a file on this computer. The file has player
//                                              names in it: keep it private.
//
// The Worker (cleanup-server/) does the work, also when this window is closed. --delete works only when CASE_CLEANUP is "dry" or
// "on" there. It needs CLEANUP_SERVER_URL and CLEANUP_SECRET, and prints record IDs and numbers, never a player.
import { appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { goLiveCheck } from "./go-live-check.mjs";

export const DELETE_ROWS = 500;
const SHOWN = 20, WAIT_MS = 10_000, LONGEST = 2_000;
const n = (value) => Number(value || 0).toLocaleString("en-US");
const time = (ms) => (ms ? new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") : "-");

export async function caseCleanup({ url, secret, mode = "dry", fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now, save }) {
  let address;
  try { address = new URL(String(url || "").trim()); } catch (_) { throw new Error("CLEANUP_SERVER_URL is empty or not a web address. Set it again in this window."); }
  if (address.protocol !== "https:" && !(address.protocol === "http:" && ["127.0.0.1", "localhost"].includes(address.hostname))) throw new Error("CLEANUP_SERVER_URL must start with https://");
  const key = String(secret || "").trim(), base = address.origin;
  if (key.length < 32) throw new Error("CLEANUP_SECRET is empty or too short. Set it again in this window.");
  const check = goLiveCheck({ part: "case-cleanup", url: base, tables: [], dryRuns, question, now, log }), dryRun = mode === "delete" ? check.dryRun() : null;
  // Starting is asked once only: when no answer comes, it may have begun.
  const ask = async (what, body = {}, tries = 3) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${base}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      if (response?.status === 401) throw new Error("The Worker does not know this CLEANUP_SECRET. Set it again in this window.");
      if (response?.status === 400 || attempt >= tries) throw new Error(data?.error || `${what}: HTTP ${response?.status}`);
      await pause(2_000 * (attempt + 1));
    }
  };
  const numbers = (run) => [`Rows in the table: ${n(run.rows)}`, `Can be deleted: ${n(run.free)}, made from ${time(run.oldest)} to ${time(run.newest)}`, `Looked at, and stay: ${n(run.stayed)}`];
  const showStays = (stays) => { for (const { reason, rows, ids } of stays) log(`  ${n(rows).padStart(7)}  ${reason}: ${ids.slice(0, SHOWN).join(", ")}${rows > SHOWN ? " ..." : ""}`); };
  const finish = async (kind, limit) => {
    const { id } = await ask("start", { kind, limit, by: "script" }, 0);
    log("It is running in the Worker. You can close this window; --status shows the result later.");
    for (let i = 0, said = ""; i < LONGEST; i++) {
      await pause(WAIT_MS);
      const status = await ask("status"), last = status.last[kind];
      if (last?.id === id) return { ...status, done: last };
      if (status.run?.id !== id) throw new Error("The run was not found. Look with --status.");
      const text = `${{ list: "Reading the table", check: "Checking the rows", verify: "Reading the copies back", delete: "Deleting" }[status.run.phase]}: ${n(status.run.looked)} looked at, ${n(status.run.free)} free, ${n(status.run.deleted)} deleted.${status.run.problem ? ` It tries again: ${status.run.problem}` : ""}`;
      if (text !== said) log(said = text);
    }
    throw new Error("It is still running. Look with --status later.");
  };

  if (mode === "status") {
    const status = await ask("status");
    log(`Setting: ${status.mode}. Customer Approaching: ${status.rows === null ? "not counted yet" : `${n(status.rows)} rows, counted ${time(status.countedAt)}`}. Deleted in all: ${n(status.deleted)}.`);
    log(`Database rows written today: ${n(status.written)} of ${n(status.dailyWrites)}.`);
    if (status.run) log(`Running since ${time(status.run.startedAt)}: ${status.run.kind}, ${n(status.run.looked)} looked at, ${n(status.run.deleted)} deleted.${status.run.problem ? ` ${status.run.problem}` : ""}`);
    for (const kind of ["delete", "dry", "copy"]) if (status.last[kind]) { const one = status.last[kind]; log(`Last ${kind}, ${time(one.at)}: ${one.ok ? "finished" : `STOPPED, ${one.problem}`}. ${n(one.free)} free, ${n(one.stayed)} stay, ${n(one.copied)} copied, ${n(one.deleted)} deleted.`); }
    showStays(status.stays);
    for (const warning of status.warnings) log(`LOOK: ${warning}`);
    return status;
  }
  if (mode === "stop") { await ask("stop"); log("Stopped. Nothing more is deleted."); return {}; }
  if (mode === "save-copy") {
    const file = save || join(homedir(), `customer-approaching-copy-${time((now || Date.now)()).replace(/[: ]/g, "-")}.jsonl`);
    let rows = 0;
    writeFileSync(file, "");
    for (let after = "", more = true; more;) { const page = await ask("cases", { after, limit: 500 }); if (page.rows.length) appendFileSync(file, `${page.rows.map((row) => JSON.stringify(row)).join("\n")}\n`); rows += page.rows.length; after = page.next; more = !!after; }
    log(`${n(rows)} deleted rows are in ${file}. Player names are in it: keep it private, and never in the project folder.`);
    return { rows, file };
  }
  if (mode === "dry") {
    const { done, stays } = await finish("dry");
    if (!done.ok) throw new Error(`The dry run stopped: ${done.problem}`);
    const lines = numbers(done);
    log(""); for (const line of lines) log(line);
    showStays(stays);
    log("\nDRY RUN: nothing was copied and nothing was deleted.");
    check.remember(lines);
    return { ...done, stays };
  }
  if (mode !== "delete") throw new Error("Unknown option. Use no option, --status, --delete, --stop or --save-copy.");
  const { last, mode: setting } = await ask("status");
  if (setting === "off") throw new Error("CASE_CLEANUP is \"off\" in the Worker. Nothing can be deleted.");
  if (!last.dry?.ok) throw new Error("The last dry run did not finish. Do it again. Nothing was deleted.");
  await check.confirm(dryRun, numbers(last.dry), `The ${n(Math.min(DELETE_ROWS, last.dry.free))} oldest of these rows are copied, checked again and then DELETED from Customer Approaching. This cannot be undone.`);
  const { done } = await finish("delete", DELETE_ROWS);
  log(`\n${done.ok ? "FINISHED" : `STOPPED: ${done.problem}`}. ${n(done.deleted)} rows deleted, ${n(done.copied)} copied, ${n(done.elsewhere)} were already gone. Rows in the table now: ${done.left === null ? "could not be counted" : n(done.left)}.`);
  if (!done.ok) throw new Error("Send this text to Claude.");
  return done;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [option = "--dry", ...rest] = process.argv.slice(2);
  try {
    if (rest.length) throw new Error("Only one option at a time.");
    await caseCleanup({ url: process.env.CLEANUP_SERVER_URL, secret: process.env.CLEANUP_SECRET, mode: option.replace(/^--/, "") });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
