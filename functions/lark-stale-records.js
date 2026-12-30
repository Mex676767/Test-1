import { adapt } from "./_lib/adapt.js";
import { chatExclusion } from "./_lib/exclusions.js";
import { isTrainingWrite } from './_lib/training.js';
import { searchRecords, getRecord, deleteRecord, toDisplay, TABLE_CUSTOMER_APPROACHING, TABLE_PNL } from "./_lib/lark.js";
import { tickKey } from "./unknown-tick.js";
import { LIVECHAT_PATS, accountKeyForPat } from "./_lib/livechat.js";
import { claimsOnCases, claimsText, CLAIM_CHECK_FAILED } from "./_lib/case-claims.js";
import { dropSave, resendSaves } from "./_lib/unsaved-cases.js";
import { handler as saveCase } from "./lark-record.js";
import { CA, CA_SUMMARY_FIELDS, summarizeRow, parseChatLink, archiveUrl, isBlank } from "./_lib/ca-row.js";

const MIN_AGE_NO_LINK_MS = 30 * 60 * 1000;
const MIN_AGE_ENDED_MS = 3 * 60 * 1000;
const PNL_CHECK_TTL_MS = 10 * 60 * 1000;
const PNL_CHECKS_MAX = 20;
const pnlChecks = new Map();
const recordMissing = (error) => Number(error?.code) === 1254043 || /RecordIdNotFound/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);

// True only when the P&L table was read and does not list this player. A failed read never hides a chat.
async function notOnVipList(username, brand) {
  if (!TABLE_PNL) return false;
  const key = `${username.toLowerCase()}|${brand.toUpperCase()}`;
  const known = pnlChecks.get(key);
  if (known && Date.now() - known.at < PNL_CHECK_TTL_MS) return known.missing;
  try {
    const found = await searchRecords(TABLE_PNL, [
      { field_name: CA.username, operator: "is", value: [username] },
      { field_name: CA.brand, operator: "is", value: [brand] },
    ], undefined, { timeoutMs: 15_000 });
    if (pnlChecks.size > 500) pnlChecks.clear();
    pnlChecks.set(key, { missing: !found.length, at: Date.now() });
    return !found.length;
  } catch (_) { return false; }
}

// Non-VVIP players and chats ticked Unknown are not logged, so they need no attention. Their Lark rows are kept.
async function withoutUnloggedPlayers(rows, agent, env) {
  const kv = env?.UNKNOWN_TICKS;
  const tickAgent = agent.replace(/\s+/g, " ");
  // Rows saved before VIP Status existed, or whose status was not saved: ask the P&L table, a few players at a time.
  const unknownStatus = [...new Set(rows.filter((r) => !r.vipStatus).map((r) => `${r.username}|${r.brand}`))].slice(0, PNL_CHECKS_MAX);
  const missing = new Set();
  await Promise.all(unknownStatus.map(async (key) => {
    const at = key.lastIndexOf("|");
    if (await notOnVipList(key.slice(0, at), key.slice(at + 1))) missing.add(key);
  }));
  const keep = await Promise.all(rows.map(async (r) => {
    if (/^non[-\s]?vvip$/i.test(r.vipStatus || "")) return false;
    if (!r.vipStatus && missing.has(`${r.username}|${r.brand}`)) return false;
    const { threadId } = parseChatLink(r.link);
    if (kv && threadId) {
      try { if (await kv.get(tickKey(threadId, "", tickAgent))) return false; } catch (_) { }
    }
    return true;
  }));
  return rows.filter((_, index) => keep[index]);
}

async function inspectThread(chatId, threadId, preferredAccountKey) {
  const orderedPats = [...LIVECHAT_PATS].sort((a, b) =>
    Number(accountKeyForPat(b) === preferredAccountKey) - Number(accountKeyForPat(a) === preferredAccountKey)
  );
  for (const pat of orderedPats) {
    try {
      if (chatId) {
        const res = await fetch("https://api.livechatinc.com/v3.6/agent/action/get_chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
          body: JSON.stringify({ chat_id: chatId, thread_id: threadId }),
        });
        const data = await res.json();
        if (!data || data.error || !data.thread) continue;
        return {
          active: typeof data.thread.active === "boolean" ? data.thread.active : null,
          accountKey: accountKeyForPat(pat),
        };
      }

      const res = await fetch("https://api.livechatinc.com/v3.6/agent/action/list_chats", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
        body: JSON.stringify({ limit: 100, sort_order: "desc" }),
      });
      const data = await res.json();
      const match = (data?.chats_summary || []).find(
        (chat) => chat.last_thread_summary && String(chat.last_thread_summary.id) === String(threadId)
      );
      if (match) {
        return {
          active: typeof match.last_thread_summary.active === "boolean" ? match.last_thread_summary.active : null,
          accountKey: accountKeyForPat(pat),
        };
      }
    } catch (_) { }
  }
  return { active: null, accountKey: "" };
}

export async function handler(event) {
  let unsaved = [];
  try {
    const { agentName, accountKey, deleteRecordId, localRecordIds, paused } = JSON.parse(event.body || "{}");
    const agent = String(agentName || "").trim();
    if (!agent) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "agentName is required" }) };
    }

    // Remove in the widget: the agent says it is not a case. Only an empty row of their own is deleted, whatever its age;
    // the 90 days are for the daily cleanup.
    if (deleteRecordId) {
      if (isTrainingWrite({ deleteRecordId })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
      let rec;
      try { rec = await getRecord(TABLE_CUSTOMER_APPROACHING, deleteRecordId); }
      catch (error) {
        if (recordMissing(error)) return { statusCode: 200, body: JSON.stringify({ ok: true, alreadyGone: true }) };
        throw error;
      }
      const f = rec.fields || {};
      if (isTrainingWrite({ username: toDisplay(f[CA.username]) })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
      if (toDisplay(f[CA.agentName]).trim() !== agent) {
        return { statusCode: 403, body: JSON.stringify({ ok: false, error: "This record belongs to a different agent." }) };
      }
      if (!isBlank(f[CA.inquiry]) || !isBlank(f[CA.status])) {
        return { statusCode: 409, body: JSON.stringify({ ok: false, error: "This record has already been filled in — not removed." }) };
      }
      if (Number(toDisplay(f[CA.amount])) || f[CA.claimSecret] === true) {
        return { statusCode: 409, body: JSON.stringify({ ok: false, error: "A bonus was given on this record — fill it in instead." }) };
      }
      // The row can be empty because the save of the claim failed: the claim log knows.
      const claims = await claimsOnCases(event.env, [deleteRecordId], { waiting: true });
      if (!claims) return { statusCode: 409, body: JSON.stringify({ ok: false, error: CLAIM_CHECK_FAILED }) };
      const open = claims[deleteRecordId]?.open || [];
      if (open.length) return { statusCode: 409, body: JSON.stringify({ ok: false, claimed: claimsText(open), error: `A bonus was claimed on this record (${claimsText(open)}), so it cannot be removed. Record the case, or tell your admin.` }) };
      await deleteRecord(TABLE_CUSTOMER_APPROACHING, deleteRecordId);
      await dropSave(event.env, agent, deleteRecordId);
      return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    // Saves Lark did not take, also those of a browser that was closed: sent again now, before the empty rows are read.
    unsaved = await resendSaves(event, agent, saveCase, { paused: paused === true });
    const waiting = new Set(unsaved.map((one) => one.recordId));
    const items = await searchRecords(TABLE_CUSTOMER_APPROACHING, [
      { field_name: CA.agentName, operator: "is", value: [agent] },
      { field_name: CA.inquiry, operator: "isEmpty", value: [] },
      { field_name: CA.status, operator: "isEmpty", value: [] },
    ], undefined, { pageSize: 500, automaticFields: true, fieldNames: CA_SUMMARY_FIELDS });

    const blank = items
      .map(summarizeRow)
      .filter((r) => r.agent === agent && !r.inquiry.length && !r.status && r.customerGaveId !== 'No');
    const blankIds = new Set(blank.map((r) => r.recordId));

    const now = Date.now();
    const candidates = await withoutUnloggedPlayers(blank.filter((r) => !waiting.has(r.recordId) && r.username && r.brand && r.createdAt
      && now - r.createdAt >= MIN_AGE_ENDED_MS), agent, event.env);

    const kv = event.env?.UNKNOWN_TICKS;
    const checked = await Promise.all(candidates.map(async (r) => {
      const { chatId, threadId } = parseChatLink(r.link);
      // An excluded (Non-VVIP / No ID) chat is not stored in CA on purpose: never "Needs attention". Another agent's bare
      // Unknown tick does not hide this agent's own row; this agent's tick was checked above.
      try { if (threadId && (await chatExclusion(kv, { threadId, chatId }))?.source === "exclusion") return null; } catch (_) { }
      const inspected = threadId && LIVECHAT_PATS.length
        ? await inspectThread(chatId, threadId, accountKey)
        : { active: null, accountKey: "" };
      const { active } = inspected;
      if (accountKey && inspected.accountKey && inspected.accountKey !== accountKey) return null;
      if (active === true) return null;
      if (active === null && now - r.createdAt < MIN_AGE_NO_LINK_MS) return null;
      return {
        recordId: r.recordId,
        username: r.username,
        brand: r.brand,
        createdAt: r.createdAt,
        threadId,
        chatEnded: active === false,
        accountKey: inspected.accountKey,
        openUrl: active === false ? archiveUrl(threadId) : (r.link || archiveUrl(threadId)),
      };
    }));

    const records = checked.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
    // Said on the list itself, so the agent does not have to press Remove to find out. Remove asks once more.
    const claims = (await claimsOnCases(event.env, records.map((r) => r.recordId))) || {};
    for (const record of records) { const open = claims[record.recordId]?.open || []; if (open.length) record.claimed = claimsText(open); }
    const resolvedIds = (Array.isArray(localRecordIds) ? localRecordIds : [])
      .filter((id) => typeof id === "string" && id && !blankIds.has(id));

    return { statusCode: 200, body: JSON.stringify({ ok: true, records, resolvedIds, unsaved }) };
  } catch (err) {
    return { statusCode: 200, body: JSON.stringify({ ok: false, records: [], resolvedIds: [], unsaved, error: err.message }) };
  }
}

export const onRequest = adapt(handler);
