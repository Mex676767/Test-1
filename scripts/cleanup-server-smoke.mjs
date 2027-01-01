// Runs the clean-up Worker (cleanup-server/) in the real Workers runtime. It gets no Lark keys, so it cannot call Lark or delete
// anything: this checks what the fakes cannot, that it loads, that its SQL and alarm work there, and that it starts switched off.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8793);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "smoke-test-secret-0123456789-0123456789";
const setting = /"CASE_CLEANUP":\s*"(\w+)"/.exec(readFileSync("cleanup-server/wrangler.jsonc", "utf8"))[1];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = mkdtempSync(join(tmpdir(), "cleanup-smoke-"));
const useShell = process.platform === "win32";
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "cleanup-server/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1",
  "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, "--var", `CLEANUP_SECRET:${SECRET}`].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = ""; let exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (code, message) => {
  if (code) console.error(`case clean-up server smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
  if (exited === null) { if (useShell) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); else child.kill("SIGTERM"); await wait(1500); }
  try { rmSync(state, { recursive: true, force: true }); } catch { }
  process.exit(code);
};
const post = async (path, body = {}, secret = SECRET) => { const res = await fetch(`${BASE}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) }); return { status: res.status, ...(await res.json().catch(() => ({}))) }; };
const check = async (ok, message) => { if (!ok) await finish(1, message); };

try {
  let up = false;
  for (const end = Date.now() + 90_000; Date.now() < end && !up;) { if (exited !== null) await finish(1, `wrangler exited early (${exited})`); try { up = (await fetch(`${BASE}/health`)).status === 200; } catch { } if (!up) await wait(500); }
  await check(up, "it did not start");
  await check((await post("status", {}, "wrong")).status === 401, "a wrong secret must be refused");
  const first = await post("status");
  await check(first.ok && first.mode === setting && first.rows === null && first.run === null && first.deleted === 0, `status: ${JSON.stringify(first)}`);
  for (const what of ["tick", "alarm", "begin", "finish"]) await check((await post(what)).status === 404, `${what} must not be offered`);
  const deleted = await post("start", { kind: "delete", limit: 1 });
  await check(deleted.status === 400 && /off|dry run|15:00/.test(deleted.error), `a delete without a dry run must be refused: ${JSON.stringify(deleted)}`);
  // The SQL of the copies, in this runtime. Nothing was deleted, so there is nothing.
  for (const slim of [true, false]) { const page = await post("cases", { from: 1, to: Date.now(), slim }); await check(page.ok && page.rows.length === 0 && page.next === "", `cases: ${JSON.stringify(page)}`); }
  await check((await post("thread", { threadId: "T1" })).rows?.length === 0, "thread");
  const begun = await post("start", { kind: "dry" }), clock = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(11, 16);
  if (clock >= "14:59" && clock < "17:45") await check(begun.status === 400 && /15:00/.test(begun.error), `quiet time: ${JSON.stringify(begun)}`);
  else {
    await check(begun.ok && (await post("start", { kind: "dry" })).status === 400, `one run at a time: ${JSON.stringify(begun)}`);
    // Without Lark keys it cannot read the table: the run is kept, says why, and tries again later.
    let run = null;
    for (let i = 0; i < 40 && !run?.problem; i++) { await wait(500); ({ run } = await post("status")); }
    await check(run?.problem && run.tries === 1 && run.deleted === 0, `a dry run without Lark keys: ${JSON.stringify(run)}`);
    await post("stop"); const after = await post("status");
    await check(after.run === null && after.last.dry?.ok === false && after.last.dry.problem === "Stopped by hand.", `stop: ${JSON.stringify(after)}`);
  }
  await finish(0, "case clean-up server smoke ok: secret, setting, the copies' SQL, no delete without a dry run, and a run that waits for Lark in the real runtime");
} catch (error) { await finish(1, error.stack || error.message); }
