// Auto greeting (Auto FRT) on the server: one of these per LiveChat account. LiveChat's webhooks say when a chat reaches
// an agent; 2 s later the chat is read once and the agent's saved greeting is sent with the agent's own LiveChat login,
// so the agent's computer does not matter. What to send, and when not to, is decided by the widget's own code
// (auto-greet.js), so the two can never disagree.
// The widget is the safety net for a webhook that never came: it asks claim() before it sends, so only one of them does.
import "../../auto-greet.js";

const core = globalThis.AutoGreetCore;

export const DELAY_MS = core.SEND_DELAY_MS;
const LOGIN_MS = 8 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 7000;
const RATE_LIMIT_PAUSE_MS = 10_000;
// Nothing from the customer in the chat yet: looked at again after these, then left to the widget.
// Rare: nearly every chat starts with the customer's message. LiveChat could report every customer message instead, but
// that would be a webhook for each one of them, all day.
const QUIET_LOOKS_MS = [1000, 1000, 2000, 3000, ...Array(11).fill(5000), ...Array(8).fill(15_000)];
const MAX_REFUSED = 3;
const RETRY_MAX_MS = 5000;
const GIVE_UP_MS = 120_000;
// A chat that came while the agent's login had run out is still greeted if they connect again within this time.
const LOGIN_WAIT_MS = 10 * 60_000;
const WIDGET_CLAIM_MS = 8000;
const KEEP_JOB_MS = 24 * 60 * 60_000;
// Webhooks count as working when one came this recently. When not, the widgets go back to watching closely themselves.
const HOOKS_ALIVE_MS = 10 * 60_000;
const SAFETY_MS = 10_000;
const LOG_LIMIT = 40;

const lower = (value) => String(value ?? "").trim().toLowerCase();
const bytes = (text) => new TextEncoder().encode(text);
const toBase64 = (data) => btoa(String.fromCharCode(...new Uint8Array(data)));
const fromBase64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

export async function deriveSecret(secret, purpose) {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(purpose)));
}
export async function webhookSecret(secret) {
  return [...await deriveSecret(secret, "livechat-webhook")].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function sameText(a, b) {
  const x = bytes(String(a ?? "")); const y = bytes(String(b ?? ""));
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ (y[i] ?? 0);
  return diff === 0;
}

export class AccountGreeter {
  constructor({ storage, secret, fetch, api = "https://api.livechatinc.com/v3.6/agent/action/", now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), random = Math.random }) {
    Object.assign(this, { storage, secret, fetch, api, now, setTimer, random });
    this.agents = new Map();
    this.byId = new Map();
    this.jobs = new Map();
    this.logs = new Map();
    this.tokens = new Map();
    this.running = new Set();
    this.pauseUntil = 0;
    this.hookAt = 0;
    this.hookSavedAt = 0;
    this.alarmAt = 0;
    this.loading = null;
  }

  // Everything is in memory; storage has the same, for when Cloudflare restarts this object.
  ready() {
    this.loading ||= (async () => {
      for (const [key, agent] of await this.storage.list({ prefix: "agent:" })) this.keepAgent(key.slice(6), agent);
      for (const [key, job] of await this.storage.list({ prefix: "job:" })) this.jobs.set(key, job);
      for (const [key, items] of await this.storage.list({ prefix: "log:" })) this.logs.set(key.slice(4), items);
      this.hookAt = Number(await this.storage.get("hookAt")) || 0;
      for (const [key, job] of this.jobs) if (job.state === "waiting") this.wake(key, job);
    })().catch((error) => { this.loading = null; throw error; });
    return this.loading;
  }
  keepAgent(login, agent) {
    this.agents.set(login, agent);
    for (const id of agent.ids) this.byId.set(id, login);
  }
  async aesKey() {
    this.key ||= crypto.subtle.importKey("raw", await deriveSecret(this.secret, "agent-logins"), "AES-GCM", false, ["encrypt", "decrypt"]);
    return this.key;
  }
  async seal(token) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv: toBase64(iv), data: toBase64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.aesKey(), bytes(token))) };
  }
  async tokenOf(login) {
    const agent = this.agents.get(login);
    if (!agent?.token || agent.expired || this.now() - agent.tokenAt >= LOGIN_MS) return "";
    if (!this.tokens.has(login)) {
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(agent.token.iv) }, await this.aesKey(), fromBase64(agent.token.data));
        this.tokens.set(login, new TextDecoder().decode(plain));
      } catch (_) { return ""; }
    }
    return this.tokens.get(login);
  }

  async log(login, msg, type = "") {
    const items = [{ ts: this.now(), msg, type }, ...(this.logs.get(login) || [])].slice(0, LOG_LIMIT);
    this.logs.set(login, items);
    await this.storage.put(`log:${login}`, items);
  }

  // ---- called by the widget (through the widget's own server, which has checked the agent's login) ----

  // The agent's login and settings. The newest settings win, wherever they were saved; the answer carries them.
  async sync({ login, ids, token, settings, at }) {
    await this.ready();
    const name = lower(login);
    const before = this.agents.get(name);
    const newer = !before || Number(at || 0) >= before.at;
    const sameLogin = before && await this.tokenOf(name) === token;
    const agent = {
      ids: [...new Set([name, ...(ids || []).map(lower)].filter(Boolean))],
      settings: newer ? core.normalizeSettings(settings) : before.settings,
      at: newer ? Number(at || 0) : before.at,
      token: sameLogin ? before.token : await this.seal(token),
      tokenAt: sameLogin ? before.tokenAt : this.now(),
      expired: false,
    };
    const changed = !sameLogin || !before || newer && (agent.at !== before.at || before.expired);
    this.keepAgent(name, agent);
    this.tokens.set(name, token);
    if (changed) await this.storage.put(`agent:${name}`, agent);
    for (const [key, job] of this.jobs) if (job.login === name && job.state === "login") {
      if (this.now() - job.seen < LOGIN_WAIT_MS) await this.plan(key, { ...job, state: "waiting" }, 0); else await this.drop(key);
    }
    // Just connected or switched on: LiveChat reports new chats only, so the ones already waiting are looked up once.
    if (agent.settings.enabled && (!sameLogin || !before.settings.enabled)) this.setTimer(() => this.lookForWaiting(name).catch(() => { }), 0);
    return { ready: true, hooks: this.now() - this.hookAt < HOOKS_ALIVE_MS, settings: agent.settings, at: agent.at, log: this.logs.get(name) || [] };
  }

  async lookForWaiting(login) {
    const token = await this.tokenOf(login);
    if (!token || this.pauseUntil > this.now()) return;
    let data;
    try { data = await this.call(token, "list_chats", { filters: { active: true, include_chats_without_threads: false }, limit: 100, sort_order: "desc" }); } catch (error) {
      if (error.status === 429) this.pauseUntil = this.now() + RATE_LIMIT_PAUSE_MS;
      return; // the widget's own check is still there
    }
    for (const chat of core.pickCandidates(data.chats_summary, new Set(this.agents.get(login).ids), this.now())) await this.arrived(login, chat.chatId, chat.threadId, "");
  }

  // The widget found a chat without a greeting. { go } = it may send; { done } = nothing is left to do for this chat.
  async claim({ login, chatId, threadId, by }) {
    await this.ready();
    const name = lower(login);
    const key = `job:${threadId}:${name}`;
    const job = this.jobs.get(key);
    if (job?.state === "done") return { go: false, done: true };
    if (job?.state === "waiting") return { go: false };
    if (job?.state === "widget" && job.by !== by && this.now() - job.at < WIDGET_CLAIM_MS) return { go: false };
    await this.save(key, { chatId: String(chatId), threadId: String(threadId), login: name, seen: job?.seen || this.now(), state: "widget", by: String(by || ""), at: this.now() });
    return { go: true };
  }

  // ---- LiveChat's webhooks ----

  async hook(action, payload) {
    await this.ready();
    this.hookAt = this.now();
    if (this.hookAt - this.hookSavedAt > 60_000) { this.hookSavedAt = this.hookAt; await this.storage.put("hookAt", this.hookAt); }
    const chat = payload?.chat;
    let chatId = payload?.chat_id; let threadId = payload?.thread_id; let ids = []; let reason = "";
    if (action === "incoming_chat") {
      chatId = chat?.id; threadId = chat?.thread?.active === false ? "" : chat?.thread?.id;
      ids = (Array.isArray(chat?.users) ? chat.users : []).filter((user) => user?.type === "agent" && user.present !== false).flatMap((user) => [user.id, user.email]);
      const from = payload.transferred_from;
      if (from?.agent_ids?.length || from?.group_ids?.length) reason = "manual";
    } else if (action === "chat_transferred") {
      ids = payload?.transferred_to?.agent_ids || [];
      reason = String(payload?.reason || "manual");
    } else if (action === "user_added_to_chat") {
      if (payload?.user?.type === "agent" || payload?.user_type === "agent") ids = [payload.user?.id, payload.user?.email];
    } else return;
    if (!chatId || !threadId) return;
    const logins = new Set(ids.map((id) => this.byId.get(lower(id))).filter(Boolean));
    for (const login of logins) await this.arrived(login, String(chatId), String(threadId), reason);
  }

  async arrived(login, chatId, threadId, reason) {
    const { settings } = this.agents.get(login);
    if (!settings.enabled || !core.hasMessage(settings)) return;
    const key = `job:${threadId}:${login}`;
    const job = this.jobs.get(key);
    if (job?.state === "done") return;
    // LiveChat reports one arrival in up to three webhooks: the first starts the clock, a later one may add the reason.
    if (job?.state === "waiting" || job?.state === "login") { if (reason && job.reason !== reason) await this.save(key, { ...job, reason }); return; }
    const widgetHasIt = job?.state === "widget" && this.now() - job.at < WIDGET_CLAIM_MS;
    await this.plan(key, { chatId, threadId, login, reason, state: "waiting", seen: this.now(), refused: 0, tries: 0, looks: 0 }, widgetHasIt ? WIDGET_CLAIM_MS : DELAY_MS);
  }

  // ---- the greeting ----

  async save(key, job) { this.jobs.set(key, job); await this.storage.put(key, job); return job; }
  async drop(key) { this.jobs.delete(key); await this.storage.delete(key); }
  finish(key, job, state = "done") { return this.save(key, { chatId: job.chatId, threadId: job.threadId, login: job.login, seen: job.seen, state }); }
  async plan(key, job, wait) {
    const next = await this.save(key, { ...job, due: this.now() + wait });
    this.wake(key, next);
    await this.setAlarm(next.due + SAFETY_MS);
  }
  wake(key, job) { this.setTimer(() => this.run(key).catch((error) => console.error("greeting", error?.message)), Math.max(0, job.due - this.now())); }
  async setAlarm(at) {
    if (this.alarmAt > this.now() && this.alarmAt <= at) return;
    this.alarmAt = at;
    await this.storage.setAlarm(at);
  }
  // Only for what a restart of this object left behind, and to forget old chats.
  async alarm() {
    this.alarmAt = 0;
    await this.ready();
    for (const [key, job] of [...this.jobs]) {
      if (this.now() - job.seen > KEEP_JOB_MS) await this.drop(key);
      else if (job.state === "waiting" && job.due <= this.now()) this.run(key).catch((error) => console.error("greeting", error?.message));
    }
    if (this.jobs.size) await this.setAlarm(this.now() + ([...this.jobs.values()].some((job) => job.state === "waiting") ? SAFETY_MS : 60 * 60_000));
  }

  async call(token, name, body) {
    const gone = new AbortController();
    const work = this.fetch(this.api + name, { method: "POST", signal: gone.signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => [response, await response.text()]);
    const [response, text] = await new Promise((resolve, reject) => {
      work.then(resolve, reject);
      this.setTimer(() => { reject(new Error("no answer")); gone.abort(); }, REQUEST_TIMEOUT_MS);
    });
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { }
    if (!response.ok || data.error) {
      const error = new Error(data.error?.message || `${name} failed (${response.status})`);
      error.status = data.error?.type === "too_many_requests" ? 429 : response.status;
      throw error;
    }
    return data;
  }

  async run(key) {
    const job = this.jobs.get(key);
    if (this.running.has(key) || job?.state !== "waiting" || job.due > this.now()) return;
    this.running.add(key);
    try { await this.greet(key, job); } finally { this.running.delete(key); }
  }

  async greet(key, first) {
    const { chatId, threadId, login } = first;
    const agent = () => this.agents.get(login);
    const latest = () => this.jobs.get(key) || first;
    if (!agent()?.settings.enabled) return this.drop(key);
    if (this.pauseUntil > this.now()) return this.plan(key, latest(), this.pauseUntil - this.now() + Math.floor(this.random() * 1500));
    const token = await this.tokenOf(login);
    if (!token) return this.waitForLogin(key, latest());
    const myIds = new Set(agent().ids);
    try {
      const chat = await this.call(token, "get_chat", { chat_id: chatId, thread_id: threadId });
      const job = latest();
      const { settings } = agent();
      if (!settings.enabled || core.leftChat(chat, myIds)) return this.drop(key);
      if (chat?.thread?.active === false) return this.finish(key, job);
      if (core.openedByAgent(chat)) {
        await this.finish(key, job);
        return this.log(login, `Skipped ${chatId}: opened by an agent (Blast or by hand). Not greeted, also not if the customer replies.`, "info");
      }
      if (core.threadAnswered(chat, threadId, myIds)) {
        await this.finish(key, job);
        return this.log(login, `Skipped ${chatId}: ${job.tries ? "the greeting is in the chat" : "already greeted or replied to a moment ago"}.`, "info");
      }
      if (!core.customerWrote(chat)) {
        const wait = QUIET_LOOKS_MS[job.looks];
        return wait ? this.plan(key, { ...job, looks: job.looks + 1 }, wait) : this.finish(key, job, "quiet");
      }
      const customer = (chat.users || []).find((user) => user?.type === "customer");
      const status = core.classifyCustomer(customer);
      const arrival = core.classifyArrival(chat, job.reason);
      const own = core.transferReply(settings, arrival.kind);
      const text = own || core.pickMessage(settings, status);
      if (!text) return this.finish(key, job);
      await this.call(token, "send_event", { chat_id: chatId, event: { type: "message", text, visibility: "all", custom_id: core.greetIdFor(threadId, myIds) } });
      await this.finish(key, job);
      const kind = status.isReturning === true ? "returning" : status.isReturning === false ? "new" : "unknown → new";
      const how = arrival.kind ? ` ${arrival.kind === "reassigned" ? "Re-assigned" : "Transferred"} chat${own ? "" : " (normal greeting)"}${arrival.note ? ` [${arrival.note}]` : ""}.` : "";
      const took = ((this.now() - job.seen) / 1000).toFixed(1);
      return this.log(login, `Greeted ${chatId}${customer?.name ? ` (${customer.name})` : ""}: ${kind} customer${status.detail ? `, ${status.detail}` : ""}. Sent by the server after ${took} s.${how}`, "ok");
    } catch (error) {
      const job = latest();
      if (error.status === 429) {
        if (this.pauseUntil <= this.now()) { this.pauseUntil = this.now() + RATE_LIMIT_PAUSE_MS; await this.log(login, `LiveChat is limiting requests. Waiting chats are greeted after a ${RATE_LIMIT_PAUSE_MS / 1000} s pause.`, "warn"); }
        return this.plan(key, job, this.pauseUntil - this.now() + Math.floor(this.random() * 1500));
      }
      if (error.status === 401) {
        if (this.tokens.get(login) !== token) return this.plan(key, job, 0);
        const expired = { ...agent(), expired: true };
        this.agents.set(login, expired);
        await this.storage.put(`agent:${login}`, expired);
        return this.waitForLogin(key, job);
      }
      const tries = job.tries + 1;
      const refused = job.refused + (error.status >= 400 && error.status < 500 ? 1 : 0);
      const giveUp = refused >= MAX_REFUSED || this.now() - job.seen > GIVE_UP_MS;
      if (giveUp) await this.finish(key, job, refused >= MAX_REFUSED ? "done" : "failed");
      else await this.plan(key, { ...job, tries, refused }, Math.min(RETRY_MAX_MS, 1000 * 2 ** (tries - 1)));
      if (giveUp || tries <= 3) await this.log(login, `Greeting ${chatId} failed (${error.message})${giveUp ? " — giving up on this chat." : " — will retry."}`, "err");
    }
  }

  async waitForLogin(key, job) {
    const others = [...this.jobs.values()].some((other) => other.login === job.login && other.state === "login");
    await this.save(key, { ...job, state: "login" });
    if (!others) await this.log(job.login, "LiveChat login expired. Connect LiveChat again: waiting chats are greeted as soon as it is connected.", "warn");
  }

  async health() { await this.ready(); return { lastWebhookSecondsAgo: this.hookAt ? Math.round((this.now() - this.hookAt) / 1000) : null, agents: [...this.agents.values()].filter((agent) => agent.settings.enabled && !agent.expired && this.now() - agent.tokenAt < LOGIN_MS).length }; }
}
