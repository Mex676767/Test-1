import { saveCaseContext, RETENTION_SECONDS } from "./_lib/case-context.js";
import { isTrainingWrite, isTrainingRecord } from "./_lib/training.js";
import { adapt } from "./_lib/adapt.js";
import { claimsOnCases } from "./_lib/case-claims.js";
import { dropSave, keptSaves } from "./_lib/unsaved-cases.js";
import { putRetained } from './_lib/retained-kv.js';
import { getRecord, deleteRecord, toDisplay, noteCounter, TABLE_CUSTOMER_APPROACHING } from "./_lib/lark.js";
import { CA, ownedBy, isBlank, linkUrl, parseChatLink } from "./_lib/ca-row.js";
import { caseRowsOf, sameChat } from "./_lib/case-chats.js";
import { putExclusion, clearExclusion, chatExclusion, exclusionReason, NO_REASON_WARNING } from "./_lib/exclusions.js";

export const TICK_TTL_SECONDS = RETENTION_SECONDS;
const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });
const clean = (value) => String(value ?? "").trim();
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const CHAT_ONLY_MS = 86_400_000;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_STALE = 10;

export const tickKey = (threadId, chatId, agent) => `t:${threadId || `c-${chatId}`}:${agent.toLowerCase()}`;

// A claim on this chat (any agent, still in the claim log) or a released amount on the row keeps the CA row.
async function chatHasClaim(kv, threadId, chatId) {
  for (const prefix of [threadId && `claim:${threadId}:`, chatId && `claim:c-${chatId}:`].filter(Boolean)) {
    const listed = await kv.list({ prefix, limit: 1 });
    if (listed.keys?.length) return true;
  }
  return false;
}
// Already gone (for example a repeat of a tick whose answer was lost): nothing is left to remove.
const recordMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
const releasedAmount = (fields) => !isBlank(fields?.[CA.amount]) && Number(toDisplay(fields[CA.amount])) !== 0;

// Pre-SentryAI behaviour, restored: an Unknown (no ID / confirmed Non-VVIP) chat keeps no CA row unless a bonus was claimed.
// Without a known reason the row stays: deleting it would leave the chat in neither the cases nor the exclusions.
async function removeCaseRow(record, recordId, agent, claimed, reason) {
  const fields = record?.fields || {};
  if (!ownedBy(toDisplay(fields[CA.agentName]).trim(), agent)) return { kept: "otherAgent" };
  if (claimed || releasedAmount(fields)) return { kept: "claimed" };
  if (!reason) return { kept: "noReason" };
  await deleteRecord(TABLE_CUSTOMER_APPROACHING, recordId);
  return { deleted: recordId };
}

// Another case row of this conversation: another agent's, or this agent's for another username. A chat known only by its
// chat ID can have old conversations too, so there only the last day counts. Unreadable counts as none: losing the
// exclusion is worse than having both, and the export drops an exclusion that has a case.
// The rows are read while the stale rows are being removed; the ones removed are left out afterwards.
function readCaseRows(chat) {
  return caseRowsOf([chat]).catch((error) => { console.warn("Case rows of the chat not checked", String(error?.message || error).slice(0, 160)); return []; });
}
function hasCaseRow(rows, chat, removed) {
  return rows.some((row) => !removed.includes(row.recordId) && sameChat(row, chat)
    && (chat.threadId && row.threadId ? true : row.createdTime > Date.now() - CHAT_ONLY_MS));
}

// Why the chat is excluded, or null when nothing says so. "No ID" is only for a customer who gave no username or UID.
async function tickReason(body, record, kv, ids) {
  const said = exclusionReason(body.reason);
  if (said === "Non-VVIP") return said;
  if (clean(body.reason) && !said) return null;
  // The lookup already confirmed this player as Non-VVIP; a later tick in the same chat does not undo that (an untick does).
  if (clean(toDisplay(record?.fields?.["VIP Status"])) === "Non-VVIP") return "Non-VVIP";
  const prior = await chatExclusion(kv, ids);
  if (prior?.source === "exclusion" && prior.reason === "Non-VVIP") return "Non-VVIP";
  if (said) return said;
  // Widgets not yet refreshed send no reason. They tick by themselves only on a confirmed Non-VVIP lookup; a tick by
  // hand is "No ID" only when the username box was empty.
  if (body.source === "auto") return "Non-VVIP";
  return typeof body.username === "string" && !clean(body.username) ? "No ID" : null;
}

// Leftover blank rows of the same chat, created by earlier lookups of this agent.
// Each row is still read before it is deleted; the rows are handled side by side instead of one after another.
async function removeStaleRows(ids, agent, threadId, chatId) {
  const removed = await Promise.all(ids.map(async (recordId) => {
    try {
      if (isTrainingRecord(recordId)) return null;
      const record = await getRecord(TABLE_CUSTOMER_APPROACHING, recordId);
      const f = record?.fields || {};
      if (isTrainingWrite({ recordId, username: toDisplay(f[CA.username]) })) return null;
      if (toDisplay(f[CA.agentName]).trim() !== agent) return null;
      if (!isBlank(f[CA.inquiry]) || !isBlank(f[CA.status]) || releasedAmount(f)) return null;
      const link = parseChatLink(linkUrl(f[CA.link]));
      if (!(threadId && link.threadId === threadId) && !(chatId && link.chatId === chatId)) return null;
      await deleteRecord(TABLE_CUSTOMER_APPROACHING, recordId);
      return recordId;
    } catch (_) { return null; }
  }));
  return removed.filter(Boolean);
}

export async function handler(event) {
  try {
    const kv = event.env?.UNKNOWN_TICKS;
    if (!kv) return reply(200, { ok: false, notConfigured: true, error: "UNKNOWN_TICKS (a KV binding) is not set." });
    const body = JSON.parse(event.body || "{}");
    if (isTrainingWrite(body) || body.readOnly || body.preview) return reply(200, { ok: true, training: isTrainingWrite(body) });
    const threadId = clean(body.threadId);
    const chatId = clean(body.chatId);
    const agent = clean(body.agentName).replace(/\s+/g, " ");
    if (!agent || agent.length > 120) return reply(400, { ok: false, error: "agentName is required." });
    if (!threadId && !chatId) return reply(400, { ok: false, error: "threadId or chatId is required." });
    if ((threadId && !ID.test(threadId)) || (chatId && !ID.test(chatId))) return reply(400, { ok: false, error: "Invalid chat id." });
    const recordId = clean(body.recordId);
    if (recordId && !RECORD_ID.test(recordId)) return reply(400, { ok: false, error: "Invalid record id." });
    const staleIds = (Array.isArray(body.staleRecordIds) ? body.staleRecordIds : []).map(clean).filter((id) => RECORD_ID.test(id) && id !== recordId).slice(0, MAX_STALE);
    const caseChatId = clean('caseChatId' in body ? body.caseChatId : body.chatId);
    const exclusionIds = { threadId, chatId: caseChatId || (threadId ? "" : chatId) };

    if (body.ticked === false) {
      const keys = [threadId && tickKey(threadId, "", agent), chatId && tickKey("", chatId, agent)].filter(Boolean);
      await Promise.all(keys.map((key) => kv.delete(key)));
      await clearExclusion(kv, { threadId, chatId }, { sweep: true });
      return reply(200, { ok: true, ticked: false });
    }

    const warnings = [];
    let record = null;
    let recordError = false;
    let recordGone = false;
    if (recordId) {
      try { record = await getRecord(TABLE_CUSTOMER_APPROACHING, recordId); }
      catch (error) { if (recordMissing(error)) recordGone = true; else recordError = true; }
      // A training row is never touched, and nothing is logged for it.
      if (record && isTrainingWrite({ recordId, username: toDisplay(record.fields?.[CA.username]) })) return reply(200, { ok: true, training: true });
    }

    const at = Date.now();
    const source = body.source === "auto" ? "auto" : "manual";
    // Kept for QA compatibility: the per-agent tick is still written.
    // These four do not depend on each other, so they run together (the row itself was read first, above).
    // The widget's own claim state counts too: never delete a row the agent claimed a bonus on.
    // The claim log and the saves that still wait: a row can look empty because its save failed.
    const [, , reason, chatClaim, logged, waiting] = await Promise.all([
      putRetained(kv, tickKey(threadId, chatId, agent), "1", { threadId, chatId, agent, source, at }),
      kv.get("meta:since").then((since) => (since ? null : kv.put("meta:since", String(at)))),
      tickReason(body, record, kv, exclusionIds),
      body.claimed === true ? true : chatHasClaim(kv, threadId, chatId),
      claimsOnCases(event.env, [recordId, ...staleIds]).catch(() => null),
      keptSaves(event.env, agent, staleIds),
    ]);
    const claimedRow = (id) => !!logged?.[id]?.open.length, claimed = chatClaim || claimedRow(recordId);
    if (!reason) { noteCounter("exclusionNoReason"); console.warn("Unknown tick without a usable reason"); }
    let row = {};
    if (recordId) {
      try {
        if (recordError) throw Error("unreadable");
        row = recordGone ? { deleted: recordId } : await removeCaseRow(record, recordId, agent, claimed, reason);
      } catch (_) { row = { kept: "error" }; warnings.push("The case row could not be removed; it was kept."); }
    }
    if (row.deleted) await dropSave(event.env, agent, row.deleted);
    const chat = { ...exclusionIds, account: clean(body.accountKey) };
    const caseRowsP = reason && !claimed && !row.kept ? readCaseRows(chat) : null;
    const staleDeleted = !reason || claimed || row.kept === "claimed" ? [] : await removeStaleRows(staleIds.filter((id) => !claimedRow(id) && !waiting.has(id)), agent, threadId, chatId);
    if (row.kept) {
      if (row.kept === "noReason") warnings.push(NO_REASON_WARNING);
      await clearExclusion(kv, { threadId, chatId });
      // Exception: a row with a claim (or another agent's row, one that could not be removed, or a tick without a known
      // reason) stays as before.
      // With a reason the row is marked as it was before exclusions existed, so it never reads as an unexplained blank case.
      if (row.kept !== "otherAgent") warnings.push(...await saveCaseContext(body, !reason ? {} : reason === "No ID" ? { customerGaveId: "No" } : { snapshot: { status: "Non-VVIP", tier: "" }, customerGaveId: "Yes" }));
      return reply(200, { ok: true, ticked: true, excluded: false, kept: row.kept, staleDeleted, ...(warnings.length ? { warnings } : {}) });
    }
    if (claimed) return reply(200, { ok: true, ticked: true, excluded: false, kept: "claimed", staleDeleted, ...(warnings.length ? { warnings } : {}) });
    if (caseRowsP && hasCaseRow(await caseRowsP, chat, [row.deleted, ...staleDeleted])) {
      await clearExclusion(kv, { threadId, chatId });
      return reply(200, { ok: true, ticked: true, excluded: false, caseExists: true, reason, ...(row.deleted ? { deleted: row.deleted } : {}), staleDeleted, ...(warnings.length ? { warnings } : {}) });
    }
    const written = await putExclusion(kv, { ...exclusionIds, account: body.accountKey, agent, brand: body.brand, reason });
    if (written.skipped) warnings.push(written.skipped);
    return reply(200, { ok: true, ticked: true, excluded: !!written.key, reason, ...(row.deleted ? { deleted: row.deleted } : {}), staleDeleted, ...(warnings.length ? { warnings } : {}) });
  } catch (err) {
    return reply(500, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
