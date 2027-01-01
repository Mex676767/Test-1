import { adapt } from "./_lib/adapt.js";
import { chatExclusion, exclusionItem, EXCLUSION_PREFIX } from "./_lib/exclusions.js";
import { LIVECHAT_ACCOUNTS } from "./_lib/livechat.js";
import { identifyAgent } from "./_lib/livechat-identity.js";
import { searchPage, searchRecords, searchAllRecords, createRecord, toDisplay, TABLE_CUSTOMER_APPROACHING, TABLE_UNRECORDED, TABLE_AGENT_LOGINS } from "./_lib/lark.js";
import { canUseQaTab, readRoles } from "./_lib/agent-role.js";
import { CA, CA_SUMMARY_FIELDS, linkUrl, parseChatLink, summarizeRow } from "./_lib/ca-row.js";
import { agentWroteIn } from "./livechat-agent-wrote.js";
import { askCleanupServer, cleanupServerOn, copiesCursor, copiesPage, nextCopies } from "./_lib/cleanup-server.js";
import { findLastUsername } from "./lark-last-username.js";
import { UNREC } from "./_lib/unrecorded.js";

const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });
const clean = (value) => String(value ?? "").trim();

function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const QA_CACHE_MS = 5 * 60_000;
const qaCache = new Map();
export function resetQaCache() { qaCache.clear(); }

export async function checkQaLogin(env, accountKey, token) {
  const cacheKey = `${accountKey}:${token}`;
  const cached = qaCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  let result;
  if (!["lc1", "lc2"].includes(accountKey)) {
    result = { ok: false, error: "LiveChat account is required." };
  } else {
    const pat = LIVECHAT_ACCOUNTS.find((account) => account.key === accountKey)?.pat || "";
    const who = await identifyAgent(env, accountKey, token, { withEmail: true, pat });
    if (!who.ok) {
      result = { ok: false, error: who.error };
    } else {
      result = { ok: true, ...(await readRoles(accountKey, who)) };
    }
  }
  if (qaCache.size > 200) qaCache.clear();
  qaCache.set(cacheKey, { result, expires: Date.now() + QA_CACHE_MS });
  return result;
}

export function larkTime(ms) {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000+00:00");
}

const CONVERSATION = new Set(["message", "file", "rich_message"]);
function messageCounts(chat) {
  const customers = new Set((chat.users || []).filter((user) => user.type === "customer").map((user) => clean(user.id).toLowerCase()));
  const perAuthor = {};
  let customer = 0;
  for (const event of chat.thread?.events || []) {
    if (!CONVERSATION.has(event.type) || event.visibility === "agents") continue;
    const author = clean(event.author_id).toLowerCase();
    if (customers.has(author)) customer += 1;
    else perAuthor[author] = (perAuthor[author] || 0) + 1;
  }
  return { perAuthor, customer };
}

export function chatsWithWriters(archive, stats = {}) {
  const out = [];
  for (const chat of archive?.chats || []) {
    const thread = chat.thread || {};
    if (!thread.id || thread.active !== false) continue;
    const agentIds = new Set((chat.users || []).filter((user) => user.type === "agent").map((user) => clean(user.id).toLowerCase()));
    const { authors } = agentWroteIn(chat, []);
    const writers = authors.filter((author) => !agentIds.size || agentIds.has(author));
    if (!writers.length) continue;
    const { perAuthor, customer: customerMessages } = messageCounts(chat);
    if (!customerMessages) { stats.outreach = (stats.outreach || 0) + 1; continue; }
    const customer = (chat.users || []).find((user) => user.type === "customer");
    const when = Date.parse(thread.created_at || (thread.events || [])[0]?.created_at || "") || 0;
    out.push({
      chatId: clean(chat.id), threadId: clean(thread.id), date: when, customer: clean(customer?.name), writers,
      counts: Object.fromEntries(writers.map((writer) => [writer, perAuthor[writer] || 0])), customerMessages,
    });
  }
  return out;
}

async function listArchives(account, { from, to, pageId }) {
  const response = await fetch("https://api.livechatinc.com/v3.6/agent/action/list_archives", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + account.pat },
    body: JSON.stringify(pageId ? { page_id: pageId } : { filters: { from: larkTime(from), to: larkTime(to) }, limit: 100, sort_order: "asc" }),
  });
  const data = await response.json();
  if (data?.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data;
}

export async function handler(event) {
  try {
    // The admin page's Non-VVIP / No ID count reads the exclusion list without a key (owner decision, 21 December
    // 2026: a login system is to replace it). Metadata only: chat IDs, license, agent, brand, reason, time.
    let openStep = "";
    try { openStep = JSON.parse(event.body || "{}")?.step; } catch (_) { /* answered below */ }
    if (openStep === "exclusions") {
      const kv = event.env?.UNKNOWN_TICKS;
      if (!kv) return reply(200, { ok: true, configured: false, exclusions: [], next: "" });
      const cursor = clean(JSON.parse(event.body).cursor);
      const listed = await kv.list({ prefix: EXCLUSION_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
      const exclusions = listed.keys.map(exclusionItem).filter(Boolean);
      return reply(200, { ok: true, configured: true, exclusions, next: listed.list_complete ? "" : clean(listed.cursor) });
    }
    const adminKey = clean(event.env?.SCAN_KEY);
    if (!adminKey && !TABLE_AGENT_LOGINS) return reply(404, { ok: false, error: "Not found" });
    const isAdmin = sameKey(clean(event.headers?.["x-scan-key"]), adminKey);
    if (!isAdmin) {
      const token = clean(event.headers?.["x-livechat-token"]);
      if (!token) return reply(401, { ok: false, error: "Sign in with LiveChat (or send the scan key)." });
      const check = await checkQaLogin(event.env, clean(event.headers?.["x-livechat-account"]).toLowerCase(), token);
      if (!check.ok) return reply(401, { ok: false, loginExpired: true, error: check.error });
      if (!canUseQaTab(check)) return reply(403, { ok: false, error: "This LiveChat login is not marked QA or Leader in the tracker." });
    }
    const body = JSON.parse(event.body || "{}");
    if (!isAdmin && (body.step === "existing" || body.step === "write")) return reply(403, { ok: false, error: "QA and Leaders can only read." });

    if (body.step === "recorded") {
      const fromMs = Number(body.fromMs) || 0, more = cleanupServerOn(event.env);
      // After the table: the rows the clean-up deleted from it.
      const copies = more ? copiesCursor(clean(body.pageToken)) : null;
      if (copies !== null) {
        const { rows, next } = await copiesPage(event.env, { from: fromMs, to: Number.MAX_SAFE_INTEGER, after: copies, limit: 5_000, slim: true });
        const mine = rows.filter((row) => row.thread);
        return reply(200, { ok: true, threads: [...new Set(mine.map((row) => row.thread))], pairs: [...new Set(mine.filter((row) => clean(row.agent)).map((row) => `${row.thread}|${clean(row.agent).toLowerCase()}`))], next: next ? nextCopies(next) : "", rows: rows.length });
      }
      const page = await searchPage(TABLE_CUSTOMER_APPROACHING, [], { pageSize: 500, pageToken: clean(body.pageToken), automaticFields: true, fieldNames: [CA.link, CA.agentName] });
      const threads = new Set();
      const pairs = new Set();
      for (const item of page.items) {
        if (Number(item.created_time) < fromMs) continue;
        const threadId = parseChatLink(linkUrl(item.fields?.[CA.link])).threadId;
        if (!threadId) continue;
        threads.add(threadId);
        const agent = clean(toDisplay(item.fields?.[CA.agentName])).toLowerCase();
        if (agent) pairs.add(`${threadId}|${agent}`);
      }
      return reply(200, { ok: true, threads: [...threads], pairs: [...pairs], next: page.next || (more ? nextCopies() : page.next), rows: page.items.length });
    }

    if (body.step === "chatlog") {
      const threadId = clean(body.threadId);
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(threadId)) return reply(400, { ok: false, error: "A valid threadId is required." });
      let items;
      try {
        items = await searchRecords(TABLE_CUSTOMER_APPROACHING, [{ field_name: CA.link, operator: "contains", value: [threadId] }], undefined, { pageSize: 500, automaticFields: true, fieldNames: CA_SUMMARY_FIELDS });
      } catch (_) {
        items = await searchAllRecords(TABLE_CUSTOMER_APPROACHING, [], { maxPages: 30, automaticFields: true, fieldNames: CA_SUMMARY_FIELDS });
      }
      const copies = cleanupServerOn(event.env) ? await askCleanupServer(event.env, "thread", { threadId }) : { rows: [] };
      const have = new Set(items.map((item) => item.record_id));
      const rows = [...items, ...(copies?.rows || []).filter((item) => !have.has(item.record_id))]
        .map(summarizeRow)
        .filter((row) => row.threadId === threadId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((row) => ({ recordId: row.recordId, createdAt: row.createdAt, agent: row.agent, username: row.username, brand: row.brand, inquiry: row.inquiry, status: row.status, amount: row.amount, claimSecret: row.claimSecret, telegram: row.telegram, link: row.link, threadId: row.threadId, ...(row.customerGaveId ? { customerGaveId: row.customerGaveId } : {}) }));
      // "No record" must not be said of a case that may only be in the copies.
      if (!copies && !rows.length) return reply(200, { ok: false, error: "The copies of deleted cases could not be read. Try again." });
      const kv = event.env?.UNKNOWN_TICKS;
      const listed = kv ? await kv.list({ prefix: `t:${threadId}:`, limit: 100 }) : { keys: [] };
      const ticks = listed.keys.map((key) => key.metadata).filter((meta) => meta && meta.agent);
      const since = kv ? Number(await kv.get("meta:since")) || 0 : 0;
      const claimed = kv ? await kv.list({ prefix: `claim:${threadId}:`, limit: 100 }) : { keys: [] };
      const claims = claimed.keys.map((key) => key.metadata).filter((meta) => meta && meta.agent);
      const claimsSince = kv ? Number(await kv.get("meta:claims-since")) || 0 : 0;
      // Non-VVIP / No-ID chats are kept out of the CA table on purpose and have a KV exclusion record instead.
      const excluded = kv ? await chatExclusion(kv, { threadId }) : null;
      const exclusion = excluded?.source === "exclusion" ? { reason: excluded.reason, agent: excluded.agent, account: excluded.account, time: excluded.time } : null;
      return reply(200, { ok: true, rows, ticks, claims, ...(exclusion ? { exclusion } : {}), tracking: { configured: Boolean(kv), since, claimsSince } });
    }

    if (body.step === "lastusername") {
      const chatId = clean(body.chatId);
      if (!chatId || chatId.length > 80) return reply(400, { ok: false, error: "chatId is required." });
      try {
        const match = await findLastUsername(chatId, "", event.env);
        return reply(200, { ok: true, found: Boolean(match), username: match?.username || "", brand: match?.brand || "" });
      } catch (error) {
        return reply(200, { ok: false, error: error.message });
      }
    }

    if (body.step === "ticks") {
      const kv = event.env?.UNKNOWN_TICKS;
      if (!kv) return reply(200, { ok: true, configured: false, ticks: [], next: "", since: 0 });
      const listed = await kv.list({ prefix: "t:", limit: 1000, ...(clean(body.cursor) ? { cursor: clean(body.cursor) } : {}) });
      const ticks = listed.keys.map((key) => key.metadata).filter((meta) => meta && meta.agent);
      const since = Number(await kv.get("meta:since")) || 0;
      return reply(200, { ok: true, configured: true, ticks, next: listed.list_complete ? "" : clean(listed.cursor), since });
    }

    if (body.step === "agents") {
      if (!TABLE_AGENT_LOGINS) return reply(200, { ok: true, agents: [] });
      const agents = [];
      let pageToken = "";
      do {
        const page = await searchPage(TABLE_AGENT_LOGINS, [], { pageSize: 500, pageToken });
        for (const item of page.items) {
          const email = clean(toDisplay(item.fields?.["Livechat Email"])).toLowerCase();
          const name = clean(toDisplay(item.fields?.["Agent Name"]));
          if (email && name) agents.push({ email, name, account: clean(toDisplay(item.fields?.["LiveChat Account"])).toLowerCase() });
        }
        pageToken = page.next;
      } while (pageToken);
      return reply(200, { ok: true, agents });
    }

    if (!TABLE_UNRECORDED && (body.step === "existing" || body.step === "write")) return reply(200, { ok: false, error: "LARK_TABLE_UNRECORDED is not set." });

    if (body.step === "existing") {
      const page = await searchPage(TABLE_UNRECORDED, [], { pageSize: 500, pageToken: clean(body.pageToken), fieldNames: [UNREC.thread, UNREC.email] });
      const keys = page.items.map((item) => `${clean(toDisplay(item.fields?.[UNREC.thread]))}|${clean(toDisplay(item.fields?.[UNREC.email])).toLowerCase()}`);
      return reply(200, { ok: true, keys, next: page.next });
    }

    if (body.step === "archives") {
      const account = LIVECHAT_ACCOUNTS.find((item) => item.key === body.account);
      if (!account) return reply(200, { ok: false, error: `LiveChat account ${body.account} is not configured.` });
      const data = await listArchives(account, { from: Number(body.from), to: Number(body.to), pageId: clean(body.pageId) });
      const stats = {};
      const chats = chatsWithWriters(data, stats);
      const pending = (data.chats || [])
        .filter((chat) => chat.thread?.id && chat.thread.active === false && !Array.isArray(chat.thread.events))
        .map((chat) => ({ chatId: clean(chat.id), threadId: clean(chat.thread.id) }));
      return reply(200, { ok: true, chats, pending, outreach: stats.outreach || 0, next: clean(data.next_page_id), seen: (data.chats || []).length, found: data.found_chats ?? null });
    }

    if (body.step === "chat") {
      const account = LIVECHAT_ACCOUNTS.find((item) => item.key === body.account);
      if (!account || !clean(body.chatId) || !clean(body.threadId)) return reply(400, { ok: false, error: "account, chatId and threadId are required." });
      const response = await fetch("https://api.livechatinc.com/v3.6/agent/action/get_chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Basic " + account.pat },
        body: JSON.stringify({ chat_id: clean(body.chatId), thread_id: clean(body.threadId) }),
      });
      const data = await response.json();
      if (data?.error) return reply(200, { ok: false, error: data.error.message || JSON.stringify(data.error) });
      const stats = {};
      const [chat = null] = chatsWithWriters({ chats: [{ id: data.id || body.chatId, users: data.users, thread: data.thread }] }, stats);
      return reply(200, { ok: true, chat, outreach: stats.outreach || 0 });
    }

    if (body.step === "write") {
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, 25) : [];
      let created = 0;
      let skippedExcluded = 0;
      const failed = [];
      const kv = event.env?.UNKNOWN_TICKS;
      for (const entry of entries) {
        const email = clean(entry.email).toLowerCase();
        if (!clean(entry.threadId) || !email) { failed.push({ threadId: entry.threadId, error: "threadId and email are required" }); continue; }
        // An excluded (Non-VVIP / No ID) or Unknown-ticked chat never becomes a Needs-attention row.
        if (await chatExclusion(kv, { threadId: clean(entry.threadId), chatId: clean(entry.chatId) })) { skippedExcluded += 1; continue; }
        try {
          await createRecord(TABLE_UNRECORDED, {
            [UNREC.thread]: clean(entry.threadId), [UNREC.chat]: clean(entry.chatId), [UNREC.account]: clean(entry.account), [UNREC.email]: email,
            [UNREC.date]: Number(entry.date) || undefined, [UNREC.customer]: clean(entry.customer), [UNREC.status]: "Open",
          });
          created += 1;
        } catch (error) {
          failed.push({ threadId: entry.threadId, error: error.message });
        }
      }
      return reply(200, { ok: true, created, failed, ...(skippedExcluded ? { skippedExcluded } : {}) });
    }

    return reply(400, { ok: false, error: "Unknown step" });
  } catch (err) {
    return reply(200, { ok: false, error: err.message });
  }
}

export const onRequest = adapt(handler);
