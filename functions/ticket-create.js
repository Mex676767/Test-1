import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite, isTrainingRecord } from './_lib/training.js';
import { saveCaseContext, RETENTION_SECONDS } from './_lib/case-context.js';
import { actingAs, flag, isOnBehalfRefusal, needTicketEmail, refusalResponse } from "./_lib/ticket-actor.js";
import { rememberTicketEmail } from "./_lib/ticket-email.js";
import { deleteTicketImages, fileMatchesType, isStoredImage, storeTicketImages, useImageBucket } from "./_lib/ticket-images.js";
import { json, ticketError, ticketRequest, ticketSettings } from "./_lib/tickets.js";
import { beside, isMaintenance, queryLabel, trackTicket } from "./_lib/maintenance-tracking.js";

// Only a real LiveChat chat or archive link is written onto a ticket.
const CHAT_LINK = /^https:\/\/my\.livechatinc\.com\/(?:chats\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+|archives\/[A-Za-z0-9_-]+)\/?$/;
const ticketChatLink = (value) => { const link = String(value ?? '').trim(); return CHAT_LINK.test(link) ? link : ''; };

export async function handler(event) {
  if (event.httpMethod !== "POST") return json(405, { ok: false, error: "Method not allowed" });
  try {
    const settings = ticketSettings(event.env);
    if (!settings.configured) {
      return json(503, { ok: false, error: "Ticket integration is not configured" });
    }

    let body;
    const attachments = [];
    if (event.formData) {
      const ticketPart = event.formData.get("ticket");
      if (typeof ticketPart !== "string") {
        return json(400, { ok: false, error: "The multipart request needs a ticket JSON part" });
      }
      body = JSON.parse(ticketPart);
      for (const [field, value] of event.formData.entries()) {
        if (field === "ticket" || typeof value === "string") continue;
        attachments.push({ field, file: value });
      }
    } else {
      body = JSON.parse(event.body || "{}");
    }
    if (isTrainingWrite(body) || isTrainingWrite(body.caseContext) || isTrainingWrite(body.tracking) || isTrainingRecord(body.caseContext?.caRecordId)) return json(200, { ok: false, training: true, error: 'Training player: no ticket was created.' });
    if (!body.fields || typeof body.fields !== "object" || Array.isArray(body.fields)) {
      return json(400, { ok: false, error: "Ticket fields are required" });
    }
    if (!String(body.fields.toDepartment || body.fields.Department || body.fields["Send to"] || "").trim()) {
      return json(400, { ok: false, error: "Choose a destination department" });
    }

    const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);
    const counts = new Map();
    let totalSize = 0;
    for (const { field, file } of attachments) {
      counts.set(field, (counts.get(field) || 0) + 1);
      totalSize += Number(file.size) || 0;
      if (counts.get(field) > 6) return json(400, { ok: false, error: `${field} allows at most 6 files` });
      if (!file.size) return json(400, { ok: false, error: `${file.name || "Attachment"} is empty` });
      const limitMb = useImageBucket(event.env) && isStoredImage(file) ? 5 : 1;
      if (file.size >= limitMb * 1024 * 1024) return json(400, { ok: false, error: `${file.name || "Attachment"} must be under ${limitMb}MB` });
      if (!allowedTypes.has(file.type)) return json(400, { ok: false, error: `${file.name || "Attachment"} must be PNG, JPG, WEBP, or PDF` });
      if (!(await fileMatchesType(file))) return json(400, { ok: false, error: `${file.name || "Attachment"} is not really a ${file.type === "application/pdf" ? "PDF" : "PNG, JPG or WEBP image"}, so it was not sent` });
    }
    if (totalSize > 10 * 1024 * 1024) return json(413, { ok: false, error: "The complete ticket request must be under 10MB" });

    const fields = { ...body.fields };
    const context = body.caseContext;
    // Every ticket raised from a chat names that chat, so Follow up finds it; the CA record is added only when the chat has one.
    const caRecord = context?.caRecordId && !context.readOnly ? String(context.caRecordId) : '';
    const chatLink = ticketChatLink(context?.chatLink) || ticketChatLink(body.chatLink);
    if (chatLink) {
      const remarks = String(event.env?.TICKETS_IMAGE_LINKS_FIELD || 'remarks');
      fields[remarks] = [String(fields[remarks] || '').trim(), `Chat: ${chatLink}${caRecord ? `\nCA record: ${caRecord}` : ''}`].filter(Boolean).join('\n\n');
    }
    const authorIdField = String(event.env?.TICKETS_AUTHOR_ID_FIELD || "").trim();
    const authorEmailField = String(event.env?.TICKETS_AUTHOR_EMAIL_FIELD || "").trim();
    const onBehalf = flag(event.env?.TICKETS_ON_BEHALF_OF);
    let acting = null;
    if (authorIdField || authorEmailField || onBehalf) {
      acting = await actingAs(event.env, body.author, { resolveEmail: onBehalf });
      if (acting.response) return acting.response;
      if (authorEmailField && !acting.agentEmail) return json(502, { ok: false, error: "LiveChat did not return this agent's email, so the ticket was not created." });
      if (authorIdField) fields[authorIdField] = acting.who.login;
      if (authorEmailField) fields[authorEmailField] = acting.agentEmail;
    }
    const onBehalfEmail = onBehalf ? acting.email : "";
    if (onBehalf && !onBehalfEmail) return needTicketEmail("");

    let imageKeys = [];
    let sent = attachments;
    if (useImageBucket(event.env) && attachments.some(({ file }) => isStoredImage(file))) {
      const images = attachments.filter(({ file }) => isStoredImage(file));
      const host = String(event.headers?.host || "");
      const stored = await storeTicketImages(event.env, host, images.map(({ file }) => file));
      imageKeys = stored.keys;
      sent = attachments.filter(({ file }) => !isStoredImage(file));
      const linksField = String(event.env.TICKETS_IMAGE_LINKS_FIELD || "remarks").trim();
      const current = String(fields[linksField] ?? "").trim();
      fields[linksField] = `${current ? `${current}\n\n` : ""}Images:\n${stored.links.join("\n")}`;
    }

    const ticket = { fields, ...(onBehalfEmail ? { onBehalfOf: onBehalfEmail } : {}) };
    let requestBody;
    if (sent.length) {
      requestBody = new FormData();
      requestBody.append("ticket", JSON.stringify(ticket));
      for (const { field, file } of sent) requestBody.append(field, file, file.name);
    } else {
      requestBody = JSON.stringify(ticket);
    }

    try {
      const data = await ticketRequest(event.env, "/tickets", { method: "POST", body: requestBody });
      if (onBehalfEmail && acting.source === "entered") {
        const save = rememberTicketEmail(acting.agentLogin.accountKey, acting.agentLogin.login, onBehalfEmail, event.env);
        if (event.waitUntil) event.waitUntil(save); else await save;
      }
      // What the case says about this ticket, for the maintenance tracking table (see maintenance-tracking.js).
      const tracking = body.tracking && typeof body.tracking === 'object' ? body.tracking : {};
      const queryType = String(tracking.queryType || '').slice(0, 100) || queryLabel(body.fields.query_type);
      if (isMaintenance(tracking.inquiry)) {
        await beside(event, 'Maintenance tracking', () => trackTicket(event.env, {
          ref: data.ref, username: tracking.username || body.fields.member_id, brand: tracking.brand, tier: tracking.tier, agent: context?.agentName || tracking.agentName, queryType, chatLink,
        }));
      }
      let warning = '';
      if (context?.caRecordId && !context.readOnly) {
        const ticketLine = `${data.ref} | ${data.id}`;
        // The receipt and the case row are written at the same time.
        const receipt = (async () => {
            if (!event.env.UNKNOWN_TICKS) return false;
            const createdAt = Date.now();
            await event.env.UNKNOWN_TICKS.put(`qa-ticket-link:${context.accountKey}:${context.caRecordId}:${data.id}`, JSON.stringify({
              recordId: context.caRecordId, accountKey: context.accountKey, agentName: context.agentName,
              username: context.username, chatLink: context.chatLink, ticketLine, queryType, createdAt,
            }), { expirationTtl: RETENTION_SECONDS, metadata: { createdAt } });
            return true;
        })().catch(() => false);
        const [recoverySaved, warnings] = await Promise.all([receipt, saveCaseContext(context, { ticketLine })]);
        if (warnings.length) {
          warning = `Ticket ${data.ref} created but not linked to the case. Don't create it again.`;
          if (!recoverySaved) warning += ' Pending link could not be saved; manual reconciliation is required.';
        }
      }
      return json(201, { ok: true, id: data.id, ref: data.ref, ...(warning ? { warning } : {}), attachments: data.attachments || [], images: imageKeys.length, ...(onBehalfEmail ? { actedAs: onBehalfEmail } : {}) });
    } catch (err) {
      await deleteTicketImages(event.env, imageKeys);
      if (onBehalfEmail && isOnBehalfRefusal(err)) return refusalResponse(err, onBehalfEmail, acting.source);
      throw err;
    }
  } catch (err) {
    if (err instanceof SyntaxError) return json(400, { ok: false, error: "Malformed JSON" });
    return ticketError(err);
  }
}

export const onRequest = adapt(handler);
