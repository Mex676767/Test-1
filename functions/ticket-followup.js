import { adapt } from "./_lib/adapt.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { identifyAgent } from "./_lib/livechat-identity.js";
import { parseChatLink } from "./_lib/ca-row.js";
import { getArchiveForThread } from "./livechat-chat-status.js";

// Opens a customer's chat so an agent can follow up on a ticket. A closed chat is reopened as the agent (their own
// LiveChat login), which starts a new thread. An ongoing chat another agent is handling is never joined or changed: the
// agent is told who has it. An open chat with no agent in it is not in anyone's chat list, so the agent is added to it.
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });

async function chatAction(name, body, authorization) {
  const res = await fetch(`https://api.livechatinc.com/v3.6/agent/action/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const message = data?.error?.message || `LiveChat answered ${res.status}`;
    throw Object.assign(new Error(message), { type: String(data?.error?.type || "").toLowerCase(), status: res.status });
  }
  return data;
}

const chatGone = (error) => error.type === "not_found" || /not found|does not exist/i.test(error.message);
const lower = (value) => String(value ?? "").trim().toLowerCase();
// Agents who are in the chat right now. A chat shows in an agent's LiveChat chat list only while they are one of these.
const presentAgents = (chat) => (chat?.users || [])
  .filter((user) => user?.type === "agent" && user.present === true)
  .map((user) => ({ ids: [lower(user.id), lower(user.email)].filter(Boolean), name: String(user.name || user.email || user.id || "another agent").trim() }));

// The chat's newest thread, or null when this workspace does not have the chat.
async function findChat(account, { chatId, threadId }) {
  const authorization = `Basic ${account.pat}`;
  let id = chatId;
  if (!id) id = (await getArchiveForThread(account.pat, threadId)).match?.id || "";
  if (!id) return null;
  try {
    const chat = await chatAction("get_chat", { chat_id: String(id) }, authorization);
    return chat?.thread?.id ? { chatId: String(id), threadId: String(chat.thread.id), active: chat.thread.active === true, agents: presentAgents(chat) } : null;
  } catch (error) {
    if (chatGone(error)) return null;
    throw error;
  }
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  try {
    const { accountKey, agentToken, link } = JSON.parse(event.body || "{}");
    const account = LIVECHAT_ACCOUNTS.find((item) => item.key === accountKey);
    if (!account || !String(agentToken || "").trim()) return reply(400, { ok: false, error: "Connect LiveChat in the widget first." });
    const target = parseChatLink(link);
    if (!/^https:\/\/my\.livechatinc\.com\//.test(String(link || "").trim()) || !ID_RE.test(target.threadId) || (target.chatId && !ID_RE.test(target.chatId))) {
      return reply(400, { ok: false, error: "That is not a LiveChat chat link." });
    }
    // The chat is looked up while the agent is identified; nothing of it is used unless the agent is known.
    const chatP = findChat(account, target);
    chatP.catch(() => { });
    const who = await identifyAgent(event.env, accountKey, agentToken, { withEmail: true, pat: account.pat });
    if (!who.ok) return reply(200, who);

    // A little earlier than now, so a small clock difference never hides the agent's first message.
    const openedAt = Date.now() - 5000;
    let chat = await chatP;
    if (!chat) {
      for (const other of LIVECHAT_ACCOUNTS.filter((item) => item !== account)) {
        if (await findChat(other, target).catch(() => null)) return reply(200, { ok: false, error: "This chat is in your other LiveChat workspace. Open it there to follow up." });
      }
      return reply(200, { ok: false, notFound: true, error: "LiveChat could not find this chat." });
    }
    let resumed = false;
    if (!chat.active) {
      try {
        const data = await chatAction("resume_chat", { chat: { id: chat.chatId } }, `Bearer ${agentToken}`);
        resumed = true;
        const fresh = await findChat(account, { chatId: chat.chatId }).catch(() => null);
        chat = data?.thread_id ? { ...chat, threadId: String(data.thread_id), agents: fresh?.agents || [] } : fresh || chat;
      } catch (error) {
        if (!/already.+active|active.+already/i.test(error.message)) {
          const denied = /authorization|missing_access|access/i.test(`${error.type} ${error.message}`);
          return reply(200, { ok: false, error: denied ? "Your LiveChat login is not allowed to open this chat." : `LiveChat could not reopen this chat: ${error.message}` });
        }
        chat = (await findChat(account, { chatId: chat.chatId })) || chat;
      }
    }
    // LiveChat lists agents by email. Without the agent's email there is nothing to compare, so the chat is used as it is.
    const myEmail = who.identities.find((id) => id.includes("@")) || "";
    const agents = chat.agents || [];
    let joined = false;
    if (myEmail && !agents.some((agent) => agent.ids.some((id) => who.identities.includes(id)))) {
      if (agents.length) {
        const names = [...new Set(agents.map((agent) => agent.name))].join(", ");
        return reply(200, { ok: false, heldBy: names, error: `This chat is open with ${names} right now, so it is not in your chat list. Ask them to follow up, or try again after the chat closes.` });
      }
      try {
        await chatAction("add_user_to_chat", { chat_id: chat.chatId, user_id: myEmail, user_type: "agent", visibility: "all", ignore_requester_presence: true }, `Bearer ${agentToken}`);
        joined = true;
      } catch (error) {
        if (!/already/i.test(error.message)) return reply(200, { ok: false, error: `This chat is open but no agent is in it, and LiveChat would not add you to it: ${error.message}` });
      }
    }
    return reply(200, { ok: true, chatId: chat.chatId, threadId: chat.threadId, url: `https://my.livechatinc.com/chats/${chat.chatId}/${chat.threadId}`, resumed, joined, openedAt });
  } catch (err) {
    if (err instanceof SyntaxError) return reply(400, { ok: false, error: "Malformed JSON" });
    return reply(200, { ok: false, error: `LiveChat could not be reached: ${err.message}` });
  }
}

export const onRequest = adapt(handler);
