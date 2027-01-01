// Runs the claim log Worker (claim-server/) in the real Workers runtime. It gets no Lark keys, so it cannot call Lark: this checks
// what the fakes cannot, that it loads, that its SQL works there, and that it keeps a claim while Lark cannot be reached.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8795);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "smoke-test-secret-0123456789-0123456789";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = mkdtempSync(join(tmpdir(), "claim-smoke-"));
const useShell = process.platform === "win32";
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "claim-server/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1",
  "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, "--var", `CLAIM_LOG_SECRET:${SECRET}`].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = ""; let exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (code, message) => {
  if (code) console.error(`claim server smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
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
  const at = Date.now(), claim = { eventTime: at, caRecordId: "recSmoke1", accountKey: "lc1", chatId: "SMOKE1", threadId: "T1", agentName: "Smoke", brand: "RM", claim: { program: "ltvTest", inquiry: "LTV", amount: "18", atlApprovedBy: "" } };
  await check((await post("save", claim)).existing === false && (await post("save", claim)).existing === true, "the same claim is one line");
  await check((await post("save", { ...claim, claim: { program: "x", amount: "much" } })).status === 400, "a wrong amount is refused");
  await check((await post("save", { ...claim, eventTime: at + 1_000, claim: undefined, remove: true })).existing === false, "an undo is taken");
  const onCase = await post("caseclaims", { cases: [claim.caRecordId, "recNone"] }), mine = onCase.cases?.[claim.caRecordId];
  await check(onCase.ok && mine?.undone === true && mine.open.length === 0 && !onCase.cases.recNone, `claims on a row: ${JSON.stringify(onCase)}`);
  const synced = await post("sync");
  // Without Lark settings nothing can be sent: both lines are kept and wait. The undo goes by the database alone.
  await check(synced.ok && synced.waitingBase === 2 && synced.waitingSheet === 2 && synced.undos === 0, `sync: ${JSON.stringify(synced)}`);
  await check((await post("lines", { chats: ["SMOKE1"] })).ready === false, "QA export stays on the Base table before the first copy");
  await check((await post("readers", { on: true })).status === 400, "no switch before the first copy");
  const list = await post("list", { after: 0 }), logged = await post("log");
  await check(list.rows?.length === 2 && list.rows[0].cents === 1800 && list.rows[1].cents === -1800 && list.next === 0 && logged.rows?.[0].amount === 18, `list: ${JSON.stringify([list, logged])}`);
  const setup = await post("setup");
  await check(setup.ok && setup.base !== "ok" && setup.sheet !== "ok", `setup: ${JSON.stringify(setup)}`);
  // The old claims have their own table. Not before the claim log was copied; a wrong row is refused; the sheet is not set here.
  const old = { case_id: "recSmokeOld1", chat: "", thread: "", account: "", agent: "Smoke", brand: "RM", program: "", inquiry: "LTV", amount: null, at: 0, atl: "", username: "0123", source: "July", note: "no amount" };
  const early = await post("oldsave", { rows: [old] }), none = await post("oldlist"), tab = await post("oldsetup");
  await check(early.status === 400 && /not copied/.test(early.error) && none.ok && none.rows.length === 0 && tab.ok && tab.sheet !== "ok", `old claims: ${JSON.stringify([early, none, tab])}`);
  const back = await post("oldremove", { source: "June" }), other = await post("oldremove", { source: "July" });
  await check(tab.early?.join() === "April,May,June" && back.ok && other.status === 400, `only April, May and June can be taken out: ${JSON.stringify([tab, back, other])}`);
  const all = await post("oldclaims"), noSecret = await post("oldclaims", {}, "wrong");
  await check(all.ok && all.rows.length === 0 && all.next === "" && noSecret.status === 401, `the old claims for the double check: ${JSON.stringify([all, noSecret])}`);
  const inside = await post("playerclaims", { username: "0123", cases: [] });
  await check(!inside.ok && !inside.old, `the claims of a player are not offered on the internet: ${JSON.stringify(inside)}`);
  await finish(0, "claim server smoke ok: secret, one line for one claim, an undo, and lines that wait for Lark in the real runtime");
} catch (error) { await finish(1, error.stack || error.message); }
