// Player Profile: the one-time work before go-live. Run it yourself; without an option it is a DRY RUN and writes nothing.
//
//   node scripts/profile-topup.mjs               dry run: counts, new rows and problems per brand
//   node scripts/profile-topup.mjs --save-old    saves every claim from before the start time in the profile Worker as "already
//                                                applied". The profile tables are not touched. Then Player Profile is turned ON.
//                                                Only after a dry run of the last 60 minutes, and after you typed YES.
//   node scripts/profile-topup.mjs --top-up      adds the claims made after the start time (after --save-old). A second run adds nothing.
//
// PowerShell: $env:PROFILE_SERVER_URL = "https://..." and $env:PROFILE_SECRET = "..." first. Several Customer Approaching tables:
// $env:CA_TABLES = "tblAAA,tblBBB" (the table in use first). A case that is also in a backup copy counts once. It reads Lark through the profile Worker, so no Lark key is needed here.
// It prints brands, claim IDs and amounts, never player names or links.
import { pathToFileURL } from "node:url";
import { readCaseTables, stopWhenCleaned } from "./case-tables.mjs";
import { goLiveCheck, writeThenTurnOn } from "./go-live-check.mjs";
import { claimedAt, claimOf, FILLED_AT, linesByCase, pickRow, playerOf, sortClaim, startOfRow, toRm } from "../functions/_lib/player-profile.js";

const CA_TABLE = "tblrvDBbsHjdJ5QX";
const REASONS = {
  changed: "claimed before the start time, edited or undone after it",
  unclear: "no claim time found, so before or after the start time is not known",
  duplicate: "2 or more profile rows for this player",
  value: "the amount is below 0 or not a number",
  forgotten: "made after the start, not changed for 110 days, and unknown to the app (it keeps a claim 120 days): perhaps counted before",
  player: "the case has a Secret Wallet claim but no username",
  removed: "claimed before the start time, undone after it, and the case row is deleted: check this player by hand (the claim ID is in the Bonus Claim Log)",
};
const LISTED = 200;
const KNOWN_MS = 110 * 86_400_000; // the profile server forgets a claim 120 days after its last change
const SITES_HEAR_IT_MS = 20_000; // a site keeps the last answer for 15 seconds

// Does "Left Secret Wallet" take off what the player's profile says? Before the formula is changed this shows who would get
// another number; afterwards that the new formula is right for everybody.
const PNL_REASONS = {
  brand: "this brand has no Player Profile table, so the new formula takes off nothing",
  none: "no Player Profile row, so the new formula takes off nothing",
  several: "2 or more Player Profile rows, so the new formula takes off all of them together",
  total: "the profile has another Total Claim",
  bad: "a number is empty or could not be read",
};
export function pnlCheck({ profiles, rows }) {
  const differs = [];
  for (const { recordId, username, brand, taken, bad } of rows) {
    const player = playerOf(username, brand), mine = (player && profiles.get(player.key)) || [];
    const total = mine.reduce((sum, row) => sum + (row.total ?? 0), 0);
    if (bad || mine.some((row) => row.total === null)) differs.push({ recordId, brand, why: "bad", now: taken ?? 0, profile: total });
    else if (taken !== null && taken !== total) differs.push({ recordId, brand, why: !player ? "brand" : !mine.length ? "none" : mine.length > 1 ? "several" : "total", now: taken, profile: total });
  }
  return { rows: rows.length, differs };
}

export async function topUp({ url, secret, tables = [CA_TABLE], mode = "dry-run", fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, dryRuns, question, now }) {
  if (!url || String(secret || "").length < 32) throw new Error("Set PROFILE_SERVER_URL and PROFILE_SECRET first.");
  if (!/^https:$|^http:$/.test(new URL(url).protocol) || (new URL(url).protocol === "http:" && !["127.0.0.1", "localhost"].includes(new URL(url).hostname))) throw new Error("PROFILE_SERVER_URL must start with https://");
  const check = goLiveCheck({ part: "profile", url, tables, dryRuns, question, now, log });
  const dryRun = mode === "save-old" ? check.dryRun() : null;
  const ask = async (what, body = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response, data;
      try {
        response = await fetcher(`${url.replace(/\/+$/, "")}/${what}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        data = await response.json();
      } catch (error) { data = { error: `no answer (${error.message})` }; }
      if (response?.ok && data?.ok) return data;
      // Every request here can safely be sent again: the Worker counts each claim once.
      if (response?.status === 400 || response?.status === 401 || attempt >= 3) throw new Error(`${what}: ${data?.error || `HTTP ${response?.status}`}`);
      await pause(2_000 * (attempt + 1));
    }
  };
  const readAll = async (label, body) => {
    const rows = [];
    let pageToken = "";
    do { const page = await ask("scan", { ...body, pageToken }); rows.push(...page.rows); pageToken = page.next; await pause(250); } while (pageToken);
    log(`Read ${rows.length} rows: ${label}`);
    return rows;
  };
  const inGroups = async (items, size, job, gap = 0) => { for (let i = 0; i < items.length; i += size) { await job(items.slice(i, i + size)); if (gap) await pause(gap); } };

  await stopWhenCleaned({ url, secret, fetcher, pause });
  const switches = await ask("switches");
  if (mode === "top-up" && !switches.write) throw new Error("Player Profile is not ON yet. Run --save-old first.");

  const profiles = new Map();
  for (const group of ["TC", "ZYRA"]) for (const row of await readAll(`Player Profile ${group}`, { what: "profiles", group })) {
    const player = playerOf(row.username, row.brand);
    if (player) profiles.set(player.key, [...(profiles.get(player.key) || []), { ...row, fields: { Username: row.username, Brand: row.brand } }]);
  }
  const lines = await readAll("Bonus Claim Log", { what: "log" });
  const byCase = linesByCase(lines.filter((line) => line.caseId));
  const { cases, twice, leftOut } = await readCaseTables({ tables, readAll, log });

  const brands = new Map(), problems = [], players = new Map();
  let skipped = 0;
  const brandLine = (brand) => { if (!brands.has(brand)) brands.set(brand, { old: 0, oldCents: 0, claims: 0, cents: 0, corrections: 0, newRows: 0, problems: 0 }); return brands.get(brand); };
  const problem = (row, why) => { brandLine(row.brand || "(no brand)").problems += 1; problems.push({ brand: row.brand || "(no brand)", caseId: row.caseId, why }); };

  // A deleted case never lowers a total. Only an undo that nobody can see any more is shown: the claim is still in the total.
  // Undone while the write switch was ON: the Worker heard about it at once.
  for (const [caseId, logged] of byCase) {
    const last = logged.at(-1);
    if (cases.has(caseId) || !/^undo:/.test(last.program) || last.at <= FILLED_AT || logged[0].at > FILLED_AT || (switches.write && last.at >= switches.writeAt)) continue;
    problem({ caseId, brand: last.brand }, "removed");
  }

  for (const row of cases.values()) {
    let claim;
    try { claim = claimOf(row); if (claim && !(claim.cents >= 0)) throw new Error("below 0"); } catch (_) { problem(row, "value"); continue; }
    const logged = byCase.get(row.caseId) || [];
    // Without a claim only an undo matters, and an undo that is not in the profile yet is from after the totals were filled.
    if (!claim && !logged.length && row.modifiedAt > 0 && row.modifiedAt <= FILLED_AT) continue;
    const player = playerOf(row.username, row.brand);
    if (!player) { if (claim) { if (row.username) skipped += 1; else problem(row, "player"); } continue; }
    if (!players.has(player.key)) {
      const { row: found, several } = pickRow(profiles.get(player.key) || [], player);
      players.set(player.key, { player, several: !!several, hasRow: !!found, start: found ? startOfRow(found.createdAt) : FILLED_AT, cases: [] });
    }
    players.get(player.key).cases.push({ row, claim, logged });
  }

  // What the Worker already knows decides first; only the others are sorted by their times.
  const all = [...players.values()];
  await inGroups(all, 25, async (part) => {
    const { answers } = await ask("known", { players: part.map(({ player, cases: list }) => ({ player, caseIds: list.map(({ row }) => row.caseId) })) });
    part.forEach((item, i) => { item.known = answers[i]; });
  });

  const seeds = [], reports = [];
  let notSaved = 0;
  for (const item of all) {
    const claims = [], changes = [];
    for (const { row, claim, logged } of item.cases) {
      const known = item.known[row.caseId];
      const count = brandLine(item.player.brand);
      if (known?.pending && known.state !== "unknown") continue; // on its way, or already in the admin list
      const report = () => {
        const at = claimedAt(logged), created = Math.min(row.createdAt || row.modifiedAt, row.modifiedAt || row.createdAt), changed = row.modifiedAt || row.createdAt;
        return { caseId: row.caseId, before: null, after: claim, createdAt: row.createdAt, at: changed, from: at || created, until: at || changed, claimAt: at || changed };
      };
      if (known?.state === "applied" || known?.state === "base") {
        if (claim && known.cents === claim.cents && known.counter === claim.counter) continue;
        // Edited or undone while the switch was OFF: the Worker knows the amount that was applied, so this is no guess.
        if (item.several) { problem(row, "duplicate"); continue; }
        changes.push({ ...report(), before: { cents: known.cents, counter: known.counter } });
        count.corrections += 1;
        continue;
      }
      // Seen by the Worker, and nothing applied now (an undone claim, for example): a claim on it is not counted yet.
      const open = known?.state === "new" || known?.state === "undone";
      const kind = open ? (claim ? "new" : "none") : sortClaim(row, item.start, logged);
      if (kind === "none") continue;
      if (item.several) { problem(row, "duplicate"); continue; }
      if (kind === "old") { claims.push({ caseId: row.caseId, cents: claim.cents, counter: claim.counter, at: row.modifiedAt || row.createdAt }); count.old += 1; count.oldCents += claim.cents; continue; }
      if (kind !== "new") { problem(row, kind); continue; }
      if (!known && Math.max(row.createdAt, row.modifiedAt) < (now || Date.now)() - KNOWN_MS) { problem(row, "forgotten"); continue; }
      changes.push(report());
      count.claims += 1; count.cents += claim.cents;
      if (!item.hasRow && !item.counted) { item.counted = true; count.newRows += 1; }
    }
    if (claims.length) { seeds.push({ player: item.player, claims }); notSaved += claims.length; }
    if (changes.length) reports.push({ player: item.player, reports: changes });
  }

  const table = [...brands].sort(([a], [b]) => a.localeCompare(b)).map(([brand, line]) => ({
    Brand: brand, "Old claims to save": line.old, "Old RM": toRm(line.oldCents), "Claims to add": line.claims, "RM to add": toRm(line.cents), "Edits/undos": line.corrections, "New rows": line.newRows, Problems: line.problems,
  }));
  const withoutId = lines.filter((line) => !line.caseId).length;
  const result = { mode, table, problems, skipped, twice, leftOut, withoutId, notSaved, toAdd: reports.reduce((sum, item) => sum + item.reports.length, 0), saved: 0, sent: 0 };

  const numbers = [
    `Together: ${notSaved} old claims to save, ${result.toAdd} claims, edits and undos to add afterwards with --top-up, ${problems.length} not decided`,
    ...table.map((line) => `${line.Brand}: old claims ${line["Old claims to save"]} (RM${line["Old RM"]}), to add ${line["Claims to add"]} (RM${line["RM to add"]}), edits/undos ${line["Edits/undos"]}, new rows ${line["New rows"]}, not decided ${line.Problems}`),
  ];
  if (mode === "dry-run") check.remember(numbers);
  if (mode === "dry-run" && switches.write) {
    try { result.pnl = await pnlCheck({ profiles, rows: await readAll("P&L", { what: "pnl" }) }); }
    catch (error) { log(`P&L check not done: ${error.message}`); }
  }
  if (mode === "save-old") {
    await check.confirm(dryRun, numbers, `This saves ${notSaved} old claims as already applied (the Lark tables do not change) and then turns Player Profile ON for good, on both sites.`);
    await writeThenTurnOn({
      isOn: async () => (await ask("switches")).write,
      write: () => inGroups(seeds, 25, async (part) => { for (const answer of (await ask("seed", { players: part })).answers) result.saved += answer.saved; }),
      // The last request, and the only one that turns anything ON. There is no button for it on the admin page.
      turnOn: () => ask("golive", { claims: all.reduce((sum, item) => sum + Object.values(item.known).filter((known) => known.state === "base").length, 0) + result.saved, by: "Go-live script", via: "script" }),
    });
    log("Player Profile is ON. Waiting 20 seconds, until both sites know it.");
    await pause(SITES_HEAR_IT_MS);
  }
  if (mode === "top-up") {
    if (notSaved) throw new Error(`${notSaved} old claims are not saved yet. Run --save-old first, then --top-up again. Nothing was added.`);
    // A few players at a time, so the agents' own lookups are not slowed down.
    await inGroups(reports, 3, async (part) => { for (const answer of (await ask("topup", { players: part })).answers) { if (answer.off) throw new Error("Player Profile was turned OFF. Stopped; run it again later, nothing counts twice."); result.sent += answer.pending || 0; } }, 1_500);
    // The admin page stops asking for a top-up, unless the switch was OFF again in the meantime.
    await ask("toppedup", { epoch: switches.epoch });
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => !["--save-old", "--top-up"].includes(arg));
  try {
    if (unknown.length || args.length > 1) throw new Error("Use no option (dry run), --save-old or --top-up.");
    const mode = args[0]?.slice(2) || "dry-run";
    const tables = (process.env.CA_TABLES || CA_TABLE).split(/[\s,]+/).filter(Boolean);
    const result = await topUp({ url: process.env.PROFILE_SERVER_URL, secret: process.env.PROFILE_SECRET, tables, mode });
    console.log(mode === "dry-run" ? "\nDRY RUN: nothing was written.\n" : "");
    console.table(result.table);
    console.log(`Claims of brands without a profile table (skipped): ${result.skipped}`);
    console.log(`Bonus Claim Log lines without a claim ID (not used): ${result.withoutId}`);
    for (const [why, text] of Object.entries(REASONS)) {
      const list = result.problems.filter((item) => item.why === why);
      if (!list.length) continue;
      console.log(`\n${list.length} not decided: ${text}`);
      for (const item of list.slice(0, LISTED)) console.log(`  ${item.brand}  ${item.caseId}`);
      if (list.length > LISTED) console.log(`  … and ${list.length - LISTED} more`);
    }
    if (result.pnl) {
      const { rows, differs } = result.pnl;
      console.log(`\nP&L CHECK: ${differs.length} of ${rows} players have another "Left Secret Wallet" than Secret Wallet + Total Claim of the profile.`);
      for (const [why, text] of Object.entries(PNL_REASONS)) {
        const list = differs.filter((item) => item.why === why);
        if (!list.length) continue;
        console.log(`\n${list.length} players: ${text}`);
        for (const item of list.slice(0, LISTED)) console.log(`  ${item.brand}  P&L row ${item.recordId}  now RM${toRm(item.now)}, profile RM${toRm(item.profile)}`);
        if (list.length > LISTED) console.log(`  … and ${list.length - LISTED} more`);
      }
    }
    if (mode === "save-old") console.log(`\nSaved as already applied: ${result.saved}. The profile tables were not changed.\nPlayer Profile is ON now. Run --top-up next.`);
    if (mode === "top-up") console.log(`\nSent: ${result.sent} of ${result.toAdd}. They are written one by one. Wait 5 minutes, then do a dry run: "Claims to add" must be 0.`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
