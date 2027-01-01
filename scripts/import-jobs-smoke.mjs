// Runs the jobs Worker (jobs-server/) together with the profile Worker, the claim Worker and the queue in the real Workers runtime. There are
// no Lark keys, so nothing can be read or written: this checks what the fakes cannot, that it loads, that the private entry and
// the alarm work, and that the result is in the log, where a person reads it.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8791);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(11, 16), quiet = clock >= "14:29" && clock < "17:30";

const state = mkdtempSync(join(tmpdir(), "jobs-smoke-"));
const useShell = process.platform === "win32";
// "grace": its first question goes through the private entry of the profile Worker into that Worker's database, and the next one needs Lark.
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "jobs-server/wrangler.jsonc", "--config", "profile-server/wrangler.jsonc", "--config", "claim-server/wrangler.jsonc", "--config", "cleanup-server/wrangler.jsonc", "--config", "claude-lookup-review/worker-v2-deploy/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1",
  "--test-scheduled", "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, "--var", useShell ? "\"RUN_JOB:grace dry 1\"" : "RUN_JOB:grace dry 1"].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = ""; let exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (code, message) => {
  if (code) console.error(`import jobs smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
  if (exited === null) { if (useShell) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill("SIGTERM"); await wait(1500); }
  try { rmSync(state, { recursive: true, force: true }); } catch { }
  process.exit(code);
};
const tick = async () => { try { return (await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/5+*+*+*+*`)).status === 200; } catch { return false; } };

try {
  let up = false;
  for (const end = Date.now() + 90_000; Date.now() < end && !up;) { if (exited !== null) await finish(1, `wrangler exited early (${exited})`); up = await tick(); if (!up) await wait(500); }
  if (!up) await finish(1, "it did not start");
  const wanted = quiet ? /"grace dry 1" waits until 17:30/ : /STOPPED: "grace dry 1"/;
  for (const end = Date.now() + 60_000; Date.now() < end && !wanted.test(log);) { await wait(2_000); await tick(); }
  if (!wanted.test(log)) await finish(1, "the result is not in the log");
  const line = log.split("\n").find((text) => wanted.test(text)).trim();
  if (!quiet && /does not know|old version|is not a function|no answer \(/.test(line)) await finish(1, `the private entry did not answer: ${line}`);
  await finish(0, `import jobs smoke ok: the Workers work together, and the log says: ${line.slice(0, 220)}`);
} catch (error) { await finish(1, error.stack || error.message); }
