// What the widget's server and the top-up script may ask the profile Worker. index.js holds the two Durable Objects.
import { profileLark } from "./lark-profile.js";
import { centsIn, cleanName, PF, playerOf } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { checkColumns, datesOn, fillDates, sourceOfDates } from "./date-check.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
export const hubOf = (env) => env.PROFILE_HUB.get(env.PROFILE_HUB.idFromName("hub"));
export const ledgerOf = (env, player) => env.PROFILE_PLAYER.get(env.PROFILE_PLAYER.idFromName(player.key));

async function sameText(a, b) {
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? ""))));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const who = (input) => { const player = playerOf(input?.username, input?.brand); if (!player) throw bad("No profile table for this brand."); return player; };
const each = async (players, job) => { if (!Array.isArray(players) || players.length > 50) throw bad("At most 50 players at a time."); return { answers: await Promise.all(players.map(job)) }; };
const caseIdOf = (id) => { if (!/^rec[A-Za-z0-9]{4,40}$/.test(id || "")) throw bad("A claim ID is missing."); return id; };

const asked = async (promise) => { const answer = await promise; if (answer?.refused) throw bad(answer.refused); return answer; };
const centsOr = (value) => { try { return centsIn(value) ?? 0; } catch (_) { return null; } };
const person = ({ by, via }) => ({ by: String(by || "").slice(0, 120), via: String(via || "").slice(0, 40) });

const routes = {
  switches: async (env) => ({ ...(await hubOf(env).switches()), ...(datesOn(env) ? { dates: true } : {}) }),
  prepare: (env, body) => ledgerOf(env, who(body.player)).ask("prepare", { player: who(body.player), caseId: caseIdOf(body.caseId) }),
  // `was`: the player the case belonged to before this save. Another brand on the case moves its claim to the other row.
  async claim(env, { player: now, was, caseId, table, before, after, at, from, until }) {
    caseIdOf(caseId);
    const report = { caseId, table, at, from, until, claimAt: until };
    const player = playerOf(now?.username, now?.brand), old = playerOf(was?.username, was?.brand);
    if (!was || old?.key === player?.key) return player ? ledgerOf(env, player).ask("event", { player, ...report, before, after }) : {};
    const known = old && before ? (await ledgerOf(env, old).ask("known", { caseIds: [caseId] }))[caseId] : null;
    if (old && before) await ledgerOf(env, old).ask("event", { player: old, ...report, before, after: null });
    return player && after ? ledgerOf(env, player).ask("event", { player, ...report, before: known && known.state !== "unknown" ? null : before, after }) : {};
  },
  // ---- the date of the last claim of each bonus: PROFILE_BONUS_DATES. Requests of their own, so they can never hold up a claim ----
  // A line of the claim log: kind "claim", "undo", "activate" or "deactivate".
  claimdate(env, { player, caseId, kind, inquiry, at }) {
    if (!datesOn(env)) return { off: true };
    if (!(Number.isSafeInteger(at) && at > 0 && at < Date.now() + 86_400_000)) throw bad("The time is missing.");
    return ledgerOf(env, who(player)).ask("date", { player: who(player), what: "event", caseId: caseIdOf(caseId), kind, inquiry, at });
  },
  // A saved case: the bonuses on it while Claim Secret is ticked, now and before this save.
  async casedate(env, { player: next, was, caseId, now, before, at, createdAt }) {
    if (!datesOn(env)) return { off: true };
    caseIdOf(caseId);
    const player = playerOf(next?.username, next?.brand), old = playerOf(was?.username, was?.brand);
    if (old && old.key !== player?.key) {
      const { off, entry } = await ledgerOf(env, old).ask("date", { player: old, what: "out", caseId });
      if (off) return { off };
      if (player && entry) await ledgerOf(env, player).ask("date", { player, what: "take", caseId, entry });
    }
    return player ? ledgerOf(env, player).ask("date", { player, what: "saved", caseId, now, was: before, at, createdAt }) : {};
  },
  // For scripts/bonus-dates.mjs.
  datecolumns: (env) => checkColumns(profileLark(env)),
  datesource: (env, body) => sourceOfDates(env, body),
  datefill: (env, { players, mode }) => {
    if (!datesOn(env)) throw bad("PROFILE_BONUS_DATES is not \"on\" in the profile Worker.");
    if (!["check", "save"].includes(mode) || !Array.isArray(players) || players.length > 50) throw bad("At most 50 players at a time.");
    return fillDates({ lark: profileLark(env), ledger: (player) => ledgerOf(env, player), check: mode === "check", players: players.map(({ player, cases }) => ({ player: who(player), cases: cases.map((item) => ({ ...item, caseId: caseIdOf(item.caseId) })) })) });
  },
  datesfilled: (env, { players }) => hubOf(env).datesFilled({ players: Number(players) || 0 }),
  // Were rows of Customer Approaching deleted by the clean-up (cleanup-server/)? For the scripts that need the full table.
  casescleaned: (env) => hubOf(env).casesCleaned(),
  async name(env, { player, name }) {
    const clean = cleanName(name);
    if (!clean) throw bad("Enter a name between 1 and 60 characters on one line.");
    if (!(await hubOf(env).switches()).read) return { off: true };
    return ledgerOf(env, who(player)).ask("name", { player: who(player), name: clean });
  },
  // The copy of a player's row on this server.
  find: async (env, { player }) => ({ row: await hubOf(env).find(who(player)) }),
  lastuser: (env, { chatId, brand }) => { if (!/^[A-Za-z0-9_-]{6,80}$/.test(chatId || "")) throw bad("A chat ID is missing."); return hubOf(env).lastUser({ chatId, brand: String(brand || "") }); },
  // A lookup: the row it read goes into the backup copy, and the chat's link is noted.
  async looked(env, { player, row, link }) {
    const hub = hubOf(env);
    if (row) await hub.keepRow(who(player), row, { lookup: true });
    if (link) await hub.link({ player: who(player), ...link });
    return {};
  },
  overview: (env) => hubOf(env).overview(),
  // Retry, or "fixed by hand", for one line of the problem list.
  async resolve(env, { id, how, by, via }) {
    if (!["retry", "accept"].includes(how)) throw bad("Unknown action.");
    if (String(id).startsWith("inq:")) {
      const item = await hubOf(env).problem(String(id)), left = await asked(hubOf(env).inquiries("resolve", String(id), how));
      if (item && how === "accept") await hubOf(env).note({ what: "fixed", kind: "inquiry", claimId: item.caseId, brand: item.player.brand, ...person({ by, via }) });
      return { ...(await hubOf(env).overview()), message: left.problem || "" };
    }
    if (String(id).startsWith("date:")) {
      const item = await hubOf(env).problem(String(id)), left = item ? await ledgerOf(env, item.player).ask("retryDates") : {};
      return { ...(await hubOf(env).overview()), message: left.problem || "" };
    }
    if (/^(low|lost|empty|dates|daily):/.test(id)) {
      const item = await hubOf(env).problem(String(id)), left = await asked(hubOf(env).checkResolve(String(id), how));
      if (item && how === "accept") await hubOf(env).note({ what: "fixed", kind: item.kind, claimId: item.recordId || "", brand: item.player.brand, ...person({ by, via }) });
      return { ...(await hubOf(env).overview()), message: left.problem || "" };
    }
    const item = await hubOf(env).problem(String(id || ""));
    const left = item ? await ledgerOf(env, item.player).ask(how, { caseId: item.caseId }) : {};
    if (item && how === "accept") await hubOf(env).note({ what: "fixed", claimId: item.caseId, brand: item.player.brand, ...person({ by, via }) });
    return { ...(await hubOf(env).overview()), message: left.problem || "" };
  },
  // The admin page's player table: only from the copy, and only while the read switch is ON.
  players: (env, query) => asked(hubOf(env).players(query)),
  refresh: (env) => hubOf(env).refresh(),
  async player(env, { id }) {
    if (!(await hubOf(env).switches()).read) return { off: true };
    return { player: await hubOf(env).player(String(id || "")) };
  },
  async rename(env, { id, name }) {
    const row = await hubOf(env).player(String(id || ""));
    if (!row) throw bad("This player's row was not found. Press Refresh.");
    const saved = await routes.name(env, { player: row, name });
    return saved.off ? saved : { player: await hubOf(env).player(row.id) };
  },
  // For the script (scripts/profile-topup.mjs): pages to read, and a few players at a time.
  async scan(env, { what, group, table, pageToken, column }) {
    const lark = profileLark(env), from = String(pageToken || "");
    if (what === "cases" && /^tbl[A-Za-z0-9]{6,30}$/.test(table || "")) return lark.cases(table, from);
    if (what === "activated" && /^tbl[A-Za-z0-9]{6,30}$/.test(table || "")) return lark.activated(table, from, String(column || ""));
    if (what === "log") return lark.claimLog(from);
    if (what === "pnl") return lark.wallets(from);
    if (what === "profiles" && ["TC", "ZYRA"].includes(group)) {
      const { rows, next } = await lark.page(group, from);
      return { next, rows: rows.map(({ recordId, createdAt, fields }) => ({ recordId, createdAt, username: toDisplay(fields[PF.username]).trim(), brand: toDisplay(fields[PF.brand]).trim(), total: centsOr(fields[PF.total]) })) };
    }
    throw bad("Unknown page.");
  },
  known: (env, { players }) => each(players, async ({ player, caseIds }) => ledgerOf(env, who(player)).ask("known", { caseIds: caseIds.map(caseIdOf) })),
  seed: (env, { players }) => each(players, ({ player, claims }) => ledgerOf(env, who(player)).ask("seed", { player: who(player), claims: claims.map((claim) => ({ ...claim, caseId: caseIdOf(claim.caseId) })) })),
  // ---- inquiries: a saved case, the report, and the steps of scripts/inquiry-import.mjs ----
  inquiry: (env, { caseId, createdAt, table, player, was, before, after, claim, at }) => asked(hubOf(env).inquiries("event", { caseId: caseIdOf(caseId), createdAt: Number(createdAt) || 0, table, player, was, before, after, claim: claim === true, at: Number(at) || Date.now() })),
  inquiryreport: async (env, { query }) => ({ report: await asked(hubOf(env).inquiryReport(query || {})), options: await hubOf(env).inquiryOptions() }),
  inquirydetail: async (env, { query, group, page }) => ({ detail: await asked(hubOf(env).inquiryDetail(query || {}, { group: [].concat(group ?? []).slice(0, 2), page })) }),
  // The download is what the page shows. Who took it is written down first.
  async inquirydownload(env, { query, group, page, by, via }) {
    await hubOf(env).note({ what: "download", ...person({ by, via }) });
    return { report: await asked(hubOf(env).inquiryReport(query || {})), ...(group ? { detail: await asked(hubOf(env).inquiryDetail(query || {}, { group: [].concat(group).slice(0, 2), page })) } : {}) };
  },
  inquirytabs: async (env) => ({ tabs: await asked(hubOf(env).inquiries("tabs")) }),
  inquirysetup: (env) => asked(hubOf(env).inquiries("setup")),
  inquirylines: (env, { tab, from, to }) => { if (!(from >= 1 && to >= from && to - from < 5_000)) throw bad("At most 5,000 lines at a time."); return asked(hubOf(env).inquiries("lines", { tab: String(tab || ""), from, to })); },
  inquirycompare: (env, { pageToken }) => asked(hubOf(env).inquiries("comparePage", { pageToken: String(pageToken || "") })),
  inquirycases: (env, { players, mode }) => {
    if (!["check", "add"].includes(mode) || !Array.isArray(players) || players.length > 50) throw bad("At most 50 players at a time.");
    return asked(hubOf(env).inquiries("cases", { mode, players: players.map(({ player, cases }) => ({ player, cases: cases.map((item) => ({ ...item, caseId: caseIdOf(item.caseId) })) })) }));
  },
  // For scripts/inquiry-left-out.mjs. An older version does not know this name, so the script then stops before it writes.
  inquiryleftout: (env, { players, mode }) => {
    if (!["check", "add"].includes(mode) || !Array.isArray(players) || players.length > 50) throw bad("At most 50 players at a time.");
    if (players.reduce((sum, { cases }) => sum + cases.length, 0) > 500) throw bad("At most 500 cases at a time.");
    return asked(hubOf(env).inquiries("leftOut", { mode, players: players.map(({ player, cases }) => ({ player, cases: cases.map((item) => { if (item.month && !/^2026-(0[6-9]|1[0-2])$/.test(item.month)) throw bad("A month is wrong."); return { ...item, caseId: caseIdOf(item.caseId) }; }) })) }));
  },
  inquirystatus: (env) => asked(hubOf(env).inquiries("status")),
  inquirygolive: (env, { by, via }) => asked(hubOf(env).inquiriesGoLive(person({ by, via }))),
  inquiryadded: (env, { epoch }) => hubOf(env).inquiriesAdded({ epoch }),
  // For scripts/inquiry-catchup.mjs: the daily check once, by hand. It runs in the Worker; the script asks for the result.
  checkstart: (env, { mode }) => { if (!["dry", "add"].includes(mode)) throw bad("Unknown mode."); return asked(hubOf(env).checkStart(mode)); },
  checkresult: (env, { id }) => asked(hubOf(env).checkResult(String(id || ""))),
  toppedup: (env, { epoch }) => hubOf(env).toppedUp({ epoch }),
  // Only this one and `inquirygolive` turn anything ON: the last request of --save-old, and the first of the inquiry script's --add. None turns it OFF.
  golive: (env, { claims, by, via }) => hubOf(env).goLive({ claims: Number(claims) || 0, ...person({ by, via }) }),
  topup: (env, { players }) => each(players, ({ player, reports }) => ledgerOf(env, who(player)).ask("events", { player: who(player), reports: reports.map((report) => ({ ...report, caseId: caseIdOf(report.caseId), topup: true })) })),
};

async function run(env, what, input) {
  try { return { status: 200, body: { ok: true, ...(await routes[what](env, input)) } }; }
  catch (error) {
    if (error?.status !== 400) console.error(what, String(error?.message || error).slice(0, 200));
    return { status: error?.status || 502, body: { ok: false, error: String(error?.message || "It did not work. Try again.").slice(0, 200) } };
  }
}
// For the jobs Worker (inside.js), not from the internet: what the three scripts ask, and nothing else. -> { status, body }
const INSIDE = new Set(["casescleaned", "switches", "scan", "inquirystatus", "inquirytabs", "inquirylines", "inquirycompare", "inquiryleftout", "datecolumns", "datesource", "datefill"]);
export async function askInside(env, what, input) {
  if (!INSIDE.has(what) || !Object.hasOwn(routes, what)) return { status: 404, body: { ok: false } };
  if (what === "datefill" && input?.mode !== "check") return { status: 400, body: { ok: false, error: "Only reading." } };
  return run(env, what, input || {});
}

export async function handleRequest(request, env) {
  if (String(env.PROFILE_SECRET || "").length < 32) return json(503, { ok: false, error: "PROFILE_SECRET is not set (32 characters or more)." });
  const what = new URL(request.url).pathname.slice(1);
  if (what === "health" && request.method === "GET") return json(200, { ok: true });
  if (request.method !== "POST" || !Object.hasOwn(routes, what)) return json(404, { ok: false });
  if (!(await sameText(request.headers.get("Authorization"), `Bearer ${env.PROFILE_SECRET}`))) return json(401, { ok: false });
  const { status, body } = await run(env, what, (await request.json().catch(() => null)) || {});
  return json(status, body);
}
