// Runs the counting of inquiries on a real Durable Object database (scripts/inquiry-runtime/) with a made-up Lark, and looks
// at how many rows it reads and writes. Every row costs time and money (the account is on Workers Paid; on the free plan
// the limits stopped every Durable Object), and the fakes of the tests cannot see a query that reads the whole table.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17", PORT = Number(process.env.SMOKE_PORT || 8793), useShell = process.platform === "win32";
const state = mkdtempSync(join(tmpdir(), "inquiry-check-")), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "scripts/inquiry-runtime/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", useShell ? `"${state}"` : state],
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = "", exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (message, failed = false) => {
  if (failed) console.error(`inquiry runtime check FAILED: ${message}\n--- wrangler (last 25 lines) ---\n${log.trim().split("\n").slice(-25).join("\n")}`); else console.log(message);
  if (exited === null) { if (useShell) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill("SIGTERM"); await wait(1_500); }
  try { rmSync(state, { recursive: true, force: true }); } catch { }
  process.exit(failed ? 1 : 0);
};
const ask = async (what, input) => { const answer = await (await fetch(`http://127.0.0.1:${PORT}/`, { method: "POST", body: JSON.stringify({ what, input }) })).json(); if (answer.error) throw new Error(`${what}: ${answer.error}`); return answer; };
const right = (ok, message, got) => { if (!ok) throw new Error(`${message}: ${JSON.stringify(got)}`); };

try {
  let up = false;
  for (const end = Date.now() + 90_000; Date.now() < end && !up;) { if (exited !== null) throw new Error(`wrangler exited early (${exited})`); try { await fetch(`http://127.0.0.1:${PORT}/`); up = true; } catch { await wait(400); } }
  right(up, "it did not start");
  await ask("copy"); const copy = await ask("copy"); right(copy.read < 300 && copy.written < 60, "a reading of the profile tables without a change must cost nearly nothing", copy);
  await ask("live"); await ask("save", { from: 0, to: 400, names: ["KYC", "TOP P&L"] }); const first = await ask("batch");
  right(first.out.left === 0 && first.written < 400 * 30, "400 new cases with 2 inquiries each", first);
  const old = await ask("old");
  right(old.out.done && old.out.rows === 16_000 && old.out.count === 16_000 && !old.out.differs && !old.out.stopped && old.out.steps < 100, "all old lines, one small step after the other", old);
  right(old.written < 16_000 * 3 && old.read < 16_000 * 12, "what the old lines cost", old);
  // With all old lines in: one saved case may never read the whole table.
  await ask("batch"); await ask("save", { from: 500, to: 501, names: ["Feedback"] }); const one = await ask("batch"); right(one.read < 400 && one.written < 40 && one.out.left === 0, "one new case after the old lines", one);
  const { out: now } = await ask("state"); right(now.lines === 801 && now.table === 16_801 && now.problems.length === 0 && now.overview.old.done, "the sheet and the table", now);
  const all = await ask("report", { by: ["month"] }), late = await ask("report", { by: ["day", "inquiry"], from: "2026-12-29" });
  right(all.out.total === 16_801 && all.out.players === 2_000 && all.read < 40_000, "the whole report is one reading", all); right(late.out.total === 801 && late.read < 2_500, "a report of the new days does not read the old rows", late);
  for (const [query, group] of [[{ by: ["week"] }], [{ by: ["brand", "player"], username: "check00001" }], [{ by: ["name"], tier: "Tier 1", from: "2025-12-01", to: "2026-12-31" }], [{ by: ["inquiry"], inquiry: "TOP P&L" }, ["Internal bonus"]]]) {
    const { out } = await ask("report", query); right(out.total > 0, `report ${JSON.stringify(query)}`, out); if (group) right((await ask("detail", { query, group })).out === out.total, "the inquiries behind a group", out);
  }
  const { out: players } = await ask("players", { sort: "inquiries", down: true, inquiry: "Feedback" }); right(players.total === 2_000 && players.first === 10 && players.bonus.join() === "TOP P&L", "the player table", players);
  // The daily check: the live row is gone in this made-up Lark, so nobody is listed; the sums are looked at with `totals`.
  await ask("claims"); const daily = await ask("daily"), again = await ask("daily"), { out: totals } = await ask("totals");
  right(daily.out.missing.cases === 10 && again.out.missing.cases === 0 && daily.out.profiles === 100 && daily.out.lost === 0, "the daily check adds what is missing, once", [daily, again]);
  right(totals.low === 100 && totals.first.found === 2 * 1_800 + 9 * 1_000 && totals.first.claims === 11, "the claims of one player", totals); right(again.read < 60_000 && again.written < 20, "what the daily check costs", again);
  const dates = await ask("dates"), cased = await ask("known"), told = await ask("known");
  right(dates.out.cases === 2_500 && dates.out.old === 18_000 && dates.read < 120_000 && dates.written === 0, "what reading the dates of all claims costs", dates);
  right(cased.out === 2_500 && told.out === 2_500 && cased.written < 8_000, "whose claim it is, kept once", [cased, told]);
  await finish(`inquiry runtime check ok: one new inquiry reads ${one.read} and writes ${one.written} rows, 16,000 old lines came in with ${old.out.steps} steps (${old.read} rows read, ${old.written} written, the longest step ${old.out.longest} ms), a daily check reads ${again.read}`);
} catch (error) { await finish(error.message, true); }
