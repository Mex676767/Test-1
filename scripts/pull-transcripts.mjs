// Pulls chat transcripts from LiveChat's archive to files on this computer. Read-only toward LiveChat
// (list_archives, and get_chat for a chat whose messages the archive left out). It talks to LiveChat directly:
// nothing goes through the widget site, Lark or the ticket system.
//
//   $env:LIVECHAT_PAT   = "<license 1 key>"      (base64 as in Cloudflare, or accountId:token)
//   $env:LIVECHAT_PAT_2 = "<license 2 key>"
//   node scripts/pull-transcripts.mjs --from 2026-12-01 --to 2026-12-19 [--accounts lc1,lc2] [--out <folder>]
//
// Days are Kuala Lumpur days, the last one included. Each finished day is kept as <out>/<license>/<day>.jsonl,
// so a run that stops can be started again and continues with the days that are missing. At the end one CSV per
// license is written with one row per message. Transcripts hold customer data: keep the output folder off the
// project folder and off any shared drive.
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TRANSCRIPT_HEAD, archiveFilter, klDay, klDayStartMs, klTime, messageRows, threadRecord } from "../functions/_lib/transcripts.js";

export { klDay, klDayStartMs, klTime, messageRows };
export const CSV_HEAD = TRANSCRIPT_HEAD;

const API = "https://api.livechatinc.com/v3.6/agent/action";
const DAY_MS = 86_400_000;
const RETRY_WAITS = [2000, 5000, 15000, 30000];
const ENV_OF = { lc1: "LIVECHAT_PAT", lc2: "LIVECHAT_PAT_2" };
const clean = (value) => String(value ?? "").trim();

export function daysBetween(from, last) {
  const days = [];
  for (let ms = klDayStartMs(from); ms <= klDayStartMs(last); ms += DAY_MS) days.push(klDay(ms));
  return days;
}

// The key as LiveChat's Basic header wants it. Cloudflare holds it already encoded; a fresh one is accountId:token.
export function basicValue(key) {
  const text = clean(key);
  return text.includes(":") ? Buffer.from(text, "utf8").toString("base64") : text;
}

export function createLiveChat({ key, fetcher = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {} }) {
  const authorization = "Basic " + basicValue(key);
  return async function action(name, payload) {
    for (let attempt = 0; ; attempt += 1) {
      let failure;
      try {
        const response = await fetcher(`${API}/${name}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization }, body: JSON.stringify(payload) });
        const data = await response.json().catch(() => null);
        if (response.ok && data && !data.error) return data;
        const message = clean(data?.error?.message) || `LiveChat answered HTTP ${response.status}`;
        // A refused key or a bad request will not get better by asking again.
        if (response.status !== 429 && response.status < 500) throw Object.assign(new Error(message), { fatal: true, status: response.status });
        failure = Object.assign(new Error(message), { wait: Number(response.headers?.get?.("retry-after")) * 1000 || 0 });
      } catch (error) {
        if (error.fatal) throw error;
        failure = error;
      }
      if (attempt >= RETRY_WAITS.length) throw failure;
      const wait = Math.max(failure.wait || 0, RETRY_WAITS[attempt]);
      log(`  LiveChat is busy (${failure.message}); trying again in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  };
}

// One Kuala Lumpur day of one license. The archive is filtered by when the conversation started.
export async function pullDay({ action, license, day, pause = async () => {}, log = () => {} }) {
  const fromMs = klDayStartMs(day);
  const threads = new Map();
  let refetched = 0;
  let missing = 0;
  let pageId = "";
  do {
    const data = await action("list_archives", pageId ? { page_id: pageId } : archiveFilter(fromMs, fromMs + DAY_MS));
    for (const chat of data.chats || []) {
      let thread = chat.thread;
      if (!thread?.id || threads.has(thread.id)) continue;
      let users = chat.users;
      if (!Array.isArray(thread.events)) {
        // The archive sometimes lists a conversation without its messages: read that one on its own.
        try {
          const full = await action("get_chat", { chat_id: chat.id, thread_id: thread.id });
          thread = full.thread || thread;
          users = full.users || users;
          refetched += 1;
        } catch (error) {
          if (error.fatal && [401, 403].includes(error.status)) throw error;
          missing += 1;
          log(`  ${license} ${day}: messages of chat ${clean(chat.id)} / ${clean(thread.id)} could not be read (${error.message})`);
        }
        await pause();
      }
      threads.set(thread.id, threadRecord(license, { ...chat, users }, thread));
    }
    pageId = clean(data.next_page_id);
    if (pageId) await pause();
  } while (pageId);
  return { threads: [...threads.values()], refetched, missing };
}

// Customers type the text: a cell that starts like a formula is written as plain text so a spreadsheet does not run it.
function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export const csvLine = (cells) => cells.map(csvCell).join(",") + "\r\n";

export async function run({ from, to, accounts = ["lc1", "lc2"], keys = {}, outDir, fetcher = fetch, sleep, delayMs = 250, log = console.log }) {
  if (!Number.isFinite(klDayStartMs(from)) || !Number.isFinite(klDayStartMs(to)) || to < from) throw new Error("Give --from and --to as YYYY-MM-DD, with --to not earlier than --from.");
  const days = daysBetween(from, to);
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const summary = {};
  for (const license of accounts) {
    if (!ENV_OF[license]) throw new Error(`Unknown license "${license}": use lc1 or lc2.`);
    if (!clean(keys[license])) throw new Error(`No key for ${license}: set ${ENV_OF[license]} first.`);
    const action = createLiveChat({ key: keys[license], fetcher, sleep: wait, log });
    const dir = join(outDir, license);
    await mkdir(dir, { recursive: true });
    const have = new Set(await readdir(dir));
    const totals = { chats: 0, messages: 0, pulledDays: 0, keptDays: 0, missing: 0 };
    for (const day of days) {
      const file = join(dir, `${day}.jsonl`);
      if (have.has(`${day}.jsonl`)) { totals.keptDays += 1; continue; }
      const { threads, refetched, missing } = await pullDay({ action, license, day, pause: () => wait(delayMs), log });
      // Written under another name first: a day file that exists is always a complete day.
      await writeFile(`${file}.part`, threads.map((thread) => JSON.stringify(thread) + "\n").join(""), "utf8");
      await rename(`${file}.part`, file);
      totals.pulledDays += 1;
      totals.missing += missing;
      log(`${license} ${day}: ${threads.length} chats${refetched ? `, ${refetched} read one by one` : ""}${missing ? `, ${missing} WITHOUT messages` : ""}`);
      await wait(delayMs);
    }
    // One CSV for the whole range, from the day files (so kept days are in it too). A chat is written once.
    const seen = new Set();
    const csvPath = join(outDir, `${license}-messages-${from}_${to}.csv`);
    const parts = ["\ufeff" + csvLine(CSV_HEAD)];
    for (const day of days) {
      for (const line of (await readFile(join(dir, `${day}.jsonl`), "utf8")).split("\n")) {
        if (!line) continue;
        const record = JSON.parse(line);
        if (seen.has(record.threadId)) continue;
        seen.add(record.threadId);
        const rows = messageRows(record);
        totals.chats += 1;
        totals.messages += rows.length;
        parts.push(rows.map(csvLine).join(""));
      }
    }
    await writeFile(csvPath, parts.join(""), "utf8");
    log(`${license}: ${totals.chats} chats, ${totals.messages} rows -> ${csvPath}${totals.keptDays ? ` (${totals.keptDays} day(s) were already on disk and not read again)` : ""}`);
    summary[license] = { ...totals, csvPath };
  }
  return summary;
}

async function main() {
  const args = new Map();
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (!arg.startsWith("--")) continue;
    const next = process.argv[i + 1];
    if (next && !next.startsWith("--")) { args.set(arg.slice(2), next); i += 1; } else args.set(arg.slice(2), true);
  }
  const text = (name) => (typeof args.get(name) === "string" ? args.get(name) : "");
  if (!text("from") || !text("to")) {
    console.error("Usage: node scripts/pull-transcripts.mjs --from YYYY-MM-DD --to YYYY-MM-DD [--accounts lc1,lc2] [--out <folder>]\nKeys are read from $env:LIVECHAT_PAT (license 1) and $env:LIVECHAT_PAT_2 (license 2).");
    process.exit(2);
  }
  const outDir = text("out") || join(homedir(), "livechat-transcripts");
  const accounts = (text("accounts") || "lc1,lc2").split(",").map(clean).filter(Boolean);
  console.log(`Writing to ${outDir}`);
  await run({
    from: text("from"), to: text("to"), accounts, outDir, delayMs: Number(text("delay-ms")) || 250,
    keys: { lc1: process.env.LIVECHAT_PAT, lc2: process.env.LIVECHAT_PAT_2 },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
