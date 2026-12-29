import { toDisplay, getRecord, searchRecords, larkClientStats, noteCounter, TABLE_CUSTOMER_APPROACHING } from "./lark.js";

export const CA = {
  username: "Username", brand: "Brand", agentName: "Agent Name", inquiry: "Inquiry", status: "Status",
  link: "link", amount: "Released amount", claimSecret: "Claim Secret", dob: "Player D.O.B", telegram: "Telegram",
  vs96FeedbackQuery1: "Query 1 Feedback (VS96 Feedback)",
  vs96FeedbackQuery2: "Query 2 Feedback (VS96 Feedback)",
};

export const CA_SUMMARY_FIELDS = [
  CA.username, CA.brand, CA.agentName, CA.inquiry, CA.status, CA.link, CA.amount, CA.claimSecret,
  CA.dob, CA.telegram, CA.vs96FeedbackQuery1, CA.vs96FeedbackQuery2, 'Customer Gave ID', 'VIP Status',
];

export function linkUrl(v) {
  if (!v) return "";
  if (Array.isArray(v)) return linkUrl(v[0]);
  if (typeof v === "object") return String(v.link || v.text || "");
  return String(v);
}

export function parseChatLink(url) {
  const s = String(url || "");
  const live = s.match(/\/chats\/([^/?#]+)\/([^/?#]+)/);
  if (live) return { chatId: live[1], threadId: live[2] };
  const archived = s.match(/\/archives\/([^/?#]+)/);
  if (archived) return { chatId: "", threadId: archived[1] };
  return { chatId: "", threadId: "" };
}

export function archiveUrl(threadId) {
  return threadId ? `https://my.livechatinc.com/archives/${threadId}` : "";
}

export function isBlank(v) {
  return toDisplay(v).trim() === "";
}

function toList(v) {
  if (v === null || v === undefined || v === "") return [];
  if (Array.isArray(v)) return v.map((x) => toDisplay(x).trim()).filter(Boolean);
  return toDisplay(v).split(",").map((x) => x.trim()).filter(Boolean);
}

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(typeof v === "object" ? toDisplay(v) : v);
  return Number.isFinite(n) ? n : null;
}

export function summarizeRow(r) {
  const f = r.fields || {};
  const link = linkUrl(f[CA.link]).trim();
  return {
    recordId: r.record_id,
    username: toDisplay(f[CA.username]).trim(),
    brand: toDisplay(f[CA.brand]).trim(),
    agent: toDisplay(f[CA.agentName]).trim(),
    inquiry: toList(f[CA.inquiry]),
    status: toDisplay(f[CA.status]).trim(),
    amount: toNumberOrNull(f[CA.amount]),
    claimSecret: f[CA.claimSecret] === true,
    telegram: f[CA.telegram] === true,
    dob: typeof f[CA.dob] === "number" ? f[CA.dob] : null,
    vs96FeedbackQuery1: toDisplay(f[CA.vs96FeedbackQuery1]).trim(),
    vs96FeedbackQuery2: toDisplay(f[CA.vs96FeedbackQuery2]).trim(),
    link,
    threadId: parseChatLink(link).threadId,
    createdAt: Number(r.created_time) || 0,
    ...(f['VIP Status'] !== undefined ? { vipStatus: toDisplay(f['VIP Status']).trim() } : {}),
    ...(f['Customer Gave ID'] !== undefined ? { customerGaveId: toDisplay(f['Customer Gave ID']).trim() } : {}),
  };
}

export async function readOwnership(recordId, withFields = false, withTime = false) {
  const rec = await getRecord(TABLE_CUSTOMER_APPROACHING, recordId, withTime ? { automaticFields: true } : undefined);
  const f = (rec && rec.fields) || {};
  return {
    owner: toDisplay(f[CA.agentName]).trim(),
    blank: isBlank(f[CA.inquiry]) && isBlank(f[CA.status]),
    ...(withFields ? { fields: f } : {}),
    ...(withTime ? { createdAt: Number(rec?.created_time) || 0 } : {}),
  };
}

// `extra`: more columns to read along, answered as `fields`, so a caller that needs them makes no read of its own.
// `withTime`: also when the row was made (createdAt).
export async function readOwnershipMerged(recordId, username, agentName, extra = [], withTime = false) {
  const name = String(username || "").trim().toLowerCase();
  const me = String(agentName || "").trim();
  let reason = !name ? "noUsername" : !me ? "noAgent" : "";
  if (!reason) {
    try {
      const rows = await searchRecords(TABLE_CUSTOMER_APPROACHING, [{ field_name: CA.username, operator: "is", value: [name] }], undefined,
        { fieldNames: [CA.agentName, CA.inquiry, CA.status, ...extra], pageSize: 500, timeoutMs: 15_000, ...(withTime ? { automaticFields: true } : {}) });
      const row = rows.find((r) => r.record_id === recordId);
      if (!row) reason = "missing";
      else {
        const f = row.fields || {};
        const owner = toDisplay(f[CA.agentName]).trim();
        if (owner && owner === me) return { owner, blank: isBlank(f[CA.inquiry]) && isBlank(f[CA.status]), ...(extra.length ? { fields: f } : {}), ...(withTime ? { createdAt: Number(row.created_time) || 0 } : {}), via: "search" };
        reason = owner ? "otherOwner" : "blankOwner";
      }
    } catch (_) { reason = "searchError"; }
  }
  larkClientStats.ownershipFallbacks++;
  larkClientStats.ownershipFallbackReasons[reason] = (larkClientStats.ownershipFallbackReasons[reason] || 0) + 1;
  noteCounter(`ownershipFallback:${reason}`);
  return { ...(await readOwnership(recordId, extra.length > 0, withTime)), via: "get" };
}

export function ownedBy(owner, agent) {
  return !owner || owner === String(agent || "").trim();
}
