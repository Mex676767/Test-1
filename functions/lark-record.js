import { normalizeInquiries } from "./_lib/inquiries.js";
import { saveCaseContext, contextFields, supportedFields } from "./_lib/case-context.js";
import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite } from "./_lib/training.js";
import { getRecord, updateRecord, TABLE_CUSTOMER_APPROACHING } from "./_lib/lark.js";
import { readOwnershipMerged, ownedBy, parseChatLink, summarizeRow } from "./_lib/ca-row.js";
import { chatExclusion, clearExclusion } from "./_lib/exclusions.js";
import { runWithRequestStart } from "./_lib/lark.js";
import { beside, isMaintenance, trackCaseTickets } from "./_lib/maintenance-tracking.js";
import { CLAIM_COLUMNS, claimWatch, profileServerOn } from "./_lib/profile-server.js";
import { claimsOnCases } from "./_lib/case-claims.js";
import { dropSave, keepSave } from "./_lib/unsaved-cases.js";

function extractAmount(str) {
  const s = String(str || "");
  const rmMatch = s.match(/RM\s*(-?\d+(?:\.\d+)?)/i);
  if (rmMatch) return Number(rmMatch[1]);
  const match = s.match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function toEpochMs(dateStr) {
  if (!dateStr) return null;
  const ms = Date.parse(dateStr + "T00:00:00Z");
  return Number.isNaN(ms) ? null : ms;
}

// The agent's answer when they give a second free bonus on the same day (widget popup).
const DOUBLE_BONUS_FIELD = "Agent Acknowledgment For Double Bonus";

// Optional player feedback, picked by the agent under Inquiry and Status. The player, VIP level, date and handler are
// the row's own Username, Player Tier at Lookup, created date and Agent Name, so only these two columns are new.
export const FEEDBACK_FIELD = "Feedback";
export const STILL_DEPOSITED_FIELD = "Still Deposited?";
// What the agent typed when the feedback is "Other". Kept only with "Other": another answer clears it.
export const FEEDBACK_NOTE_FIELD = "Feedback Note";
const FEEDBACK_NOTE_MAX = 500;
const FEEDBACK_OPTIONS = { bonus: "Bonus", turnover: "Turnover", other: "Other" };
const STILL_DEPOSITED_OPTIONS = { y: "Y", yes: "Y", n: "N", no: "N" };
const pick = (options, value) => options[String(value || "").trim().toLowerCase()] || "";
// A blank answer is written (clearing the cell) only when the agent changed it in this widget session: a case restored
// from Lark does not carry the saved answers, and must not wipe them.
export function feedbackFieldsFrom(body) {
  const feedback = pick(FEEDBACK_OPTIONS, body.caseFeedback);
  const deposited = pick(STILL_DEPOSITED_OPTIONS, body.stillDeposited);
  const fields = {};
  if (feedback || body.feedbackTouched === true) fields[FEEDBACK_FIELD] = feedback || null;
  if (deposited || body.feedbackTouched === true) fields[STILL_DEPOSITED_FIELD] = deposited || null;
  const note = feedback === "Other" ? String(body.feedbackNote ?? "").trim().slice(0, FEEDBACK_NOTE_MAX) : "";
  if (note || body.feedbackTouched === true) fields[FEEDBACK_NOTE_FIELD] = note || null;
  return fields;
}

// A chat with a case row is not an exclusion. The case is already saved, so a storage problem never fails it.
async function clearChatExclusion(env, body) {
  if (!env?.UNKNOWN_TICKS) return;
  const { "Chat ID": chatId, "Thread ID": threadId } = contextFields(body);
  try { await clearExclusion(env.UNKNOWN_TICKS, { chatId, threadId }); }
  catch (error) { console.warn("Exclusion record not cleared", String(error?.message || error).slice(0, 160)); }
}

const optionalFieldProblem = (error) => !error?.rateLimited && /Field|Option|Convert/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
// The chat's ids (Chat ID, Thread ID, LiveChat Account) travel in the same update as the save itself, instead of a read of
// the row and a second update afterwards. Only when this agent is known to own the row; anything else keeps the old path.
async function inlineContext(body, ownerKnown, warnings) {
  if (!ownerKnown || !body.agentName) return null;
  const wanted = contextFields(body);
  if (!Object.keys(wanted).length) return {};
  const found = [];
  const available = await supportedFields(TABLE_CUSTOMER_APPROACHING, wanted, found);
  // No field catalog: the old path reports that itself.
  if (!Object.keys(available).length && found.some((warning) => /catalog unavailable/i.test(warning))) return null;
  for (const warning of found) console.warn(warning);
  warnings.push(...found);
  return available;
}

export function handler(event) {
  const work = runWithRequestStart(() => recordHandler(event));
  // The browser can be closed before the answer is there: the save is still finished, or kept for later.
  event.waitUntil?.(work);
  return work;
}

// A save that is sent again later (body.retry) may only finish what it began. It is written when the row is still empty, says
// the same already, or is still what it was before the save (body.was). Anything else was saved after it and stays, except that
// a claim the claim log knows still goes in when the row says nothing of a claim.
const contentOf = (inquiry, status, amount, claimSecret) => JSON.stringify([[...new Set(normalizeInquiries([].concat(inquiry || [])))].sort(), String(status || "").trim(), Number(amount) || 0, !!claimSecret]);
async function overtaken(env, body, fields) {
  const row = summarizeRow({ fields }), now = contentOf(row.inquiry, row.status, row.amount, row.claimSecret);
  const said = (one) => contentOf(one.inquiry, one.status, extractAmount(one.releasedAmountRaw !== undefined ? one.releasedAmountRaw : one.releasedAmount), one.claimSecret);
  const other = now !== contentOf([], "", 0, false) && now !== said(body) && !(body.was && now === said(body.was));
  if (!body.claimSecret) return other;
  if (other && (row.claimSecret || Number(row.amount))) return true;
  const claims = await claimsOnCases(env, [body.recordId], { waiting: true });
  if (!claims) throw new Error("The claim log could not be checked.");
  const claim = claims[body.recordId];
  if (other) return !claim?.open.length;
  return !!claim && claim.undone && !claim.open.length; // undone meanwhile. A claim the log does not know yet is still on its way there
}

async function recordHandler(event) {
  try {
    var body = JSON.parse(event.body || "{}");
    if (body.readOnly || body.preview) return { statusCode: 200, body: JSON.stringify({ ok: true, skipped: true }) };
    if (isTrainingWrite(body)) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
    var recordId = body.recordId;
    var agentName = body.agentName || body.picName || "";
    var brand = body.brand || "";
    var inquiry = Array.isArray(body.inquiry) ? normalizeInquiries(body.inquiry) : body.inquiry;
    var status = body.status;
    var releasedAmount = body.releasedAmount;
    var releasedAmountRaw = body.releasedAmountRaw;
    var claimSecret = body.claimSecret;
    var chatLink = body.chatLink;
    var dob = body.dob;
    var telegram = body.telegram;
    var vs96FeedbackQuery1 = String(body.vs96FeedbackQuery1 || "").trim();
    var vs96FeedbackQuery2 = String(body.vs96FeedbackQuery2 || "").trim();
    var doubleBonusAck = String(body.doubleBonusAck || "").trim().slice(0, 100);

    if (!recordId) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "recordId is required" }) };
    }
    if (!String(agentName).trim()) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "agentName is required" }) };
    }
    const maintenance = !body.unclaim && !body.linkOnly && isMaintenance(inquiry);
    var ownership = await readOwnershipMerged(recordId, body.username, agentName, [
      ...(maintenance ? ["Ticket ID", "Player Tier at Lookup"] : []),
      ...((profileServerOn(event.env) && !body.linkOnly) || body.retry ? CLAIM_COLUMNS : []),
    ], profileServerOn(event.env) && !body.linkOnly);
    if (!ownedBy(ownership.owner, agentName)) {
      if (body.retry) await dropSave(event.env, agentName, recordId);
      return { statusCode: 409, body: JSON.stringify({ ok: false, notOwner: true, owner: ownership.owner,
        error: "This case is logged under " + ownership.owner + " — not changed. Press Look up to log your own record." }) };
    }

    if (body.retry && await overtaken(event.env, body, ownership.fields)) {
      await dropSave(event.env, agentName, recordId);
      return { statusCode: 200, body: JSON.stringify({ ok: true, overtaken: true }) };
    }
    // The Player Profile hears about every save of a claim, and about every undo. It never holds up or fails the save.
    const profile = claimWatch(event, recordId, body, ownership.fields, ownership.createdAt);

    if (body.unclaim) {
      if (!recordId) {
        return { statusCode: 400, body: JSON.stringify({ ok: false, error: "recordId is required" }) };
      }
      var clearFields = {
        "Inquiry": [],
        "Status": null,
        "Released amount": null,
        "Claim Secret": false
      };
      if (body.clearDoubleBonusAck) clearFields[DOUBLE_BONUS_FIELD] = null;
      await profile.before(clearFields);
      var cleared = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, clearFields);
      profile.after(clearFields);
      await dropSave(event.env, agentName, recordId);
      return { statusCode: 200, body: JSON.stringify({ ok: true, record: cleared }) };
    }

    if (body.linkOnly) {
      if (!recordId || !chatLink) {
        return { statusCode: 400, body: JSON.stringify({ ok: false, error: "recordId and chatLink are required" }) };
      }
      const linkFields = { "link": { link: chatLink, text: chatLink } };
      const linkWarnings = [];
      let linkContext = await inlineContext(body, !!ownership.owner && ownership.owner === String(body.agentName || "").trim(), linkWarnings);
      var linked;
      if (linkContext && Object.keys(linkContext).length) {
        try { linked = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, { ...linkFields, ...linkContext }); }
        catch (error) { if (!optionalFieldProblem(error)) throw error; linkContext = null; linkWarnings.length = 0; }
      }
      if (!linked) linked = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, linkFields);
      const [, laterWarnings] = await Promise.all([clearChatExclusion(event.env, body), linkContext ? [] : saveCaseContext(body)]);
      return { statusCode: 200, body: JSON.stringify({ ok: true, record: linked, warnings: [...linkWarnings, ...laterWarnings] }) };
    }

    if (!recordId || !inquiry || !inquiry.length || !status) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Missing required fields" }) };
    }
    if (inquiry.includes("VS96 Feedback bonus") && String(status).trim().toLowerCase() === "given"
      && (!vs96FeedbackQuery1 || !vs96FeedbackQuery2)) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Both VS96 feedback answers are required before claiming" }) };
    }

    var complete = true; // from here on it is a whole save: when it fails, it is kept and sent again
    var fields = {
      "Agent Name": agentName,
      "Brand": brand,
      "Inquiry": inquiry,
      "Status": status,
      "Released amount": extractAmount(releasedAmountRaw !== undefined ? releasedAmountRaw : releasedAmount),
      "Claim Secret": !!claimSecret,
      "link": chatLink ? { link: chatLink, text: chatLink } : null,
      "Player D.O.B": toEpochMs(dob),
      "Telegram": !!telegram,
      "Query 1 Feedback (VS96 Feedback)": vs96FeedbackQuery1 || null,
      "Query 2 Feedback (VS96 Feedback)": vs96FeedbackQuery2 || null
    };

    if (doubleBonusAck) fields[DOUBLE_BONUS_FIELD] = doubleBonusAck;
    // Tickets raised before the inquiry said maintenance get their row in the tracking table now, beside this save.
    if (maintenance) await beside(event, "Maintenance tracking", () => trackCaseTickets(event.env, { recordId, accountKey: body.accountKey, row: ownership.fields, username: body.username, brand, agent: agentName, chatLink }));
    // Feedback is optional extra data: a missing or mistyped Lark column must never stop the case from being recorded.
    const feedbackWarnings = [];
    const wantedFeedback = feedbackFieldsFrom(body);
    const feedbackFields = Object.keys(wantedFeedback).length
      ? await supportedFields(TABLE_CUSTOMER_APPROACHING, wantedFeedback, feedbackWarnings)
      : {};
    // This save writes Agent Name itself, so the row is this agent's once it lands.
    const contextWarnings = [];
    let context = await inlineContext(body, true, contextWarnings);
    const hasFeedback = Object.keys(feedbackFields).length > 0;
    await profile.before(fields);
    var record;
    if (hasFeedback || (context && Object.keys(context).length)) {
      try {
        record = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, { ...fields, ...feedbackFields, ...(context || {}) });
      } catch (error) {
        if (!optionalFieldProblem(error)) throw error;
        // One of the optional columns was refused: the case itself is saved without them, and the chat ids go the old way.
        if (hasFeedback) feedbackWarnings.push("Feedback not saved: check the Feedback, Still Deposited? and Feedback Note columns in Lark.");
        context = null;
        contextWarnings.length = 0;
      }
    }
    if (!record) record = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, fields);
    profile.after(fields);
    for (const warning of feedbackWarnings) console.warn(warning);
    const [, laterWarnings] = await Promise.all([clearChatExclusion(event.env, body), context ? [] : saveCaseContext(body), dropSave(event.env, agentName, recordId)]);
    const warnings = [...feedbackWarnings, ...contextWarnings, ...laterWarnings];
    return { statusCode: 200, body: JSON.stringify({ ok: true, record: record, warnings }) };
  } catch (err) {
    // The row of a confirmed Non-VVIP / no-ID chat was removed on purpose (kept only as a KV exclusion): a widget that
    // still writes to it gets a quiet "not logged" instead of an error.
    if (recordMissing(err) && event.env?.UNKNOWN_TICKS) {
      try {
        const excluded = await chatExclusion(event.env.UNKNOWN_TICKS, parseChatLink(String(body?.chatLink || "")));
        if (excluded) await dropSave(event.env, agentName, recordId);
        if (excluded) return { statusCode: 200, body: JSON.stringify({ ok: true, skipped: true, excluded: true }) };
      } catch (_) { }
    }
    // Is it really gone? A row that was made a moment ago could be "not found" once, and then the agent would make a second one.
    const gone = recordMissing(err) && recordId && !body.linkOnly && await stillMissing(recordId);
    // The row was deleted in Lark: there is nothing to clear any more, but the claim is still undone in the Player Profile. The
    // widget then writes the undo into the claim log, as always.
    if (body?.unclaim && gone) {
      const profile = claimWatch(event, recordId, body, null);
      const none = { "Inquiry": [], "Claim Secret": false };
      await profile.before(none);
      profile.after(none);
      await dropSave(event.env, agentName, recordId);
      return { statusCode: 200, body: JSON.stringify({ ok: true, gone: true }) };
    }
    // Also for a first save: sending it again cannot bring the row back.
    if (gone) {
      await dropSave(event.env, agentName, recordId);
      return { statusCode: 410, body: JSON.stringify({ ok: false, gone: true, error: "The row in Customer Approaching was deleted." }) };
    }
    const wholeSave = complete || (body && recordId && String(agentName).trim() && !body.unclaim && !body.linkOnly && inquiry?.length && status);
    const kept = wholeSave && await keepSave(event.env, body);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: err.message, ...(kept ? { kept: true } : {}) }) };
  }
}
const LOOK_AGAIN_MS = 1_000;
// Looked at once more after a second. Only a second "not found" counts; no answer is no proof, and the save is then sent again.
async function stillMissing(recordId) {
  await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  try { await getRecord(TABLE_CUSTOMER_APPROACHING, recordId); return false; } catch (error) { return recordMissing(error); }
}
const recordMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);

export const onRequest = adapt(handler);
