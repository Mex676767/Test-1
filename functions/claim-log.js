import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite, isTrainingRecord } from './_lib/training.js';
import { persistClaimHistory, ATL_NOT_SAVED } from './_lib/claim-history.js';
import { claimServerOn } from './_lib/claim-server.js';
import { claimDate } from './_lib/profile-server.js';
import { RETENTION_SECONDS } from './_lib/case-context.js';
import { putRetained } from './_lib/retained-kv.js';

export const CLAIM_TTL_SECONDS = RETENTION_SECONDS;
const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });
const clean = (value) => String(value ?? "").trim();
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const PROGRAM = /^[A-Za-z0-9_-]{1,40}$/;

export const claimPrefix = (threadId, chatId, agent) => `claim:${threadId || `c-${chatId}`}:${agent.toLowerCase()}:`;

export async function handler(event) {
  try {
    const body = JSON.parse(event.body || "{}");
    if (body.readOnly || body.preview || isTrainingWrite(body) || isTrainingRecord(body.caRecordId)) return reply(200, { ok: true, training: isTrainingWrite(body) || isTrainingRecord(body.caRecordId) });
    const kv = event.env?.UNKNOWN_TICKS;
    if (!kv) return reply(200, { ok: false, notConfigured: true, error: "UNKNOWN_TICKS (a KV binding) is not set." });
    const threadId = clean(body.threadId);
    const chatId = clean(body.chatId);
    const agent = clean(body.agentName).replace(/\s+/g, " ");
    if (!agent || agent.length > 120) return reply(400, { ok: false, error: "agentName is required." });
    if (!threadId && !chatId) return reply(400, { ok: false, error: "threadId or chatId is required." });
    if ((threadId && !ID.test(threadId)) || (chatId && !ID.test(chatId))) return reply(400, { ok: false, error: "Invalid chat id." });

    // Grace Period activated: no claim, so no line in the claim log. Only its date goes to the Player Profile.
    if (body.activated === true) {
      claimDate(event, body, "activate");
      return reply(200, { ok: true, activated: true });
    }
    if (body.remove === true) {
      const warnings = await persistClaimHistory(event.env, body);
      claimDate(event, body, body.activation === true ? "deactivate" : "undo");
      const prefixes = [threadId && claimPrefix(threadId, "", agent), chatId && claimPrefix("", chatId, agent)].filter(Boolean);
      for (const prefix of prefixes) {
        const listed = await kv.list({ prefix, limit: 100 });
        await Promise.all(listed.keys.map((key) => kv.delete(key.name)));
      }
      return reply(200, { ok: true, removed: true, warnings });
    }

    const claim = body.claim || {};
    const program = clean(claim.program);
    if (!PROGRAM.test(program)) return reply(400, { ok: false, error: "claim.program is required." });
    const at = Date.now();
    const metadata = {
      threadId, chatId, agent, program, at,
      label: clean(claim.label).slice(0, 80),
      source: clean(claim.source).slice(0, 160),
      inquiry: clean(claim.inquiry).slice(0, 80),
      amount: clean(claim.amount).slice(0, 60),
    };
    // With the claim database, the line first: when the note below cannot be written, the widget sends this again, and the line
    // stays one line. A site without the settings keeps its own order.
    const saved = claimServerOn(event.env) ? await persistClaimHistory(event.env, body) : null;
    await putRetained(kv, `${claimPrefix(threadId, chatId, agent)}${program}`, "1", metadata);
    if (!(await kv.get("meta:claims-since"))) await kv.put("meta:claims-since", String(at));
    const warnings = saved || await persistClaimHistory(event.env, body);
    claimDate(event, body, "claim");
    return reply(200, { ok: true, warnings, ...(warnings.includes(ATL_NOT_SAVED) ? { atlNotSaved: true } : {}) });
  } catch (err) {
    return reply(500, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
