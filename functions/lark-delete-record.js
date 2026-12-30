import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite } from "./_lib/training.js";
import { deleteRecord, getRecord, toDisplay, TABLE_CUSTOMER_APPROACHING } from "./_lib/lark.js";
import { RETENTION_MS } from './_lib/case-context.js';
import { ownedBy } from "./_lib/ca-row.js";
import { claimsOnCases, claimsText, CLAIM_CHECK_FAILED } from "./_lib/case-claims.js";

export async function handler(event) {
  try {
    const { recordId, agentName } = JSON.parse(event.body || "{}");
    if (isTrainingWrite({ recordId })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
    if (!recordId || !String(agentName || "").trim()) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "recordId and agentName are required" }) };
    }
    const record = await getRecord(TABLE_CUSTOMER_APPROACHING, recordId, { automaticFields: true });
    if (isTrainingWrite({ recordId, username: toDisplay(record.fields?.Username) })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
    if (!Number(record.created_time) || Date.now() - Number(record.created_time) < RETENTION_MS) return { statusCode: 409, body: JSON.stringify({ ok: false, error: 'Cases are retained for 90 days, including incomplete records.' }) };
    const owner = toDisplay(record.fields?.['Agent Name']).trim();
    if (!ownedBy(owner, agentName)) {
      return { statusCode: 409, body: JSON.stringify({ ok: false, error: `This record belongs to ${owner} — not removed.` }) };
    }
    const claims = await claimsOnCases(event.env, [recordId], { waiting: true });
    if (!claims) return { statusCode: 409, body: JSON.stringify({ ok: false, error: CLAIM_CHECK_FAILED }) };
    const open = claims[recordId]?.open || [];
    if (open.length) return { statusCode: 409, body: JSON.stringify({ ok: false, error: `A bonus was claimed on this record (${claimsText(open)}), so it cannot be removed.` }) };
    await deleteRecord(TABLE_CUSTOMER_APPROACHING, recordId);
    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: err.message }) };
  }
}

export const onRequest = adapt(handler);
