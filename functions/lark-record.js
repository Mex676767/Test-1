import { normalizeInquiries } from "./_lib/inquiries.js";
import { saveCaseContext, contextFields, supportedFields } from "./_lib/case-context.js";
import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite } from "./_lib/training.js";
import { updateRecord, TABLE_CUSTOMER_APPROACHING } from "./_lib/lark.js";
import { readOwnershipMerged, ownedBy, parseChatLink } from "./_lib/ca-row.js";
import { chatExclusion, clearExclusion } from "./_lib/exclusions.js";
import { runWithRequestStart } from "./_lib/lark.js";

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

export function handler(event) { return runWithRequestStart(() => recordHandler(event)); }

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
    var ownership = await readOwnershipMerged(recordId, body.username, agentName);
    if (!ownedBy(ownership.owner, agentName)) {
      return { statusCode: 409, body: JSON.stringify({ ok: false, notOwner: true, owner: ownership.owner,
        error: "This case is logged under " + ownership.owner + " — not changed. Press Look up to log your own record." }) };
    }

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
      var cleared = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, clearFields);
      return { statusCode: 200, body: JSON.stringify({ ok: true, record: cleared }) };
    }

    if (body.linkOnly) {
      if (!recordId || !chatLink) {
        return { statusCode: 400, body: JSON.stringify({ ok: false, error: "recordId and chatLink are required" }) };
      }
      var linked = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, {
        "link": { link: chatLink, text: chatLink }
      });
      await clearChatExclusion(event.env, body);
      const warnings = await saveCaseContext(body);
      return { statusCode: 200, body: JSON.stringify({ ok: true, record: linked, warnings }) };
    }

    if (!recordId || !inquiry || !inquiry.length || !status) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Missing required fields" }) };
    }
    if (inquiry.includes("VS96 Feedback bonus") && String(status).trim().toLowerCase() === "given"
      && (!vs96FeedbackQuery1 || !vs96FeedbackQuery2)) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Both VS96 feedback answers are required before claiming" }) };
    }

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
    // Feedback is optional extra data: a missing or mistyped Lark column must never stop the case from being recorded.
    const feedbackWarnings = [];
    const wantedFeedback = feedbackFieldsFrom(body);
    const feedbackFields = Object.keys(wantedFeedback).length
      ? await supportedFields(TABLE_CUSTOMER_APPROACHING, wantedFeedback, feedbackWarnings)
      : {};
    var record;
    if (Object.keys(feedbackFields).length) {
      try {
        record = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, { ...fields, ...feedbackFields });
      } catch (error) {
        if (error?.rateLimited || !/Field|Option|Convert/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`)) throw error;
        feedbackWarnings.push("Feedback not saved: check the Feedback, Still Deposited? and Feedback Note columns in Lark.");
      }
    }
    if (!record) record = await updateRecord(TABLE_CUSTOMER_APPROACHING, recordId, fields);
    for (const warning of feedbackWarnings) console.warn(warning);
    await clearChatExclusion(event.env, body);
    const warnings = [...feedbackWarnings, ...(await saveCaseContext(body))];
    return { statusCode: 200, body: JSON.stringify({ ok: true, record: record, warnings }) };
  } catch (err) {
    // The row of a confirmed Non-VVIP / no-ID chat was removed on purpose (kept only as a KV exclusion): a widget that
    // still writes to it gets a quiet "not logged" instead of an error.
    if (recordMissing(err) && event.env?.UNKNOWN_TICKS) {
      try {
        const excluded = await chatExclusion(event.env.UNKNOWN_TICKS, parseChatLink(String(body?.chatLink || "")));
        if (excluded) return { statusCode: 200, body: JSON.stringify({ ok: true, skipped: true, excluded: true }) };
      } catch (_) { }
    }
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: err.message }) };
  }
}
const recordMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);

export const onRequest = adapt(handler);
