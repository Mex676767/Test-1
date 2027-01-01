// Runs the clean-up Worker (cleanup-server/) together with the Workers it needs in the real Workers runtime. There are no Lark keys,
// so Lark cannot be called and nothing can be deleted: this checks what the fakes cannot, that all load together, that the SQL,
// the alarm and the private entry of the profile Worker work there, and that the site reaches it through the claim Worker.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8793);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "smoke-test-secret-0123456789-0123456789";
const WORKERS = { cleanup: "cleanup-server/wrangler.jsonc", claims: "claim-server/wrangler.jsonc", profile: "profile-server/wrangler.jsonc", queue: "claude-lookup-review/worker-v2-deploy/wrangler.jsonc" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(11, 16), quiet = clock >= "14:59" && clock < "17:45";

const state = mkdtempSync(join(tmpdir(), "cleanup-smoke-")), useShell = process.platform === "win32";
let child = null, log = "", exited = null;
// The first one is the Worker that can be asked at the port; the others are beside it.
function start(first, more) {
  const configs = [WORKERS[first], ...Object.values(WORKERS).filter((file) => file !== WORKERS[first])].flatMap((file) => ["--config", file]);
  log = ""; exited = null;
  const mine = child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", ...configs, "--port", String(PORT), "--ip", "127.0.0.1", "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, ...more].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
    { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
  const keep = (d) => { if (child === mine) log += d; };
  mine.stdout.on("data", keep); mine.stderr.on("data", keep); mine.on("exit", (code) => { if (child === mine) exited = code ?? 1; });
}
async function end() {
  if (exited !== null || !child) return;
  if (useShell) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill("SIGTERM");
  for (let i = 0; i < 20 && exited === null; i++) await wait(500);
  await wait(1_000);
}
const finish = async (code, message) => {
  if (code) console.error(`case clean-up smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
  await end();
  try { rmSync(state, { recursive: true, force: true }); } catch { }
  process.exit(code);
};
const check = async (ok, message) => { if (!ok) await finish(1, message); };
const until = async (job, seconds) => { for (const last = Date.now() + seconds * 1_000; Date.now() < last;) { if (exited !== null) await finish(1, `wrangler exited early (${exited})`); try { if (await job()) return true; } catch { } await wait(700); } return false; };

try {
  // 1. What the cron does: a dry run with the setting CLEANUP_RUN. Without Lark keys it says why it cannot read, and tries again.
  const cron = async (when) => (await fetch(`${BASE}/__scheduled?cron=${encodeURIComponent(when)}`)).status === 200;
  start("cleanup", ["--test-scheduled", "--var", useShell ? "\"CLEANUP_RUN:dry 1\"" : "CLEANUP_RUN:dry 1"]);
  await check(await until(() => cron("*/5 * * * *"), 90), "it did not start");
  const wanted = quiet ? /"dry 1" waits: Not between 15:00 and 17:45/ : /RUNNING since [^\n]*: dry, reading the table[^\n]*It tries again: [^\n]*LARK_APP_ID/;
  await check(await until(async () => { await cron("*/5 * * * *"); return wanted.test(log); }, 60), "the dry run and its reason are not in the log");
  await check(await cron("7 * * * *"), "the hourly count");
  await end();
  // 2. What the site does: it asks the claim Worker, and that one the clean-up. The same databases as before.
  start("claims", ["--var", `CLAIM_LOG_SECRET:${SECRET}`]);
  await check(await until(async () => (await fetch(`${BASE}/health`)).status === 200, 90), "the claim Worker did not start");
  const post = async (path, body = {}, secret = SECRET) => { const res = await fetch(`${BASE}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) }); return { status: res.status, ...(await res.json().catch(() => ({}))) }; };
  await check((await post("cleanupstatus", {}, "wrong")).status === 401, "a wrong secret must be refused");
  const status = await post("cleanupstatus");
  await check(status.ok && status.mode === "off" && status.deleted === 0 && (quiet || status.run?.kind === "dry"), `status: ${JSON.stringify(status)}`);
  for (const more of [{ slim: true }, { slim: false }, { slim: true, tickets: true }]) { const page = await post("cleanupcases", { from: 1, to: Date.now(), ...more }); await check(page.ok && page.rows.length === 0 && page.next === "", `cases: ${JSON.stringify(page)}`); }
  await check((await post("cleanupthread", { threadId: "T1" })).rows?.length === 0, "thread");
  for (const what of ["cleanupstart", "cleanupstop", "start"]) await check((await post(what, { kind: "delete", limit: 1 })).status === 404, `${what} must not be offered`);
  await finish(0, "case clean-up smoke ok: no keys and no address, a dry run with the setting, its reason in the log, and the copies through the claim Worker in the real runtime");
} catch (error) { await finish(1, error.stack || error.message); }
