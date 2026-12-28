import { adapt } from "./_lib/adapt.js";
import { LIVECHAT_PATS, LIVECHAT_ACCOUNTS, accountKeyForPat } from "./_lib/livechat.js";

function orderedPats(preferredAccountKey) {
  const preferred = LIVECHAT_ACCOUNTS.find((account) => account.key === preferredAccountKey);
  return preferred ? [preferred.pat, ...LIVECHAT_PATS.filter((pat) => pat !== preferred.pat)] : LIVECHAT_PATS;
}

// LiveChat's request limit is shared by the whole account (confirmed by LiveChat support, 24 Dec 2026).
function throwIfRefused(res, data) {
  if (!data?.error) return;
  const error = new Error(data.error.message || JSON.stringify(data.error));
  error.limited = res.status === 429 || data.error.type === "too_many_requests";
  throw error;
}

// Says "not known just now": neither closed nor missing, so nothing is recorded or given up because of it.
const limitedReply = (threadId) => ({
  statusCode: 200,
  body: JSON.stringify({ ok: true, isActive: null, isTelegram: null, limited: true, threadId, error: "LiveChat is limiting requests just now. Try again in a moment." }),
});

async function listChatsFor(pat) {
  const res = await fetch("https://api.livechatinc.com/v3.6/agent/action/list_chats", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
    body: JSON.stringify({ limit: 100, sort_order: "desc" }),
  });
  const data = await res.json();
  throwIfRefused(res, data);
  return data;
}

export async function getArchiveForThread(pat, threadId) {
  const res = await fetch("https://api.livechatinc.com/v3.6/agent/action/list_archives", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
    body: JSON.stringify({ filters: { thread_ids: [String(threadId)] } }),
  });
  const data = await res.json();
  throwIfRefused(res, data);
  const match = (data?.chats || []).find(
    (chat) => chat?.thread && String(chat.thread.id) === String(threadId)
  ) || null;
  return { data, match };
}

async function getChatFor(pat, realChatId) {
  const res = await fetch("https://api.livechatinc.com/v3.6/agent/action/get_chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + pat },
    body: JSON.stringify({ chat_id: realChatId }),
  });
  const data = await res.json();
  throwIfRefused(res, data);
  return data;
}

// A Telegram chat is known by the customer's session fields (a field named after Telegram, or one whose value names it)
// or by the chat's or conversation's own properties naming Telegram as where it came from.
export function detectTelegram(users, ...properties) {
  const customer = (users || []).find((u) => u.type === "customer") || {};
  const sessionFields = Array.isArray(customer.session_fields) ? customer.session_fields : [];
  const inFields = sessionFields.some((f) =>
    Object.entries(f || {}).some(([k, v]) => !!v && (/telegram/i.test(k) || (typeof v === "string" && /telegram/i.test(v))))
  );
  if (inFields) return true;
  return properties.some((item) => {
    try { return !!item && /telegram/i.test(JSON.stringify(item)); } catch (_) { return false; }
  });
}

export async function handler(event) {
  let threadId;
  try {
    if (!LIVECHAT_PATS.length) {
      return { statusCode: 200, body: JSON.stringify({ ok: true, isTelegram: null, isActive: null, notConfigured: true }) };
    }
    const body = JSON.parse(event.body || "{}");
    const pats = orderedPats(typeof body.accountKey === "string" ? body.accountKey : "");
    // An account that refuses for its request limit is not asked again for this check: the other ways of finding the chat
    // would only add to the limit. When it is the chat's own account, the check ends there.
    const limited = new Set();
    const ownPat = LIVECHAT_ACCOUNTS.find((account) => account.key === body.accountKey)?.pat;
    const stopFor = (err, pat) => { if (err?.limited) limited.add(pat); return limited.has(ownPat); };
    const wantRaw = !!body.debug;
    threadId = body.chatId;
    if (!threadId) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "chatId is required" }) };
    }

    if (body.realChatId) {
      for (const pat of pats) {
        try {
          const data = await getChatFor(pat, body.realChatId);
          if (!data || !data.thread) continue;
          const chatUrl = `https://my.livechatinc.com/chats/${body.realChatId}/${threadId}`;
          // LiveChat answers with the customer's newest thread. Another one than asked for: the asked one has ended, however
          // open the new one is (a follow-up, a customer who came back). isActive stays the chat's own, for Blast.
          const threadEnded = !!data.thread.id && String(data.thread.id) !== String(threadId) && String(threadId) !== String(body.realChatId);
          return {
            statusCode: 200,
            body: JSON.stringify({
              ok: true,
              isActive: typeof data.thread.active === "boolean" ? data.thread.active : null,
              ...(threadEnded ? { threadEnded } : {}),
              isTelegram: detectTelegram(data.users, data.properties, data.thread.properties),
              chatId: body.realChatId,
              threadId,
              chatUrl,
              accountKey: accountKeyForPat(pat),
              ...(wantRaw ? { raw: { id: data.id, thread: data.thread, users: data.users } } : {}),
            }),
          };
        } catch (err) { if (stopFor(err, pat)) return limitedReply(threadId); }
      }
    }

    let match = null;
    let lastData = null;
    let lastErr = null;
    let totalSearched = 0;
    let matchedPat = "";
    for (const pat of pats) {
      if (limited.has(pat)) continue;
      try {
        const data = await listChatsFor(pat);
        lastData = data;
        const chats = data.chats_summary || [];
        totalSearched += chats.length;
        match = chats.find((c) => c.last_thread_summary && String(c.last_thread_summary.id) === String(threadId));
        if (match) { matchedPat = pat; break; }
      } catch (err) {
        if (stopFor(err, pat)) return limitedReply(threadId);
        lastErr = err;
      }
    }

    if (!match) {
      let archiveData = null;
      for (const pat of pats) {
        if (limited.has(pat)) continue;
        try {
          const result = await getArchiveForThread(pat, threadId);
          archiveData = result.data;
          if (!result.match) continue;

          const archive = result.match;
          const archiveThread = archive.thread || {};
          return {
            statusCode: 200,
            body: JSON.stringify({
              ok: true,
              isActive: typeof archiveThread.active === "boolean" ? archiveThread.active : false,
              isTelegram: detectTelegram(archive.users, archive.properties, archiveThread.properties),
              chatId: archive.id,
              threadId,
              chatUrl: `https://my.livechatinc.com/chats/${archive.id}/${threadId}`,
              accountKey: accountKeyForPat(pat),
              lookup: "archive",
              ...(wantRaw ? { raw: { id: archive.id, thread: archiveThread, users: archive.users } } : {}),
            }),
          };
        } catch (err) {
          if (stopFor(err, pat)) return limitedReply(threadId);
          lastErr = err;
        }
      }
      if (limited.size) return limitedReply(threadId);

      if (lastErr && !lastData && !archiveData) throw lastErr;
      return {
        statusCode: 200,
        body: JSON.stringify({
          ok: true,
          isActive: null,
          isTelegram: null,
          notFound: true,
          threadId,
          raw: { found_chats: lastData?.found_chats ?? archiveData?.found_chats ?? null, searched: totalSearched, accountsChecked: LIVECHAT_PATS.length },
        }),
      };
    }

    const realChatId = match.id;
    const thread = match.last_thread_summary || {};
    const chatUrl = `https://my.livechatinc.com/chats/${realChatId}/${threadId}`;

    return {
      statusCode: 200,
      body: JSON.stringify({
        ok: true,
        isActive: typeof thread.active === "boolean" ? thread.active : null,
        isTelegram: detectTelegram(match.users, match.properties, thread.properties),
        chatId: realChatId,
        threadId,
        chatUrl,
        accountKey: accountKeyForPat(matchedPat),
        ...(wantRaw || typeof thread.active !== "boolean" ? { raw: { id: match.id, last_thread_summary: thread, users: match.users } } : {}),
      }),
    };
  } catch (err) {
    return { statusCode: 200, body: JSON.stringify({ ok: true, isTelegram: null, isActive: null, threadId, error: err.message }) };
  }
}

export const onRequest = adapt(handler);
