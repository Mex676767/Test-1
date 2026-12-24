import { adapt } from "./_lib/adapt.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { NOT_COUNTED, judgeChat } from "./_lib/missed-chat.js";
import { archiveFilter, klDayStartMs } from "./_lib/transcripts.js";

// Admin-only report: missed chats (VR-MC-01), judged by _lib/missed-chat.js. Read-only toward LiveChat
// (list_archives, and get_chat for a conversation the archive listed without its messages). One call handles one
// archive page; the admin page loops and adds the pages up. Nothing is stored.
// No key, like the other admin reports (owner decision, 21 December 2026: a login system is to replace it).

const API = "https://api.livechatinc.com/v3.6/agent/action";
const headers = { "Cache-Control": "no-store" };
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const clean = (value) => String(value ?? "").trim();
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
// LiveChat's request limit is shared by every agent, and a day is about 35 archive pages.
export const MISSED_MAX_RANGE_DAYS = 31;

async function post(pat, name, payload) {
  const response = await fetch(`${API}/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  if (data?.error) throw new Error(clean(data.error.message) || JSON.stringify(data.error));
  if (!response.ok || !data) throw new Error(`LiveChat answered HTTP ${response.status}`);
  return data;
}

function judged(accountKey, chats, options) {
  const findings = [];
  const notCounted = {};
  for (const chat of chats) {
    const result = judgeChat(chat, options);
    if (result.notCounted) notCounted[result.notCounted] = (notCounted[result.notCounted] || 0) + 1;
    for (const finding of result.findings) findings.push({ accountKey, chatId: clean(chat.id), threadId: clean(chat.thread.id), ...finding });
  }
  return { chats: chats.length, findings, notCounted };
}

export async function handler(event) {
  try {
    if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });

    const body = JSON.parse(event.body || "{}");
    const accountKey = clean(body.accountKey);
    const account = LIVECHAT_ACCOUNTS.find((item) => item.key === accountKey);
    if (!account) return reply(400, { ok: false, error: "Pick a configured LiveChat license." });

    const options = { maintenanceFrom: clean(body.maintenanceFrom), maintenanceTo: clean(body.maintenanceTo) };
    for (const day of Object.values(options)) if (day && !Number.isFinite(klDayStartMs(day))) return reply(400, { ok: false, error: "Give the maintenance dates as YYYY-MM-DD, or leave them empty." });

    if (body.step === "chat") {
      const chatId = clean(body.chatId);
      const threadId = clean(body.threadId);
      if (!ID_RE.test(chatId) || !ID_RE.test(threadId)) return reply(400, { ok: false, error: "A valid chatId and threadId are required." });
      const data = await post(account.pat, "get_chat", { chat_id: chatId, thread_id: threadId });
      return reply(200, { ok: true, accountKey, ...judged(accountKey, [{ id: data.id || chatId, users: data.users, thread: data.thread || { id: threadId } }], options) });
    }

    const fromMs = klDayStartMs(body.from);
    const toMs = klDayStartMs(body.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return reply(400, { ok: false, error: "Give a start date and a later end date (YYYY-MM-DD, Kuala Lumpur time)." });
    if ((toMs - fromMs) / 86_400_000 > MISSED_MAX_RANGE_DAYS) return reply(400, { ok: false, error: `Choose at most ${MISSED_MAX_RANGE_DAYS} days at a time.` });

    const pageId = clean(body.pageId);
    const data = await post(account.pat, "list_archives", pageId ? { page_id: pageId } : archiveFilter(fromMs, toMs));
    const listed = (data.chats || []).filter((chat) => chat?.thread?.id);
    // Listed without its messages: the page asks for this one on its own (step "chat").
    const pending = listed.filter((chat) => !Array.isArray(chat.thread.events)).map((chat) => ({ chatId: clean(chat.id), threadId: clean(chat.thread.id) }));
    return reply(200, {
      ok: true, accountKey, ...judged(accountKey, listed.filter((chat) => Array.isArray(chat.thread.events)), options),
      pending, reasons: NOT_COUNTED, nextPageId: clean(data.next_page_id), found: data.found_chats ?? null,
    });
  } catch (err) {
    return reply(200, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
