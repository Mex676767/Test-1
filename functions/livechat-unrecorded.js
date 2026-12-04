import { adapt } from "./_lib/adapt.js";
import { chatExclusion } from "./_lib/exclusions.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { identifyAgent } from "./_lib/livechat-identity.js";
import { searchRecords, updateRecord, toDisplay, TABLE_UNRECORDED } from "./_lib/lark.js";
import { UNREC } from "./_lib/unrecorded.js";

const THREAD_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const RESOLVE_ALL_CHUNK = 50;
const EXCLUSION_CHECK_MAX = 100;

// Chats kept out of the CA table on purpose (KV exclusion record, or an Unknown tick by any agent) are not
// "Needs attention". The check is bounded; chats past the first 100 are listed unchecked.
export async function filterExcludedChats(kv, chats) {
  if (!kv) return chats;
  const checked = chats.slice(0, EXCLUSION_CHECK_MAX);
  const excluded = new Set();
  for (let i = 0; i < checked.length; i += 10) {
    await Promise.all(checked.slice(i, i + 10).map(async (chat) => {
      try { if (await chatExclusion(kv, chat)) excluded.add(chat); } catch (_) { }
    }));
  }
  return chats.filter((chat) => !excluded.has(chat));
}
const clean = (value) => String(value ?? "").trim();
const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });

export async function handler(event) {
  try {
    const { accountKey, agentToken, action, threadId, status } = JSON.parse(event.body || "{}");
    const account = LIVECHAT_ACCOUNTS.find((item) => item.key === accountKey);
    if (!account || !clean(agentToken)) return reply(400, { ok: false, error: "LiveChat login is required." });
    if (!TABLE_UNRECORDED) return reply(200, { ok: true, chats: [], notConfigured: true });

    const who = await identifyAgent(event.env, accountKey, agentToken, { withEmail: true, pat: account.pat });
    if (!who.ok) return reply(200, who);
    const email = who.identities.find((id) => id.includes("@"));
    if (!email) return reply(200, { ok: false, error: `Could not read your LiveChat email (${who.emailLookup}).` });

    const mine = [{ field_name: UNREC.email, operator: "is", value: [email] }];
    if (action === "resolveAll") {
      const open = await searchRecords(TABLE_UNRECORDED, [...mine, { field_name: UNREC.status, operator: "is", value: ["Open"] }], undefined, { pageSize: 500 });
      const chunk = open.slice(0, RESOLVE_ALL_CHUNK);
      for (let i = 0; i < chunk.length; i += 5) {
        await Promise.all(chunk.slice(i, i + 5).map((row) => updateRecord(TABLE_UNRECORDED, row.record_id, { [UNREC.status]: "Ignored" })));
      }
      return reply(200, { ok: true, updated: chunk.length, remaining: open.length - chunk.length });
    }
    if (action === "resolve") {
      const thread = clean(threadId);
      const next = status === "Ignored" ? "Ignored" : "Done";
      if (!THREAD_ID_RE.test(thread)) return reply(400, { ok: false, error: "A valid threadId is required." });
      const rows = await searchRecords(TABLE_UNRECORDED, [...mine, { field_name: UNREC.thread, operator: "is", value: [thread] }], undefined, { pageSize: 50 });
      for (const row of rows) await updateRecord(TABLE_UNRECORDED, row.record_id, { [UNREC.status]: next });
      return reply(200, { ok: true, updated: rows.length });
    }

    const rows = await searchRecords(TABLE_UNRECORDED, [...mine, { field_name: UNREC.status, operator: "is", value: ["Open"] }], undefined, { pageSize: 500 });
    const chats = rows
      .map((row) => ({
        threadId: clean(toDisplay(row.fields?.[UNREC.thread])),
        chatId: clean(toDisplay(row.fields?.[UNREC.chat])),
        date: Number(row.fields?.[UNREC.date]) || 0,
        customer: clean(toDisplay(row.fields?.[UNREC.customer])),
      }))
      .filter((chat) => THREAD_ID_RE.test(chat.threadId))
      .sort((a, b) => a.date - b.date);
    return reply(200, { ok: true, chats: await filterExcludedChats(event.env?.UNKNOWN_TICKS, chats) });
  } catch (err) {
    return reply(200, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
