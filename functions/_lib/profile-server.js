// The Player Profile Worker ("rtn-player-profile", profile-server/). It alone writes claims, names and links to the two
// profile tables, and it keeps the two switches. Not set up (PROFILE_SERVER_URL, PROFILE_SECRET) = off: everything as before.
// It also counts the inquiries (its switch "Save inquiries").
//   KV profile-out:<time>:<record id>[:inquiry] -> a saved claim or inquiry the Worker could not be told about; sent again later
//      (:claimdate, :casedate -> for the date of the last claim of each bonus)
import { bonusesIn, claimOf, playerOf, pickRow, PF } from "./player-profile.js";
import { CA, parseChatLink } from "./ca-row.js";
import { isTrainingRecord } from "./training.js";
import { toDisplay, TABLE_CUSTOMER_APPROACHING } from "./lark.js";

const OUTBOX = "profile-out:";
const OUTBOX_SECONDS = 90 * 86_400;
const OUTBOX_EVERY_MS = 5 * 60_000;
const SWITCHES_TTL_MS = 15_000;
const PREPARE_MS = 8_000;

const address = (env) => String(env?.PROFILE_SERVER_URL || "").trim().replace(/\/+$/, "");
export const profileServerOn = (env) => Boolean(address(env) && String(env?.PROFILE_SECRET || "").trim());

// The answer; { refused } when the Worker will never take this request; null when it is off or cannot be reached.
export async function askProfileServer(env, what, body = {}, timeout = 5_000) {
  if (!profileServerOn(env)) return null;
  try {
    const response = await fetch(`${address(env)}/${what}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.PROFILE_SECRET).trim()}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    if (response.ok && data?.ok) return data;
    // 404: this Worker is older and does not know the request (inquiries); kept, it would hold up the claims behind it.
    return [400, 404].includes(response.status) ? { refused: true, error: String(data?.error || "") } : null;
  } catch (_) { return null; }
}

// A switch that cannot be read is OFF. `answered`: the Worker said so itself; `wasOn`: its last answer was that writing is ON.
// `datesToo`: send or keep reports for the dates; no answer = as in the last answer, and yes when there was none yet.
// No answer is remembered as well, so a Worker that is down holds up one request in 15 seconds, not each of them.
const NOTHING = { at: 0, address: "", read: false, write: false, inquiries: false, datesToo: true, answered: false, wasOn: false };
let known = NOTHING;
export function forgetSwitches() { known = NOTHING; outboxAt = 0; }
export async function profileSwitches(env, timeout = 2_000) {
  if (!profileServerOn(env)) return NOTHING;
  if (known.address === address(env) && Date.now() - known.at < SWITCHES_TTL_MS) return known;
  const answer = await askProfileServer(env, "switches", {}, timeout);
  const answered = !!answer && !answer.refused, write = answered && answer.write === true;
  known = { at: Date.now(), address: address(env), read: answered && answer.read === true, write, inquiries: answered && answer.inquiries === true, datesToo: answered ? answer.dates === true : known.address !== address(env) || known.datesToo, answered, wasOn: answered ? write : known.address === address(env) && known.wasOn };
  return known;
}

// ---- claims (lark-record.js) ----
export const CLAIM_COLUMNS = [CA.username, CA.brand, CA.inquiry, CA.amount, CA.claimSecret];
const claimIn = (fields) => claimOf({ claimSecret: fields?.[CA.claimSecret], inquiry: fields?.[CA.inquiry], amount: fields?.[CA.amount] });

// Around one save of a case: before() is awaited, after() runs beside the agent's request. Neither can fail the save.
export function claimWatch(event, recordId, body, row, createdAt = 0) {
  const { env } = event;
  if (!profileServerOn(env) || isTrainingRecord(recordId)) return { before: async () => {}, after: () => {} };
  const username = toDisplay(row?.[CA.username]).trim() || String(body.username || "").trim();
  const was = { username, brand: toDisplay(row?.[CA.brand]).trim() || String(body.brand || "").trim() };
  // Asked now, beside the rest of the save. Not live yet: nothing is prepared and nothing is sent; --top-up adds those claims.
  const switches = profileSwitches(env);
  let held = null, unreadable = false, from = 0, live = false, dated = false;
  try { held = claimIn(row); } catch (_) { unreadable = true; }
  const wanted = (fields) => ({ player: { username, brand: CA.brand in fields ? fields[CA.brand] : was.brand }, after: claimIn(fields) });
  return {
    // A new claim: the starting total of a player without a profile row is read now, before the claim is in the table.
    async before(fields) {
      try {
        const { write, inquiries, datesToo, answered, wasOn } = await switches;
        live = write || inquiries || !answered; dated = datesToo;
        const { player, after } = wanted(fields);
        const known = playerOf(player.username, player.brand);
        const moved = known?.key !== playerOf(was.username, was.brand)?.key;
        if ((write || wasOn) && after && !unreadable && known && (!held || moved)) await askProfileServer(env, "prepare", { player, caseId: recordId }, PREPARE_MS);
      } catch (error) { console.warn("Profile not prepared", String(error?.message || error).slice(0, 120)); }
      from = Date.now();
    },
    after(fields) {
      if (!live) return;
      try {
        const until = Date.now();
        const { player, after } = wanted(fields);
        // The case's inquiries. An undone claim says nothing: its inquiry stays counted until another one is chosen.
        if (fields[CA.inquiry]?.length) event.waitUntil?.(deliver(env, { player, was, caseId: recordId, createdAt, table: TABLE_CUSTOMER_APPROACHING, before: namesIn(row?.[CA.inquiry]), after: namesIn(fields[CA.inquiry]), claim: !!after, at: from }, "inquiry"));
        if (!playerOf(player.username, player.brand) && !playerOf(was.username, was.brand)) {
          if (after || held) console.log("Profile skipped: no profile table for this brand");
          return;
        }
        // The bonuses on the case while Claim Secret is ticked, for their dates. A report of its own: it never holds up a claim.
        const ticked = (cells) => (cells?.[CA.claimSecret] === true ? bonusesIn(cells[CA.inquiry]) : []), now = ticked(fields), before = ticked(row);
        if (dated && (now.length || before.length)) event.waitUntil?.(deliver(env, { player, was, caseId: recordId, now, before, createdAt, at: until }, "casedate"));
        // An amount that could not be read counts as "there was a claim": the Worker then never adds the full amount.
        const report = { player, was, caseId: recordId, table: TABLE_CUSTOMER_APPROACHING, before: held || (unreadable ? { cents: 0, counter: "" } : null), after, at: from, from, until };
        event.waitUntil?.(deliver(env, report));
      } catch (error) { console.warn("Profile not told", String(error?.message || error).slice(0, 120)); }
    },
  };
}
// A claim, an undo or a Grace Period activation, as the agent pressed it (claim-log.js): the exact time for the date columns.
// kind: "claim", "undo", "activate" or "deactivate". It runs beside the agent's request and can never fail it.
export function claimDate(event, body, kind) {
  const { env } = event, player = playerOf(body.username, body.brand), at = Number(body.eventTime), caseId = String(body.caRecordId || "");
  const inquiry = kind === "claim" ? bonusesIn([body.claim?.inquiry]) : [];
  if (!profileServerOn(env) || !player || !caseId || !Number.isSafeInteger(at) || isTrainingRecord(caseId) || (kind === "claim" && !inquiry.length)) return;
  event.waitUntil?.((async () => {
    if ((await profileSwitches(env)).datesToo) await deliver(env, { player: { username: player.username, brand: player.brand }, caseId, kind, ...(inquiry.length ? { inquiry } : {}), at }, "claimdate");
  })().catch((error) => console.warn("Claim date not sent", String(error?.message || error).slice(0, 120))));
}
const isDate = (what) => what === "claimdate" || what === "casedate";
const namesIn = (value) => [].concat(value ?? []).map((name) => toDisplay(name).trim()).filter(Boolean);
async function deliver(env, report, what = "claim") {
  const answer = await askProfileServer(env, what, report, 10_000) || await askProfileServer(env, what, report, 10_000);
  if (answer) { await sendOutbox(env); return; }
  try { await env.UNKNOWN_TICKS.put(`${OUTBOX}${report.at}:${report.caseId}${what === "claim" ? "" : `:${what}`}`, JSON.stringify(what === "claim" ? report : { ...report, what }), { expirationTtl: OUTBOX_SECONDS }); outboxAt = 0; }
  catch (error) { console.error(what === "claim" ? "Profile change lost: run the top-up" : isDate(what) ? "Date of a claim lost: run scripts/bonus-dates.mjs with --save" : "Inquiry lost: run the inquiry script with --add", JSON.stringify({ case: report.caseId, error: String(error?.message || error).slice(0, 80) })); }
}

// ---- changes the Worker could not be told about ----
let outboxAt = 0;
export async function outboxSize(env) {
  try { return (await env.UNKNOWN_TICKS.list({ prefix: OUTBOX, limit: 100 })).keys.length; } catch (_) { return null; }
}
export async function sendOutbox(env, { force = false } = {}) {
  if (!profileServerOn(env) || !env.UNKNOWN_TICKS || (!force && Date.now() - outboxAt < OUTBOX_EVERY_MS)) return;
  outboxAt = Date.now();
  try {
    for (const { name } of (await env.UNKNOWN_TICKS.list({ prefix: OUTBOX, limit: 20 })).keys) {
      const report = JSON.parse((await env.UNKNOWN_TICKS.get(name)) || "null");
      // A date never holds up the claims behind it.
      if (report && !(await askProfileServer(env, report.what || "claim", report))) { if (isDate(report.what)) continue; return; }
      await env.UNKNOWN_TICKS.delete(name);
    }
  } catch (error) { console.warn("Profile outbox not sent", String(error?.message || error).slice(0, 120)); }
}

// ---- a lookup (lark-search.js) ----
// The player's profile, or null for "as before": switch OFF, no table for the brand, two rows, or not readable.
export async function readProfile(env, { username, brand, search }) {
  const player = playerOf(username, brand);
  if (!player || !(await profileSwitches(env)).read) return null;
  const table = env[`LARK_TABLE_PROFILE_${player.group}`];
  if (!table) return null;
  const { row, several } = pickRow(await search(table, [
    { field_name: PF.username, operator: "is", value: [player.username] },
    { field_name: PF.brand, operator: "is", value: [player.brand] },
  ], undefined, { automaticFields: true }), player);
  if (several) return null;
  const read = row ? { recordId: row.record_id, createdAt: Number(row.created_time) || 0, fields: row.fields || {} } : null;
  // Other capital letters: the copy in the Worker finds the row without another Lark call.
  const found = read || (await askProfileServer(env, "find", { player }, 2_000))?.row || null;
  return { player, read, found };
}
// Only the name goes to the widget. Wallet numbers, claim totals and bonus counts are for the admin page (owner decision).
export const profileForWidget = (profile) => ({ hasRow: !!profile.found, name: toDisplay(profile.found?.fields?.[PF.name]).trim() });
// After the answer went out: the row read goes into the backup copy, and the chat's link is noted.
export async function afterLookup(env, { username, brand, profile, chat }) {
  const player = playerOf(username, brand);
  if (!player || !profileServerOn(env)) return;
  const { chatId, threadId } = parseChatLink(chat?.link);
  const link = chatId && threadId && chat.startedAt > 0 && typeof chat.telegram === "boolean"
    ? { telegram: chat.telegram, url: `https://my.livechatinc.com/chats/${chatId}/${threadId}`, at: chat.startedAt } : null;
  if (profile?.read || (link && (await profileSwitches(env)).write)) await askProfileServer(env, "looked", { player, row: profile?.read || null, link });
  await sendOutbox(env);
}
