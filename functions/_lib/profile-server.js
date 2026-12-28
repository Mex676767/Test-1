// The Player Profile Worker ("rtn-player-profile", profile-server/). It alone writes claims, names and links to the two
// profile tables, and it keeps the two switches. Not set up (PROFILE_SERVER_URL, PROFILE_SECRET) = off: everything as before.
//   KV profile-out:<time>:<record id> -> a saved claim the Worker could not be told about; sent again later
import { claimOf, playerOf, pickRow, PF } from "./player-profile.js";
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
    return response.status === 400 ? { refused: true, error: String(data?.error || "") } : null;
  } catch (_) { return null; }
}

// A switch that cannot be read is OFF.
let known = { at: 0, address: "", read: false, write: false };
export function forgetSwitches() { known = { at: 0, address: "", read: false, write: false }; outboxAt = 0; }
export async function profileSwitches(env, timeout = 2_000) {
  if (!profileServerOn(env)) return { read: false, write: false };
  if (known.address === address(env) && Date.now() - known.at < SWITCHES_TTL_MS) return known;
  const answer = await askProfileServer(env, "switches", {}, timeout);
  if (!answer || answer.refused) return { read: false, write: false };
  known = { at: Date.now(), address: address(env), read: answer.read === true, write: answer.write === true };
  return known;
}

// ---- claims (lark-record.js) ----
export const CLAIM_COLUMNS = [CA.username, CA.brand, CA.inquiry, CA.amount, CA.claimSecret];
const claimIn = (fields) => claimOf({ claimSecret: fields?.[CA.claimSecret], inquiry: fields?.[CA.inquiry], amount: fields?.[CA.amount] });

// Around one save of a case: before() is awaited, after() runs beside the agent's request. Neither can fail the save.
export function claimWatch(event, recordId, body, row) {
  const { env } = event;
  if (!profileServerOn(env) || isTrainingRecord(recordId)) return { before: async () => {}, after: () => {} };
  const username = toDisplay(row?.[CA.username]).trim() || String(body.username || "").trim();
  const was = { username, brand: toDisplay(row?.[CA.brand]).trim() || String(body.brand || "").trim() };
  let held = null, unreadable = false, from = 0;
  try { held = claimIn(row); } catch (_) { unreadable = true; }
  const wanted = (fields) => ({ player: { username, brand: CA.brand in fields ? fields[CA.brand] : was.brand }, after: claimIn(fields) });
  return {
    // A new claim: the starting total of a player without a profile row is read now, before the claim is in the table.
    async before(fields) {
      try {
        const { player, after } = wanted(fields);
        const known = playerOf(player.username, player.brand);
        const moved = known?.key !== playerOf(was.username, was.brand)?.key;
        if (after && !unreadable && known && (!held || moved)) await askProfileServer(env, "prepare", { player, caseId: recordId }, PREPARE_MS);
      } catch (error) { console.warn("Profile not prepared", String(error?.message || error).slice(0, 120)); }
      from = Date.now();
    },
    after(fields) {
      try {
        const until = Date.now();
        const { player, after } = wanted(fields);
        if (!playerOf(player.username, player.brand) && !playerOf(was.username, was.brand)) {
          if (after || held) console.log("Profile skipped: no profile table for this brand");
          return;
        }
        // An amount that could not be read counts as "there was a claim": the Worker then never adds the full amount.
        const report = { player, was, caseId: recordId, table: TABLE_CUSTOMER_APPROACHING, before: held || (unreadable ? { cents: 0, counter: "" } : null), after, at: from, from, until };
        event.waitUntil?.(deliver(env, report));
      } catch (error) { console.warn("Profile not told", String(error?.message || error).slice(0, 120)); }
    },
  };
}
async function deliver(env, report) {
  const answer = await askProfileServer(env, "claim", report, 10_000) || await askProfileServer(env, "claim", report, 10_000);
  if (answer) { await sendOutbox(env); return; }
  try { await env.UNKNOWN_TICKS.put(`${OUTBOX}${report.at}:${report.caseId}`, JSON.stringify(report), { expirationTtl: OUTBOX_SECONDS }); outboxAt = 0; }
  catch (error) { console.error("Profile change lost: run the top-up", JSON.stringify({ claim: report.caseId, error: String(error?.message || error).slice(0, 80) })); }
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
      if (report && !(await askProfileServer(env, "claim", report))) return;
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
