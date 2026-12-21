import { adapt } from "./_lib/adapt.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { TRANSCRIPT_HEAD, TRANSCRIPT_MAX_RANGE_DAYS, archiveFilter, klDayStartMs, messageRows, threadRecord } from "./_lib/transcripts.js";

// Admin-only download: chat transcripts from LiveChat's archive, one row per message. Read-only toward LiveChat
// (list_archives, and get_chat for a conversation the archive listed without its messages). One call handles one
// archive page; the admin page loops and builds the file in the browser. Nothing is stored.
//
// Unlike the admin page's counts this keeps the admin key (SCAN_KEY): the answer holds customer names and
// everything they typed. Do not open it before the login system exists without the owner saying so.

const API = "https://api.livechatinc.com/v3.6/agent/action";
const headers = { "Cache-Control": "no-store" };
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const clean = (value) => String(value ?? "").trim();
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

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

export async function handler(event) {
  try {
    const adminKey = clean(event.env?.SCAN_KEY);
    if (!adminKey) return reply(404, { ok: false, error: "Not found" });
    if (!sameKey(clean(event.headers?.["x-scan-key"]), adminKey)) return reply(401, { ok: false, error: "Wrong or missing admin key." });
    if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });

    const body = JSON.parse(event.body || "{}");
    const accountKey = clean(body.accountKey);
    const account = LIVECHAT_ACCOUNTS.find((item) => item.key === accountKey);
    if (!account) return reply(400, { ok: false, error: "Pick a configured LiveChat license." });

    if (body.step === "chat") {
      const chatId = clean(body.chatId);
      const threadId = clean(body.threadId);
      if (!ID_RE.test(chatId) || !ID_RE.test(threadId)) return reply(400, { ok: false, error: "A valid chatId and threadId are required." });
      const data = await post(account.pat, "get_chat", { chat_id: chatId, thread_id: threadId });
      const rows = messageRows(threadRecord(accountKey, { id: data.id || chatId, users: data.users }, data.thread || { id: threadId }));
      return reply(200, { ok: true, accountKey, rows });
    }

    const fromMs = klDayStartMs(body.from);
    const toMs = klDayStartMs(body.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return reply(400, { ok: false, error: "Give a start date and a later end date (YYYY-MM-DD, Kuala Lumpur time)." });
    if ((toMs - fromMs) / 86_400_000 > TRANSCRIPT_MAX_RANGE_DAYS) return reply(400, { ok: false, error: `Choose at most ${TRANSCRIPT_MAX_RANGE_DAYS} days at a time.` });

    const pageId = clean(body.pageId);
    const data = await post(account.pat, "list_archives", pageId ? { page_id: pageId } : archiveFilter(fromMs, toMs));
    const rows = [];
    const pending = [];
    let chats = 0;
    for (const chat of data.chats || []) {
      const thread = chat.thread;
      if (!thread?.id) continue;
      chats += 1;
      // Listed without its messages: the page asks for this one on its own (step "chat").
      if (!Array.isArray(thread.events)) { pending.push({ chatId: clean(chat.id), threadId: clean(thread.id) }); continue; }
      rows.push(...messageRows(threadRecord(accountKey, chat, thread)));
    }
    return reply(200, { ok: true, accountKey, head: TRANSCRIPT_HEAD, chats, rows, pending, nextPageId: clean(data.next_page_id), found: data.found_chats ?? null });
  } catch (err) {
    return reply(200, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
