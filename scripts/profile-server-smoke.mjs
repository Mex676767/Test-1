// Runs the profile Worker (profile-server/) in the real Workers runtime. It gets no Lark keys, so it cannot call Lark: this
// checks what the fakes cannot, that it loads, keeps its state in the two Durable Objects and answers only with the secret.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRANGLER = process.env.WRANGLER_VERSION || "3.114.17";
const PORT = Number(process.env.SMOKE_PORT || 8797);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "smoke-test-secret-0123456789-0123456789";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = mkdtempSync(join(tmpdir(), "profile-smoke-"));
const useShell = process.platform === "win32";
const child = spawn(useShell ? "npx.cmd" : "npx", ["--yes", `wrangler@${WRANGLER}`, "dev", "--config", "profile-server/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1",
  "--compatibility-date", "2024-09-23", "--persist-to", `"${state}"`, "--var", `PROFILE_SECRET:${SECRET}`].map((arg) => (useShell ? arg : arg.replace(/^"|"$/g, ""))),
  { stdio: ["ignore", "pipe", "pipe"], shell: useShell, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
let log = ""; let exited = null;
child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code) => { exited = code ?? 1; });
const finish = async (code, message) => {
  if (code) console.error(`profile server smoke FAILED: ${message}\n--- wrangler (last 40 lines) ---\n${log.trim().split("\n").slice(-40).join("\n")}`); else console.log(message);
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
  await check((await post("overview", {}, "wrong")).status === 401, "a wrong secret must be refused");
  const start = await post("switches");
  await check(start.ok && start.read === false && start.write === false, `the switches must start OFF: ${JSON.stringify(start)}`);
  const early = await post("switch", { name: "write", on: true, by: "smoke" });
  await check(early.status === 400 && /old claims/.test(early.error), `write ON before the old claims were saved: ${JSON.stringify(early)}`);
  const player = { username: "smokeplayer", brand: "RM" }, old = "recSmokeOld1";
  const seeded = await post("seed", { players: [{ player, claims: [{ caseId: old, cents: 1800, counter: "Grace Period", at: 1 }] }] });
  await check(seeded.answers?.[0].saved === 1, `seed: ${JSON.stringify(seeded)}`);
  const known = await post("known", { players: [{ player, caseIds: [old] }] });
  await check(known.answers?.[0][old]?.state === "base" && known.answers[0][old].cents === 1800, `known: ${JSON.stringify(known)}`);
  await post("seeded", { claims: 1 });
  const on = await post("switch", { name: "write", on: true, by: "smoke" });
  await check(on.switches?.write.on === true && on.log?.[0].by === "smoke", `write ON: ${JSON.stringify(on)}`);
  // Without Lark keys the change cannot be written: it must be kept and wait, and the caller must not notice.
  const now = Date.now();
  const claim = await post("claim", { player, was: player, caseId: "recSmokeNew1", before: null, after: { cents: 500, counter: "TOP LTV" }, at: now, from: now, until: now });
  await check(claim.ok && claim.pending === 1, `claim: ${JSON.stringify(claim)}`);
  await wait(1_500);
  const kept = await post("known", { players: [{ player, caseIds: ["recSmokeNew1"] }] });
  await check(kept.answers?.[0].recSmokeNew1?.pending === true, `the change must be kept: ${JSON.stringify(kept)}`);
  await check((await post("claim", { player: { username: "x", brand: "AS" }, was: null, caseId: "recSmokeNew2", after: null })).ok === true, "a brand without a table is skipped");
  // The player table runs on the object's own SQL database; a lookup puts a row into it.
  await check((await post("players")).off === true, "read switch OFF must send no players");
  await post("switch", { name: "read", on: true, by: "smoke", via: "test" });
  await post("looked", { player, row: { recordId: "recSmokeRow1", createdAt: 1, fields: { Username: "smokeplayer", Brand: "RM", Name: "Smoke", "Total Claim": -18, "Current SW": 100, "Total Bonuses Claimed": 2 } } });
  const list = await post("players", { q: "SMOKE", brand: "RM", sort: "balance", down: true });
  await check(list.total === 1 && list.rows[0].balance === 82 && list.rows[0].claims === 2, `players: ${JSON.stringify(list)}`);
  await check((await post("player", { id: "recSmokeRow1" })).player?.wallet.total === -18, "one player");
  await check((await post("switch", { name: "write", on: false, by: "smoke" })).switches?.write.on === false, "write OFF");
  // Inquiries: refused before the old cases are marked; then counted once in the database, and the report's SQL runs here.
  await check((await post("inquiry", { caseId: "recSmokeInq0", at: now })).off === true, "inquiry switch OFF must keep nothing");
  await check((await post("switch", { name: "inquiries", on: true, by: "smoke" })).status === 400, "inquiry switch ON before the old cases were marked");
  await post("inquirymarked");
  await check((await post("switch", { name: "inquiries", on: true, by: "smoke" })).switches?.inquiries.on === true, "inquiry switch ON");
  const inquiry = { caseId: "recSmokeInq1", createdAt: Date.parse("2027-01-04T10:00:00+08:00"), table: "tblSmoke00001", player, was: player, before: [], after: ["Game Tips", "TOP P&L"], at: now };
  for (let i = 0; i < 2; i++) await check((await post("inquiry", inquiry)).kept === true, "inquiry kept");
  await post("inquiry", { ...inquiry, after: ["Feedback", "TOP P&L"], at: now + 1 }); await wait(1_000);
  for (const by of [["day"], ["week"], ["month", "inquiry"], ["brand", "player"], ["name"]]) {
    const { report } = await post("inquiryreport", { query: { by, tier: "(empty)" } });
    await check(report?.total === 2 && report.players === 1, `report by ${by}: ${JSON.stringify(report)}`);
  }
  const file = await post("inquirydownload", { query: { by: ["inquiry"] }, group: ["Feedback"], page: 1, by: "smoke", via: "test" });
  await check(file.detail?.rows.length === 1 && file.detail.rows[0].case_id === "recSmokeInq1", `detail: ${JSON.stringify(file.detail)}`);
  await check((await post("overview")).log[0].what === "download", "the download is written down");
  await check((await post("players", { sort: "inquiries", down: true, inquiry: "Feedback", lastFrom: "2027-01-04" })).rows?.[0]?.inquiries === 2, "player table with inquiries");
  await check((await post("inquirycases", { mode: "check", players: [] })).status === 400, "the script needs the copy of the profile tables first");
  await finish(0, "profile server smoke ok: secret, switches, old claims and a waiting change, the player table and the inquiries in the real runtime");
} catch (error) { await finish(1, error.stack || error.message); }
