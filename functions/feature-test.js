import { adapt } from "./_lib/adapt.js";
import { signedInAdmin } from "./_lib/admin-login.js";
import { TICKET_CATALOG } from "./_lib/ticket-catalog.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

// The admin page's "Test new features" area. Nothing here can save or send: after the login check, answer() gets only
// the request, not the environment, so it has no storage, no key and no address to write to.
export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (_) { return reply(400, { ok: false, error: "The request could not be read." }); }
  const admin = await signedInAdmin(event.env, body);
  if (!admin.ok) return reply(admin.status, { ok: false, loginRequired: admin.status === 401, error: admin.error });
  return answer(body);
}

export function answer(body) {
  if (body.action === "options") {
    const field = (key, label, type, extra = {}) => ({ key, label, type, isActive: true, ...(TICKET_CATALOG[key] ? { options: TICKET_CATALOG[key].map((option) => ({ ...option, isActive: true })) } : {}), ...extra });
    return reply(200, {
      ok: true, testMode: true,
      fields: [
        field("member_id", "Member / User ID", "TEXT"), field("member_platform", "Brand", "SELECT", { options: [{ value: "TEST96", label: "TEST96", isActive: true }, { value: "DEMO88", label: "DEMO88", isActive: true }] }),
        field("query_type", "Query type", "SELECT"), field("status", "Status", "SELECT", { defaultValue: "Open" }), field("transaction_id", "Transaction ID", "TEXT"),
        field("payment_gateway", "Payment Gateway", "SELECT"), field("amount", "Amount", "NUMBER"), field("remarks", "Remarks", "LONGTEXT"), field("member_level", "Level", "SELECT"),
        field("attachment", "Attachment", "ATTACHMENT"),
      ],
      departments: TICKET_CATALOG.toDepartment.map(({ value, label }) => ({ id: value, code: value, name: label })),
      markets: TICKET_CATALOG.market.map(({ value, label }) => ({ id: value, code: value, label })),
    });
  }
  if (body.action === "create") {
    const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? body.fields : null;
    if (!fields) return reply(400, { ok: false, error: "Ticket fields are required" });
    if (!/^TESTPLAYER\d+$/.test(String(fields.member_id || ""))) return reply(400, { ok: false, error: "Test mode only takes the fake TESTPLAYER players." });
    const number = Math.min(9999, Math.max(1, Math.floor(Number(body.number)) || 1));
    return reply(200, { ok: true, testMode: true, ref: `TEST-${String(number).padStart(4, "0")}`, wouldSend: fields });
  }
  return reply(400, { ok: false, error: "Unknown test action." });
}

export const onRequest = adapt(handler, { testMode: true });
