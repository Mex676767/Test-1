// Auto greeting (first response) through the LiveChat Agent API.
//
// Replaces the "LC Auto Greeter" browser extension, which watched the chat list on screen, clicked each new chat
// and typed into the message box. This module never touches LiveChat's screen:
//   - every few seconds it calls list_chats with the agent's own token and keeps the active chats this agent is in;
//   - for a thread nobody has answered yet it calls get_chat, decides new vs returning customer from the customer's
//     data (visit count, the "Is first contact" session field, chat count) and sends the matching greeting with
//     send_event, as the agent.
// Duplicate protection: each greeting carries custom_id "frt-<threadId>"; a thread that already has that event, or
// any message from a human agent, is never greeted. Tabs of one browser also claim a thread in localStorage first.
// Settings (the switch and the messages) are kept on the server per LiveChat login and account (/auto-greet-settings) and
// default to off. The browser keeps no copy: agents work in incognito windows. Only the marks that stop two tabs from
// greeting the same chat, and the log, stay in the browser.
(function (root) {
  "use strict";

  const API = "https://api.livechatinc.com/v3.6/agent/action/";
  const SETTINGS_URL = "/auto-greet-settings";
  // Where settings were kept before they moved to the server: read once to carry them over, then removed.
  const OLD_SETTINGS_KEY = "ca-autogreet-settings";
  // Settings changed on another computer are picked up this often (and whenever the panel is opened).
  const SETTINGS_REFRESH_MS = 5 * 60_000;
  const GREETED_KEY = "ca-autogreet-greeted";
  const CLAIM_PREFIX = "ca-autogreet-claim:";
  const LOG_KEY = "ca-autogreet-log";
  const IDENTITY_KEY = "ca-autogreet-identity";
  const POLL_MS = 1000;
  // LiveChat reloads the widget when a chat opens after the agent had none. A chat that reached the agent (started, or
  // was transferred) less than this long ago has its Send Delay counted from that moment, so the reload time is not
  // added on top of the delay.
  const FRESH_THREAD_MS = 60_000;
  // A chat with nothing from the customer in it yet is re-read on every check for this long (a new chat is often listed
  // a moment before the customer's first message is in it); after that only when the chat list shows a customer event.
  const QUIET_RECHECK_MS = 15_000;
  // Live connection (optional, per agent): LiveChat's RTM websocket pushes "new chat" / "transferred" the moment they
  // happen, so nothing has to be asked every second. It logs in as "away", so this connection never keeps the agent
  // accepting chats, and it is only ever closed, never logged out (logout would log the agent out of LiveChat).
  const RTM_URL = "wss://api.livechatinc.com/v3.6/agent/rtm/ws";
  const LIVE_PUSHES = ["incoming_chat", "chat_transferred", "user_added_to_chat", "incoming_event"];
  // Login messages to try, in order, when LiveChat answers "validation": first asking only for the chat pushes, then
  // with nothing optional at all. Every one logs in as away; there is deliberately none without it.
  const LIVE_LOGINS = [
    (token) => ({ token: `Bearer ${token}`, away: true, pushes: { "3.6": LIVE_PUSHES } }),
    (token) => ({ token: `Bearer ${token}`, away: true }),
  ];
  const LIVE_PING_MS = 15_000;
  // While the live connection is up, the chat list is still checked this often, in case a push was lost.
  // Not more often: LiveChat's request limit is shared by every agent of the account.
  const BACKUP_POLL_MS = 15_000;
  // One live connection per browser and account: the tab holding it refreshes this mark on every check.
  const LIVE_OWNER_KEY = "ca-autogreet-live-owner";
  const LIVE_OWNER_TTL_MS = 8000;
  // LiveChat's own list of disconnect reasons after which reconnecting is right; after any other, it is not retried.
  const LIVE_RECONNECT_REASONS = new Set(["access_token_expired", "connection_timeout", "internal_error", "too_many_unauthorized_connections", "role_permissions_changed"]);
  // The same agent can have the widget open in more than one place (two browsers, desktop app and browser). They do not
  // share storage, and with the live connection they all hear about a chat at the same instant. So each waits a random
  // extra moment, up to this long, and then reads the chat once more: whoever is later sees the other's greeting.
  const SEND_STAGGER_MS = 600;
  // The same agent on two computers (or two browsers): they share nothing, so both could greet. The one that finds a chat
  // already greeted by the other waits this much longer from then on, so the other always goes first.
  const YIELD_MS = 1800;
  const DOUBLE_CHECK_MS = 2000;
  const YIELD_KEY = "ca-autogreet-yield";
  const YIELD_TTL_MS = 2 * 60 * 60_000;
  // LiveChat asked us to slow down (HTTP 429): no calls for this long.
  const RATE_LIMIT_PAUSE_MS = 10_000;
  // How long a "this page is greeting this chat" mark counts. It is renewed at every step of a greeting, so it only runs
  // out when the page that set it is gone: LiveChat reloads the widget often, also in the middle of a greeting.
  const CLAIM_TTL_MS = 8000;
  const GREETED_TTL_MS = 24 * 60 * 60_000;
  // LiveChat refusing a greeting (4xx) is tried this often. No network, no answer or a LiveChat fault is tried longer,
  // after 1, 2, 4 and then every 5 seconds.
  const MAX_SEND_FAILURES = 3;
  const MAX_NETWORK_FAILURES = 12;
  const RETRY_MAX_MS = 5000;
  // A request without an answer counts as failed after this long. Shorter than CLAIM_TTL_MS.
  const REQUEST_TIMEOUT_MS = 7000;
  // Pings are answered, so a live connection this long without a word is dead even if the browser still calls it open.
  const LIVE_SILENCE_MS = 35_000;
  // The same for every agent: the greeting goes out this long after the chat reaches them. Not adjustable.
  // 4 s (1 s, then 2 s until 1 Jan 2027, user's decision): gives LiveChat's own screen time to open the chat before a message lands.
  const SEND_DELAY_MS = 4000;
  // The greeting server (greet-server/) greets by itself when LiveChat tells it about a chat, so a slow computer does not
  // matter. This page is then the safety net: it looks less often, and only greets a chat nobody has greeted after this long.
  const BACKUP_AFTER_MS = 20_000;
  const BACKUP_LIST_MS = 30_000;
  const CLAIM_ASK_AGAIN_MS = 4000;
  const CLAIM_RETRY_MS = 500;
  // Names this browser to the greeting server. Its tabs and reloads share it: between them the mark below decides.
  const BROWSER_KEY = "ca-autogreet-browser";
  const LOG_LIMIT = 60;
  const DEFAULTS = Object.freeze({ enabled: false, messageNew: "", messageReturning: "", delayMs: SEND_DELAY_MS, live: true, replyTransferred: "", replyReassigned: "" });
  const MESSAGE_TYPES = new Set(["message", "file", "rich_message"]);

  const lower = (value) => String(value ?? "").trim().toLowerCase();
  const toMs = (value) => { const time = Date.parse(value || ""); return Number.isFinite(time) ? time : 0; };
  const validAccount = (value) => (/^lc[12]$/.test(String(value || "")) ? String(value) : "");
  const agentTag = (myIds) => {
    const key = [...(myIds || [])].sort()[0] || "";
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i += 1) { hash ^= key.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
    return hash.toString(36);
  };
  const greetIdFor = (threadId, myIds) => `frt-${threadId}-${agentTag(myIds)}`;

  // ---- pure decisions (exported for tests) ----

  function sessionFieldValue(customer, pattern) {
    const fields = Array.isArray(customer?.session_fields) ? customer.session_fields : [];
    for (const field of fields) {
      for (const [key, value] of Object.entries(field || {})) {
        if (pattern.test(key)) return String(value ?? "");
      }
    }
    return null;
  }

  // Same signals the extension read from the details panel, taken from the API instead:
  //   web customers      -> "Returning visitor: X visits"   = statistics.visits_count > 1
  //   Telegram / bot     -> "Is first contact (yes/no)"     = session field
  //   otherwise          -> statistics.chats_count
  function classifyCustomer(customer) {
    const stats = customer?.statistics || {};
    const visits = Number(stats.visits_count || 0);
    if (visits > 1) return { isReturning: true, source: "visits", detail: `${visits} visits` };
    const flag = sessionFieldValue(customer, /first[\s_-]*contact/i);
    const flagValue = lower(flag);
    if (["yes", "no", "true", "false"].includes(flagValue)) {
      const first = flagValue === "yes" || flagValue === "true";
      return { isReturning: !first, source: "first_contact", detail: `first contact: ${flagValue}` };
    }
    const chats = Number(stats.chats_count || 0);
    if (chats > 1) return { isReturning: true, source: "chats", detail: `${chats} chats` };
    if (chats === 1) return { isReturning: false, source: "chats", detail: "1 chat" };
    return { isReturning: null, source: "unknown", detail: "" };
  }

  function pickMessage(settings, status) {
    const forNew = String(settings?.messageNew || "").trim();
    const forReturning = String(settings?.messageReturning || "").trim();
    if (status?.isReturning === true) return forReturning || forNew;
    return forNew || forReturning;
  }

  const isMe = (user, myIds) => user?.type === "agent"
    && (myIds.has(lower(user.id)) || (user.email && myIds.has(lower(user.email))));

  // Only YOUR messages count: a chat transferred to you still gets your greeting even though the previous agent
  // (or a bot) already wrote in it, exactly like the extension, which greeted every chat that newly reached you.
  // A private note, or a whisper while supervising, is not a reply to the customer.
  const writtenByMe = (event, myIds) => MESSAGE_TYPES.has(event?.type) && event?.visibility !== "agents" && myIds.has(lower(event?.author_id));
  // An agent who only supervises a chat is in it too, hidden (visibility "agents"): LiveChat refuses their messages to the
  // customer. It is not their chat until they take it over or it is transferred to them.
  const canWrite = (user) => user?.present !== false && user?.visibility !== "agents";

  // When the chat reached this agent: the last transfer if there was one, otherwise when the thread started.
  // LiveChat keeps the transfer time on the thread (routing.last_transfer_timestamp, in seconds).
  function arrivedAt(thread) {
    const created = toMs(thread?.created_at);
    let transferred = Number(thread?.properties?.routing?.last_transfer_timestamp) || 0;
    if (transferred > 0 && transferred < 1e11) transferred *= 1000;
    return Math.max(created, transferred);
  }

  // Active threads this agent is in where this agent has not written yet.
  // When the chat reached the agent, read from the conversation itself. The chat list does not always carry the
  // transfer time, but the conversation has a system entry ("Transferred", "Assigned") stamped with it. Any system entry
  // counts: at worst a greeting for a chat that was already waiting goes out a little sooner.
  function arrivedAtFromChat(chat) {
    let latest = arrivedAt(chat?.thread);
    for (const event of Array.isArray(chat?.thread?.events) ? chat.thread.events : []) {
      if (event?.type === "system_message") latest = Math.max(latest, toMs(event.created_at));
    }
    return latest;
  }

  // How the chat reached this agent: "" (the customer's chat came straight in), "transferred" (someone moved it here)
  // or "reassigned" (LiveChat moved it by itself, e.g. the previous agent lost connection or went inactive).
  // Read from the last transfer entry in the conversation and, when the live connection reported the transfer, its
  // reason (manual / assigned = a person did it; inactive / unassigned / other = LiveChat did).
  // Wordings that mean LiveChat moved the chat by itself because the previous agent stopped being there.
  const REASSIGN_WORDS = new RegExp([
    "inactiv", "idle", "idling", "time[d]?[ -]?out",
    "no[ -]?(response|reply|answer|activity)", "not respond", "didn'?t (respond|reply|answer)", "did not (respond|reply|answer)",
    "unresponsive", "non[- ]?responsive", "unanswered",
    "away", "afk", "absent", "offline", "off-line", "went off",
    "disconnect", "connection", "lost", "dropped",
    "unavailable", "not available", "unreachable", "not accepting",
    "logged[ -]?(out|off)", "signed[ -]?(out|off)", "log[ -]?out", "sign[ -]?out",
    "automatic", "auto[- ]?(transfer|assign|rout)", "re-?assign", "re-?rout",
  ].join("|"));
  // An entry is about the chat changing hands when it says so (transferred, re-assigned, passed on ...), or when it
  // says "assigned"/"routed" together with one of the wordings above. A plain "chat is idle" or "assigned to X" line
  // on an ordinary chat is not one.
  const MOVE_WORDS = /transfer|re-?assign|re-?rout|passed|moved to|handed|t(ook|aken) over|forward/;
  const isMoveEntry = (text) => MOVE_WORDS.test(text) || (/assign|routed/.test(text) && REASSIGN_WORDS.test(text));
  function classifyArrival(chat, pushReason) {
    let entry = "";
    for (const event of Array.isArray(chat?.thread?.events) ? chat.thread.events : []) {
      if (event?.type !== "system_message") continue;
      const text = lower(`${event.system_message_type || ""} ${event.text || ""}`);
      if (isMoveEntry(text)) entry = text;
    }
    const reason = lower(pushReason);
    const routed = Number(chat?.thread?.properties?.routing?.last_transfer_timestamp) > 0;
    if (!entry && !reason && !routed) return { kind: "", note: "" };
    const note = [reason && `reason: ${reason}`, entry.slice(0, 100)].filter(Boolean).join("; ");
    const byLiveChat = reason ? !["manual", "assigned"].includes(reason) : REASSIGN_WORDS.test(entry);
    return { kind: byLiveChat ? "reassigned" : "transferred", note };
  }

  // The reply set for that kind of arrival; "" means "use the normal greeting".
  function transferReply(settings, kind) {
    if (kind === "transferred") return String(settings?.replyTransferred || "").trim();
    if (kind === "reassigned") return String(settings?.replyReassigned || "").trim();
    return "";
  }

  function pickCandidates(chats, myIds, now) {
    const candidates = [];
    for (const chat of Array.isArray(chats) ? chats : []) {
      const thread = chat?.last_thread_summary;
      if (!chat?.id || !thread?.id || thread.active === false) continue;
      const users = Array.isArray(chat.users) ? chat.users : [];
      const me = users.find((user) => isMe(user, myIds));
      if (!me || !canWrite(me)) continue;
      const customerIds = new Set(users.filter((user) => user?.type === "customer").map((user) => lower(user.id)));
      const fromCustomer = Object.values(chat.last_event_per_type || {}).some((entry) => entry?.thread_id === thread.id
        && entry.event?.type !== "system_message" && customerIds.has(lower(entry.event?.author_id)));
      candidates.push({ chatId: String(chat.id), threadId: String(thread.id), arrivedAt: arrivedAt(thread) || now, fromCustomer });
    }
    return candidates;
  }

  // LiveChat's automatic welcome message is sent under the agent's name when a customer starts a chat. LiveChat marks
  // it (properties.lc2.welcome_message); it is not the agent's reply.
  const isWelcomeMessage = (event) => event?.properties?.lc2?.welcome_message === true;

  // True when this thread already has your greeting or a message you wrote (the automatic welcome message aside).
  function threadAnswered(chat, threadId, myIds) {
    const events = Array.isArray(chat?.thread?.events) ? chat.thread.events : [];
    const greetId = greetIdFor(threadId, myIds);
    return events.some((event) => event?.custom_id === greetId || (writtenByMe(event, myIds) && !isWelcomeMessage(event)));
  }

  // True when an agent started this conversation (Blast reopening a chat, an agent starting one by hand). Checked on
  // real chats: a conversation the customer started always begins with the welcome message or a customer event, and one
  // an agent started begins with an ordinary agent message. Such a chat is never greeted, even if the customer replies.
  function openedByAgent(chat) {
    const first = (Array.isArray(chat?.thread?.events) ? chat.thread.events : []).find((event) => event?.type !== "system_message");
    if (!first || isWelcomeMessage(first)) return false;
    const author = (Array.isArray(chat?.users) ? chat.users : []).find((user) => lower(user?.id) === lower(first.author_id));
    return author?.type === "agent";
  }

  // True when the chat has meanwhile gone from this agent to someone else, or they only supervise it.
  function leftChat(chat, myIds) {
    const me = (Array.isArray(chat?.users) ? chat.users : []).filter((user) => isMe(user, myIds));
    return me.length > 0 && me.every((user) => !canWrite(user));
  }

  // A chat the customer started has something from the customer in it (a message, a file, the pre-chat form). A chat an
  // agent opened (Blast reopening a chat, an agent starting one) has nothing from the customer yet: it is not greeted.
  function customerWrote(chat) {
    const users = Array.isArray(chat?.users) ? chat.users : [];
    const customerIds = new Set(users.filter((user) => user?.type === "customer").map((user) => lower(user.id)));
    const events = Array.isArray(chat?.thread?.events) ? chat.thread.events : [];
    return events.some((event) => event?.type !== "system_message" && customerIds.has(lower(event?.author_id)));
  }

  // First response time counts from the start of the chat, not from the customer's first message: a chat that begins with
  // LiveChat's automatic welcome message was started by the customer and is greeted at once, also before they write.
  function customerStarted(chat) {
    const first = (Array.isArray(chat?.thread?.events) ? chat.thread.events : []).find((event) => event?.type !== "system_message");
    return isWelcomeMessage(first) || customerWrote(chat);
  }

  function normalizeSettings(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    return {
      enabled: value.enabled === true,
      messageNew: typeof value.messageNew === "string" ? value.messageNew : "",
      messageReturning: typeof value.messageReturning === "string" ? value.messageReturning : "",
      replyTransferred: typeof value.replyTransferred === "string" ? value.replyTransferred : "",
      replyReassigned: typeof value.replyReassigned === "string" ? value.replyReassigned : "",
      delayMs: SEND_DELAY_MS,
      live: true,
    };
  }

  const hasMessage = (settings) => [settings.messageNew, settings.messageReturning, settings.replyTransferred, settings.replyReassigned].some((text) => text.trim());

  // ---- runtime ----

  function createAutoGreeter(deps) {
    const fetchImpl = deps.fetch;
    const local = deps.localStorage;
    const session = deps.sessionStorage;
    const now = deps.now || (() => Date.now());
    const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimer(resolve, ms)));
    const random = deps.random || Math.random;
    const accountFromUrl = deps.accountFromUrl || (() => "");
    const tabId = deps.tabId || `tab-${now()}-${Math.floor(random() * 1e9)}`;
    const browserId = (() => {
      try { const known = local.getItem(BROWSER_KEY); if (known) return known; local.setItem(BROWSER_KEY, tabId); } catch (_) { }
      return tabId;
    })();
    const logListeners = new Set();

    let ticking = false;
    let identityRetryAt = 0;
    let identityFailures = 0;
    const identityByToken = new Map();
    const firstSeen = new Map();
    let pauseUntil = 0;
    let lastPollAt = 0;
    const WebSocketImpl = deps.WebSocket;
    const live = { socket: null, token: "", state: "off", stopped: null, retryAt: 0, backoff: 0, login: 0, heardAt: 0 };
    const orgByToken = new Map();
    const orgAsked = new Set();
    const pushWork = new Set();
    const transferReasons = new Map();
    const quiet = new Map();
    const inFlight = new Set();
    const sending = new Set();
    // Chats another page of this browser was seen greeting (the widget reloads often, also in the middle of a send).
    // A greeting found in one of these came from that page, not from another computer.
    const takenOver = new Set();
    // Chats whose customer wrote while this page was reading them: read once more at once, not at the next check.
    const heard = new Set();
    let lastNudgeAt = 0;
    // Chats to look at again at a given time, without waiting for the slow check the live connection allows.
    const again = new Map();
    const settled = new Map();
    // account -> { token, login, settings, at, loadedAt }: what the server said, in this page's memory only.
    const book = new Map();
    const loading = new Map();
    const settingsTrouble = new Map();
    const settingsListeners = new Set();
    let saveQueue = Promise.resolve();
    let savesPending = 0;
    let lastSettingsState = "";
    let slowLoggedAt = 0;
    let activeFilterRefused = false;
    const failures = new Map();
    const warned = new Set();

    const readJson = (storage, key, fallback) => {
      try { const value = JSON.parse(storage.getItem(key) || "null"); return value ?? fallback; } catch (_) { return fallback; }
    };
    const writeJson = (storage, key, value) => { try { storage.setItem(key, JSON.stringify(value)); } catch (_) { } };

    function accountKey() {
      const fromUrl = validAccount(accountFromUrl());
      if (fromUrl) return fromUrl;
      try {
        return validAccount(session.getItem("rc-livechat-account"))
          || validAccount(session.getItem("ca-livechat-selected-account"));
      } catch (_) { return ""; }
    }

    function agentToken(account) {
      try {
        const expiry = Number(session.getItem(`ca-livechat-agent-token-expiry:${account}`) || 0);
        return expiry > now() ? session.getItem(`ca-livechat-agent-token:${account}`) || "" : "";
      } catch (_) { return ""; }
    }

    const getSettings = (account) => normalizeSettings(book.get(account || accountKey())?.settings || DEFAULTS);
    const tellSettings = () => settingsListeners.forEach((fn) => { try { fn(); } catch (_) { } });

    // "no-login" (LiveChat is not connected here), "loading", "error" (being retried) or "ready".
    function settingsState() {
      const account = accountKey();
      const token = account && agentToken(account);
      if (!token) return "no-login";
      if (book.get(account)?.token === token) return "ready";
      return settingsTrouble.get(account)?.token === token ? "error" : "loading";
    }

    async function askSettings(body) {
      const data = await withTimeout(fetchImpl(SETTINGS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then((response) => response.json()));
      if (!data?.ok) throw new Error((typeof data?.error === "string" && data.error) || "the server did not answer");
      return data;
    }

    const oldKeys = (account) => [`${OLD_SETTINGS_KEY}:${account}`, `${OLD_SETTINGS_KEY}:default`];
    const oldSettings = (account) => oldKeys(account).map((key) => normalizeSettings(readJson(local, key, null))).find(hasMessage) || null;
    const dropOldSettings = (account) => oldKeys(account).forEach((key) => { try { local.removeItem(key); } catch (_) { } });

    function loadSettings(account, token) {
      const running = loading.get(account);
      if (running?.token === token) return running.work;
      const work = (async () => {
        try {
          const data = await askSettings({ op: "get", accountKey: account, agentToken: token, serverGreet: true });
          const current = book.get(account);
          const known = current?.token === token ? current : null;
          settingsTrouble.delete(account);
          // A save made meanwhile, or a newer one than this answer knows of, wins.
          if (known && (savesPending || Number(data.at || 0) < known.at)) { known.loadedAt = now(); known.server = data.server || null; return true; }
          const carried = data.stored ? null : oldSettings(account);
          book.set(account, { token, login: String(data.login || ""), settings: carried || normalizeSettings(data.settings), at: Number(data.at || 0), loadedAt: now(), server: data.server || null });
          if (!known) lastPollAt = 0;
          if (data.stored) dropOldSettings(account);
          else if (carried) saveSettings({}, account).then((result) => { if (result.ok) { dropOldSettings(account); log("Your greetings are now kept on the server.", "ok"); } });
          tellSettings();
          tellLog();
          return true;
        } catch (error) {
          const known = book.get(account);
          if (known?.token === token) { known.loadedAt = now(); return true; }
          const count = (settingsTrouble.get(account)?.token === token ? settingsTrouble.get(account).count : 0) + 1;
          const retryMs = Math.min(30_000, 1000 * 2 ** (count - 1));
          settingsTrouble.set(account, { token, count, retryAt: now() + retryMs });
          if (count <= 3 || count % 10 === 0) log(`Could not load your greetings (${error.message}). Retrying in ${Math.round(retryMs / 1000)} s; chats are greeted once they load.`, "err");
          tellSettings();
          return false;
        } finally { if (loading.get(account)?.work === work) loading.delete(account); }
      })();
      loading.set(account, { token, work });
      return work;
    }

    // True when the settings of this login are here. Later refreshes run in the background.
    async function haveSettings(account, token) {
      const known = book.get(account);
      if (known?.token === token) {
        if (now() - known.loadedAt >= SETTINGS_REFRESH_MS) loadSettings(account, token);
        return true;
      }
      const trouble = settingsTrouble.get(account);
      if (trouble?.token === token && now() < trouble.retryAt) return false;
      return loadSettings(account, token);
    }

    // Counts at once on this page; resolves with { ok, error } when the server has it (or has not). What could not be
    // saved is taken back, except switching off: that always holds on this page.
    function saveSettings(patch, forAccount) {
      const account = forAccount || accountKey();
      const token = account && agentToken(account);
      const entry = book.get(account);
      if (!token || entry?.token !== token) return Promise.resolve({ ok: false, error: token ? "Your greetings have not loaded yet." : "Connect LiveChat first." });
      const before = entry.settings;
      entry.settings = normalizeSettings({ ...before, ...patch });
      savesPending += 1;
      tellSettings();
      const work = saveQueue.then(async () => {
        try {
          const data = await askSettings({ op: "put", accountKey: account, agentToken: token, settings: entry.settings, serverGreet: true });
          if (data.server) entry.server = data.server;
          entry.at = Math.max(entry.at, Number(data.at || 0));
          try { deps.channel?.postMessage({ account, login: entry.login, settings: normalizeSettings(data.settings), at: entry.at }); } catch (_) { }
          return { ok: true };
        } catch (error) {
          for (const key of Object.keys(patch)) {
            if (!(key === "enabled" && patch.enabled === false) && entry.settings[key] === patch[key]) entry.settings = { ...entry.settings, [key]: before[key] };
          }
          return { ok: false, error: error.message };
        } finally { savesPending -= 1; tellSettings(); }
      });
      saveQueue = work;
      return work;
    }

    // Saved in another tab of this browser: counts here at once.
    if (deps.channel) deps.channel.onmessage = (event) => {
      const { account, login, settings, at } = event?.data || {};
      const entry = book.get(account);
      if (!entry || !settings || entry.login !== login || savesPending || !(at > entry.at)) return;
      entry.settings = normalizeSettings(settings);
      entry.at = at;
      tellSettings();
    };

    const greetServer = (account) => { const entry = book.get(account || accountKey()); return entry && entry.token === agentToken(account || accountKey()) ? entry.server : null; };
    // True while the greeting server hears from LiveChat: this page then only looks after what it missed.
    const serverGreets = (account) => greetServer(account)?.hooks === true;
    // Asked right before greeting: "go", "done" (nothing left to do) or "wait" (the server has it in hand). No answer = go:
    // the chat is read once more before sending anyway.
    async function askServer(account, token, chatId, threadId) {
      if (!greetServer(account)) return "go";
      const ask = async () => {
        const data = await askSettings({ op: "claim", accountKey: account, agentToken: token, chatId, threadId, by: browserId });
        return data.go ? "go" : data.done ? "done" : "wait";
      };
      // One lost answer says nothing about the server, which may be greeting this very moment: ask once more.
      try { return await ask(); } catch (_) { }
      await sleep(CLAIM_RETRY_MS);
      try { return await ask(); } catch (_) { return "go"; }
    }

    function readLog() { const items = readJson(local, LOG_KEY, []); return Array.isArray(items) ? items : []; }
    // What the panel shows: this page's lines and the greeting server's, newest first.
    function fullLog() {
      const cleared = Number(readJson(local, `${LOG_KEY}-cleared`, 0)) || 0;
      const fromServer = (greetServer()?.log || []).filter((item) => Number(item?.ts) > cleared);
      return [...readLog(), ...fromServer].sort((a, b) => b.ts - a.ts);
    }
    function log(msg, type = "") {
      const items = readLog();
      items.unshift({ ts: now(), msg: String(msg), type });
      if (items.length > LOG_LIMIT) items.length = LOG_LIMIT;
      writeJson(local, LOG_KEY, items);
      tellLog();
    }
    const tellLog = () => logListeners.forEach((fn) => { try { fn(fullLog()); } catch (_) { } });
    function warnOnce(key, msg) { if (warned.has(key)) return; warned.add(key); log(msg, "warn"); }

    function greetedMap() {
      const map = readJson(local, GREETED_KEY, {});
      return map && typeof map === "object" ? map : {};
    }
    const isGreeted = (threadId) => Boolean(greetedMap()[threadId]);
    function markGreeted(threadId) {
      const map = greetedMap();
      const cutoff = now() - GREETED_TTL_MS;
      for (const [key, at] of Object.entries(map)) if (!(at > cutoff)) delete map[key];
      map[threadId] = now();
      writeJson(local, GREETED_KEY, map);
    }

    function claim(threadId) {
      const key = CLAIM_PREFIX + threadId;
      const current = readJson(local, key, null);
      if (current && current.owner !== tabId) takenOver.add(threadId);
      if (current && current.owner !== tabId && now() - Number(current.at || 0) < CLAIM_TTL_MS) return false;
      writeJson(local, key, { owner: tabId, at: now() });
      return readJson(local, key, null)?.owner === tabId;
    }
    const stillClaimed = (threadId) => readJson(local, CLAIM_PREFIX + threadId, null)?.owner === tabId;
    // A greeting of mine that no tab of this browser sent: the widget is open on another computer or browser too.
    function noticeOtherDevice(chat, threadId, ids) {
      if (isGreeted(threadId) || failures.has(threadId) || takenOver.has(threadId)) return;
      const greetId = greetIdFor(threadId, ids);
      if ((chat?.thread?.events || []).some((event) => event?.custom_id === greetId)) writeJson(local, YIELD_KEY, now());
    }
    // Both may have sent at the same instant. Looked at once, a moment after greeting: the later of the two waits from now on.
    function checkDouble(token, chatId, threadId, ids, eventId) {
      if (!eventId || now() - Number(readJson(local, YIELD_KEY, 0)) < YIELD_TTL_MS) return;
      setTimer(() => {
        api(token, "get_chat", { chat_id: chatId, thread_id: threadId }).then((chat) => {
          const greetId = greetIdFor(threadId, ids);
          const greetings = (chat?.thread?.events || []).filter((event) => event?.custom_id === greetId);
          if (greetings.length > 1 && greetings[0].id !== eventId) writeJson(local, YIELD_KEY, now());
        }).catch(() => { });
      }, DOUBLE_CHECK_MS);
    }
    // Renews the mark; false when another page has taken the chat over meanwhile.
    function keepClaim(threadId) {
      if (!stillClaimed(threadId)) return false;
      writeJson(local, CLAIM_PREFIX + threadId, { owner: tabId, at: now() });
      return true;
    }
    function release(threadId) {
      try { if (stillClaimed(threadId)) local.removeItem(CLAIM_PREFIX + threadId); } catch (_) { }
    }

    // One hanging request must not hold up a chat, or every check after it.
    function withTimeout(work) {
      return new Promise((resolve, reject) => {
        work.then(resolve, reject);
        setTimer(() => reject(new Error("no answer")), REQUEST_TIMEOUT_MS);
      });
    }

    async function api(token, name, body) {
      const [response, text] = await withTimeout(fetchImpl(API + name, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then(async (answer) => [answer, await answer.text()]));
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (_) { }
      if (!response.ok || data.error) {
        const error = new Error(data.error?.message || (typeof data.error === "string" ? data.error : "") || `${name} failed (${response.status})`);
        // LiveChat support says 429, the docs only give the error's name: either one counts.
        error.status = data.error?.type === "too_many_requests" ? 429 : response.status;
        throw error;
      }
      return data;
    }

    async function myIds(account, token) {
      if (identityByToken.has(token)) return identityByToken.get(token);
      const cached = readJson(session, `${IDENTITY_KEY}:${account}`, null);
      if (cached?.token === token && Array.isArray(cached.ids) && cached.ids.some((id) => String(id).includes("@"))) {
        if (cached.org) orgByToken.set(token, String(cached.org));
        const ids = new Set(cached.ids);
        identityByToken.set(token, ids);
        return ids;
      }
      if (now() < identityRetryAt) return null;
      try {
        const data = await withTimeout(fetchImpl("/livechat-agent-identity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountKey: account, agentToken: token }),
        }).then((response) => response.json()));
        const ids = [data?.login, data?.email].map(lower).filter(Boolean);
        if (!data?.ok || !ids.length) throw new Error(data?.error || "unknown agent");
        // LiveChat lists the agents of a chat by email: without it no chat would ever match, so ask again instead.
        if (!ids.some((id) => id.includes("@"))) throw new Error("LiveChat did not give your email");
        const set = new Set(ids);
        identityByToken.set(token, set);
        const org = String(data.organizationId || "");
        if (org) orgByToken.set(token, org);
        writeJson(session, `${IDENTITY_KEY}:${account}`, { token, ids, ...(org ? { org } : {}) });
        identityFailures = 0;
        return set;
      } catch (error) {
        identityFailures += 1;
        const retryMs = Math.min(30_000, 1000 * 2 ** identityFailures);
        identityRetryAt = now() + retryMs;
        // Chats are not greeted meanwhile, so the first retries come quickly. Logged for the first ones and then now and again.
        if (identityFailures <= 3 || identityFailures % 10 === 0) log(`Could not identify your LiveChat agent (${error.message}). Retrying in ${Math.round(retryMs / 1000)} s; chats are greeted once it works.`, "err");
        return null;
      }
    }

    // LiveChat asked us to slow down: say so, or a late greeting has no explanation in the log.
    function slowDown() {
      pauseUntil = now() + RATE_LIMIT_PAUSE_MS;
      if (now() - slowLoggedAt < 60_000) return;
      slowLoggedAt = now();
      log(`LiveChat is limiting requests. Waiting chats are greeted after a ${RATE_LIMIT_PAUSE_MS / 1000} s pause.`, "warn");
    }

    // Only chats that are open now. Without the "active" filter LiveChat lists closed chats too, page after page: three
    // requests for every check instead of one, enough to run into its request limit on a busy day.
    async function listActiveChats(token) {
      if (!activeFilterRefused) {
        try { return await listChats(token, { active: true, include_chats_without_threads: false }); } catch (error) {
          if (error.status !== 400) throw error;
          activeFilterRefused = true;
          log(`LiveChat refused the open-chats filter (${error.message}). Listing all chats instead.`, "warn");
        }
      }
      return listChats(token, { include_chats_without_threads: false });
    }

    async function listChats(token, filters) {
      const chats = [];
      let pageId = "";
      for (let page = 0; page < 3; page += 1) {
        const data = await api(token, "list_chats", pageId
          ? { page_id: pageId }
          : { filters, limit: 100, sort_order: "desc" });
        chats.push(...(Array.isArray(data.chats_summary) ? data.chats_summary : []));
        pageId = data.next_page_id || "";
        if (!pageId) break;
      }
      return chats;
    }

    // The chat is read the moment it is first seen (seenAt); that read gives the real arrival time, the delay is counted
    // from it, and the send goes out when it ends.
    async function greet(candidate, token, myIds, seenAt) {
      const { chatId, threadId } = candidate;
      if (inFlight.has(threadId)) return "in-flight";
      // The page that marked it may have been reloaded: look again at the next second, not at the next slow check.
      if (!claim(threadId)) { again.set(threadId, now() + POLL_MS); return "claimed-elsewhere"; }
      inFlight.add(threadId);
      const account = accountKey();
      const mayGreet = async () => {
        const answer = await askServer(account, token, chatId, threadId);
        if (answer === "done") settled.set(threadId, "server");
        if (answer === "wait") again.set(threadId, now() + CLAIM_ASK_AGAIN_MS);
        return answer === "go";
      };
      try {
        const backup = serverGreets(account);
        if (backup && !(await mayGreet())) return "server";
        const pause = sleep(50 + Math.floor(random() * 100));
        let chat;
        try { chat = await api(token, "get_chat", { chat_id: chatId, thread_id: threadId }); } finally { await pause; }
        if (!keepClaim(threadId)) return "claimed-elsewhere";
        if (!customerStarted(chat) && heard.delete(threadId)) chat = await api(token, "get_chat", { chat_id: chatId, thread_id: threadId });
        if (chat?.thread?.active === false) { settled.set(threadId, "closed"); return "closed"; }
        // Looked at once more: it may have become this agent's while it was being read.
        if (leftChat(chat, myIds)) { again.set(threadId, now() + POLL_MS); return "left"; }
        if (openedByAgent(chat)) {
          settled.set(threadId, "opened-by-agent");
          log(`Skipped ${chatId}: opened by an agent (Blast or by hand). Not greeted, also not if the customer replies.`, "info");
          return "opened-by-agent";
        }
        if (threadAnswered(chat, threadId, myIds)) {
          noticeOtherDevice(chat, threadId, myIds);
          settled.set(threadId, "answered");
          log(`Skipped ${chatId}: you already replied in this chat.`, "info");
          return "answered";
        }
        if (!customerStarted(chat)) {
          // Not final: the customer's first message may simply not be in yet. tick() decides when to look again.
          // Right after the chat started that is every second: the message may have come in during this very read.
          if (!quiet.has(threadId)) quiet.set(threadId, now());
          if (now() - quiet.get(threadId) <= QUIET_RECHECK_MS) again.set(threadId, now() + POLL_MS);
          return "agent-opened";
        }
        const settings = getSettings();
        if (!settings.enabled) return "disabled";
        const customer = (Array.isArray(chat?.users) ? chat.users : []).find((user) => user?.type === "customer");
        const status = classifyCustomer(customer);
        const arrival = classifyArrival(chat, transferReasons.get(threadId));
        const text = transferReply(settings, arrival.kind) || pickMessage(settings, status);
        if (!text) { settled.set(threadId, "no-message"); return "no-message"; }
        const time = now();
        const arrived = Math.max(candidate.arrivedAt, arrivedAtFromChat(chat));
        const fresh = arrived <= time && time - arrived <= FRESH_THREAD_MS;
        const wait = (fresh ? arrived : seenAt) + settings.delayMs - time;
        if (wait > 0) {
          await sleep(wait);
          if (!getSettings().enabled) return "disabled";
        }
        const yielding = now() - Number(readJson(local, YIELD_KEY, 0)) < YIELD_TTL_MS;
        const stagger = Math.floor(random() * SEND_STAGGER_MS) + (yielding ? YIELD_MS : 0);
        if (stagger > 0) await sleep(stagger);
        if (!keepClaim(threadId)) return "claimed-elsewhere";
        if (!backup && !(await mayGreet())) return "server";
        const latest = await api(token, "get_chat", { chat_id: chatId, thread_id: threadId });
        if (latest?.thread?.active === false) { settled.set(threadId, "closed"); return "closed"; }
        if (leftChat(latest, myIds)) { again.set(threadId, now() + POLL_MS); return "left"; }
        if (threadAnswered(latest, threadId, myIds)) {
          noticeOtherDevice(latest, threadId, myIds);
          settled.set(threadId, "answered");
          log(`Skipped ${chatId}: already greeted or replied to a moment ago.`, "info");
          return "answered";
        }
        if (!keepClaim(threadId)) return "claimed-elsewhere";
        sending.add(threadId);
        const sent = await api(token, "send_event", {
          chat_id: chatId,
          event: { type: "message", text, visibility: "all", custom_id: greetIdFor(threadId, myIds) },
        });
        markGreeted(threadId);
        checkDouble(token, chatId, threadId, myIds, sent.event_id);
        settled.set(threadId, "greeted");
        const kind = status.isReturning === true ? "returning" : status.isReturning === false ? "new" : "unknown → new";
        const name = customer?.name ? ` (${customer.name})` : "";
        const how = arrival.kind ? ` ${arrival.kind === "reassigned" ? "Re-assigned" : "Transferred"} chat${transferReply(settings, arrival.kind) ? "" : " (normal greeting)"}${arrival.note ? ` [${arrival.note}]` : ""}.` : "";
        log(`Greeted ${chatId}${name}: ${kind} customer${status.detail ? `, ${status.detail}` : ""}.${how}`, "ok");
        return "greeted";
      } catch (error) {
        if (error.status === 429) { slowDown(); again.set(threadId, pauseUntil); return "rate-limited"; }
        if (error.status === 401) {
          again.set(threadId, now() + RETRY_MAX_MS);
          warnOnce(`greet-401:${token.slice(-8)}`, "LiveChat login expired. Connect LiveChat again: waiting chats are greeted as soon as it is connected.");
          return "login-expired";
        }
        const count = (failures.get(threadId) || 0) + 1;
        failures.set(threadId, count);
        const refused = error.status >= 400 && error.status < 500;
        const giveUp = count >= (refused ? MAX_SEND_FAILURES : MAX_NETWORK_FAILURES);
        if (giveUp) settled.set(threadId, "failed"); else again.set(threadId, now() + Math.min(RETRY_MAX_MS, 1000 * 2 ** (count - 1)));
        if (giveUp || count <= MAX_SEND_FAILURES) log(`Greeting ${chatId} failed (${error.message})${giveUp ? " — giving up on this chat." : " — will retry."}`, "err");
        return "failed";
      } finally {
        inFlight.delete(threadId);
        heard.delete(threadId);
        sending.delete(threadId);
        release(threadId);
      }
    }

    // ---- live connection ----

    const liveOwnerKey = (account) => `${LIVE_OWNER_KEY}:${account}`;
    const liveSend = (socket, action, payload) => { try { socket.send(JSON.stringify({ action, payload })); } catch (_) { } };

    function closeLive() {
      const socket = live.socket;
      live.socket = null;
      live.state = "off";
      if (socket) { try { socket.close(); } catch (_) { } }
    }

    // Not retried for this login: the regular check carries on alone.
    function stopLive(reason) {
      const token = live.token;
      closeLive();
      live.stopped = { token };
      lastPollAt = 0;
      log(`Live connection unavailable (${reason}). Using the regular check every second instead.`, "warn");
    }

    function dropLive(why = "") {
      const wasLive = live.state === "live";
      closeLive();
      live.backoff = Math.min(60_000, live.backoff ? live.backoff * 2 : 2000);
      live.retryAt = now() + live.backoff;
      lastPollAt = 0;
      const detail = why ? ` (${why})` : "";
      const retry = `retrying in ${Math.round(live.backoff / 1000)} s`;
      if (wasLive) log(`Live connection lost${detail}. Checking every second until it is back; ${retry}.`, "warn");
      else log(`Live connection could not be opened${detail}; ${retry}. Checking every second meanwhile.`, "warn");
    }

    // A chat a push says has just reached this agent: greeted exactly like one found in the chat list.
    function fromPush(chatId, threadId, token, ids) {
      const id = String(threadId || "");
      if (!chatId || !id || !getSettings().enabled) return;
      if (settled.has(id) || isGreeted(id) || inFlight.has(id)) return;
      const time = now();
      if (!firstSeen.has(id)) firstSeen.set(id, time);
      if (time < pauseUntil) { again.set(id, pauseUntil); return; }
      again.delete(id);
      const work = greet({ chatId: String(chatId), threadId: id, arrivedAt: time, fromCustomer: true }, token, ids, firstSeen.get(id))
        .catch(() => "failed")
        .finally(() => pushWork.delete(work));
      pushWork.add(work);
    }

    function onLiveMessage(message, socket, token, ids) {
      const payload = message?.payload || {};
      if (message?.type === "response" && message.action === "login") {
        if (message.success === false || payload.error) {
          const why = [payload.error?.type || "unknown", payload.error?.message].filter(Boolean).join(": ");
          if (payload.error?.type === "validation" && live.login < LIVE_LOGINS.length - 1) {
            live.login += 1;
            closeLive();
            live.retryAt = 0;
            lastPollAt = 0;
            log(`Live connection: LiveChat refused the login (${why}). Trying a simpler one.`, "info");
            return;
          }
          stopLive(`login refused: ${why}`);
          return;
        }
        live.state = "live";
        live.backoff = 0;
        lastPollAt = 0;
        log("Live connection on: new chats are greeted the moment LiveChat reports them.", "ok");
        const ping = () => setTimer(() => { if (live.socket !== socket) return; liveSend(socket, "ping", {}); ping(); }, LIVE_PING_MS);
        ping();
        return;
      }
      if (message?.type !== "push") return;
      const mine = (id) => ids.has(lower(id));
      switch (message.action) {
        case "agent_disconnected":
          if (LIVE_RECONNECT_REASONS.has(payload.reason)) dropLive(`LiveChat: ${payload.reason}`); else stopLive(String(payload.reason || "disconnected"));
          break;
        case "incoming_chat": {
          // A chat that arrives because it was moved from another agent or group says so here.
          const from = payload.transferred_from;
          const threadKey = String(payload.chat?.thread?.id || "");
          if (threadKey && !transferReasons.has(threadKey) && ((from?.agent_ids || []).length || (from?.group_ids || []).length)) transferReasons.set(threadKey, "manual");
          const users = Array.isArray(payload.chat?.users) ? payload.chat.users : [];
          if (users.some((user) => isMe(user, ids) && user.present !== false)) fromPush(payload.chat.id, payload.chat.thread?.id, token, ids);
          break;
        }
        case "chat_transferred":
          if (payload.thread_id) {
            transferReasons.set(String(payload.thread_id), String(payload.reason || "manual"));
            if (transferReasons.size > 500) transferReasons.delete(transferReasons.keys().next().value);
          }
          if ((payload.transferred_to?.agent_ids || []).some(mine)) fromPush(payload.chat_id, payload.thread_id, token, ids);
          break;
        case "user_added_to_chat":
          if (isMe(payload.user, ids)) fromPush(payload.chat_id, payload.thread_id, token, ids);
          break;
        case "incoming_event":
          // Only for a chat that was waiting for the customer's first message, or is being read for the first time now.
          if (inFlight.has(String(payload.thread_id || "")) && !mine(payload.event?.author_id)) heard.add(String(payload.thread_id));
          if (quiet.has(String(payload.thread_id || "")) && !mine(payload.event?.author_id)) fromPush(payload.chat_id, payload.thread_id, token, ids);
          break;
        default:
      }
    }

    function openLive(token, org, ids) {
      let socket;
      try { socket = new WebSocketImpl(`${RTM_URL}?organization_id=${encodeURIComponent(org)}`); } catch (error) { live.token = token; stopLive(error.message); return; }
      live.socket = socket;
      live.token = token;
      live.state = "connecting";
      live.heardAt = now();
      const current = () => live.socket === socket;
      socket.onopen = () => {
        if (!current()) return;
        liveSend(socket, "login", LIVE_LOGINS[live.login](token));
      };
      socket.onmessage = (event) => {
        if (!current()) return;
        live.heardAt = now();
        let message;
        try { message = JSON.parse(event.data); } catch (_) { return; }
        try { onLiveMessage(message, socket, token, ids); } catch (error) { log(`Live connection error: ${error.message}`, "err"); }
      };
      socket.onclose = (event) => {
        if (!current()) return;
        const code = event?.code ? `closed, code ${event.code}` : "closed";
        dropLive(event?.reason ? `${code}: ${event.reason}` : code);
      };
      socket.onerror = () => { };
    }

    function askOrg(account, token) {
      if (orgAsked.has(token)) return;
      orgAsked.add(token);
      withTimeout(fetchImpl("/livechat-agent-identity", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountKey: account, agentToken: token }) })
        .then((response) => response.json()))
        .then((data) => {
          if (data?.organizationId) orgByToken.set(token, String(data.organizationId));
          else { live.token = token; stopLive("LiveChat did not give the organisation id"); }
        })
        .catch(() => { orgAsked.delete(token); });
    }

    // Opens, keeps or closes the live connection; true while pushes are arriving (here or in another tab of this browser).
    function keepLive(settings, account, token, ids) {
      if (serverGreets(account)) { closeLive(); return true; }
      if (!settings.live || !WebSocketImpl) { closeLive(); return false; }
      const record = readJson(local, liveOwnerKey(account), null);
      if (record && record.owner !== tabId && now() - Number(record.at || 0) < LIVE_OWNER_TTL_MS) { closeLive(); return record.live === true; }
      if (live.socket && live.token !== token) closeLive();
      if (live.socket && now() - live.heardAt > LIVE_SILENCE_MS) dropLive("LiveChat stopped answering");
      if (!live.socket && live.stopped?.token !== token && now() >= live.retryAt) {
        const org = orgByToken.get(token);
        if (org) openLive(token, org, ids); else askOrg(account, token);
      }
      writeJson(local, liveOwnerKey(account), { owner: tabId, at: now(), live: live.state === "live" });
      return live.state === "live";
    }

    // Resolves with the result of every greeting this check started. The next check does not wait for them.
    async function tick() {
      if (ticking) return [];
      ticking = true;
      try {
        if (now() < pauseUntil) return [];
        const account = accountKey();
        const token = account && agentToken(account);
        if (!token) closeLive();
        if (!token) { warnOnce(`token:${account}`, "LiveChat is not connected in this widget. Connect LiveChat to load your greetings and start auto greeting."); return []; }
        warned.delete(`token:${account}`);
        if (!(await haveSettings(account, token))) return [];
        const settings = getSettings(account);
        if (!settings.enabled || !hasMessage(settings)) { closeLive(); return []; }
        const ids = await myIds(account, token);
        if (!ids) return [];
        const due = [...again].filter(([, when]) => when <= now()).map(([id]) => id);
        if (keepLive(settings, account, token, ids) && !due.length && now() - lastPollAt < (serverGreets(account) ? BACKUP_LIST_MS : BACKUP_POLL_MS)) return [];
        lastPollAt = now();
        let chats;
        try {
          chats = await listActiveChats(token);
        } catch (error) {
          lastPollAt = 0;
          if (error.status === 429) slowDown();
          else if (error.status === 401) warnOnce("list-401", "LiveChat login expired. Connect LiveChat again to keep auto greeting.");
          else warnOnce(`list:${error.message}`, `Could not list chats (${error.message}).`);
          return [];
        }
        for (const key of [...warned]) if (key.startsWith("list")) warned.delete(key);
        due.forEach((id) => again.delete(id));
        const time = now();
        const started = [];
        for (const candidate of pickCandidates(chats, ids, time)) {
          const id = candidate.threadId;
          if (settled.has(id) || isGreeted(id) || inFlight.has(id) || (failures.has(id) && again.get(id) > time)) continue;
          if (quiet.has(id) && !candidate.fromCustomer && time - quiet.get(id) > QUIET_RECHECK_MS) {
            if (quiet.get(id) > 0) {
              quiet.set(id, -1);
              log(`Waiting on ${candidate.chatId}: nothing from the customer yet (opened by an agent). It is greeted if the customer writes first.`, "info");
            }
            continue;
          }
          if (!firstSeen.has(id)) firstSeen.set(id, time);
          // Still the server's to greet. By this page's own clock when the computer's clock is off.
          const waited = Math.max(time - firstSeen.get(id), Math.min(time - candidate.arrivedAt, FRESH_THREAD_MS));
          if (serverGreets(account) && waited < BACKUP_AFTER_MS) { again.set(id, now() + BACKUP_AFTER_MS - Math.max(0, waited)); continue; }
          started.push(greet(candidate, token, ids, firstSeen.get(id)));
        }
        if (quiet.size > 500) {
          for (const key of [...quiet.keys()].slice(0, quiet.size - 500)) quiet.delete(key);
        }
        if (firstSeen.size > 500) {
          for (const key of [...firstSeen.keys()].slice(0, firstSeen.size - 500)) firstSeen.delete(key);
        }
        return Promise.all(started);
      } finally {
        ticking = false;
        const state = settingsState();
        if (state !== lastSettingsState) { lastSettingsState = state; tellSettings(); }
      }
    }

    return {
      tick,
      // The agent opened a chat: check the chat list now, also while the live connection is on (a push can be lost).
      // At most once a second.
      nudge() {
        if (!serverGreets() && now() - lastNudgeAt >= POLL_MS) { lastNudgeAt = now(); lastPollAt = 0; }
        return tick();
      },
      liveState: () => live.state,
      // True when a check could run right now (LiveChat connected in this widget).
      ready() { const account = accountKey(); return Boolean(account && agentToken(account)); },
      settingsState,
      refreshSettings() { const account = accountKey(); const token = account && agentToken(account); return token ? loadSettings(account, token) : Promise.resolve(false); },
      onSettings(fn) { settingsListeners.add(fn); return () => settingsListeners.delete(fn); },
      // The page is going away (LiveChat reloads the widget often): close the connection and give up the "one
      // connection per browser" mark at once, so the reloaded widget can connect immediately instead of waiting for
      // the mark to expire. The same for chats it was about to greet, so the reloaded widget greets them; one whose
      // message is already on its way keeps its mark until it expires, so it is not greeted twice.
      shutdown() {
        closeLive();
        for (const threadId of inFlight) if (!sending.has(threadId)) release(threadId);
        try {
          const account = accountKey();
          if (account && readJson(local, liveOwnerKey(account), null)?.owner === tabId) local.removeItem(liveOwnerKey(account));
        } catch (_) { }
      },
      // Resolves when every greeting started by a push has finished (tests).
      pushesDone: () => Promise.all([...pushWork]),
      getSettings,
      saveSettings,
      readLog,
      fullLog,
      serverGreets: () => serverGreets(),
      clearLog() { writeJson(local, LOG_KEY, []); writeJson(local, `${LOG_KEY}-cleared`, now()); tellLog(); },
      onLog(fn) { logListeners.add(fn); return () => logListeners.delete(fn); },
      log,
      accountKey,
    };
  }

  // One-shot timers that keep time on a hidden page: they run in a Web Worker, falling back to setTimeout.
  function createWorkerTimer() {
    const plain = (fn, ms) => setTimeout(fn, Math.max(0, ms));
    try {
      const code = "onmessage=function(e){var d=e.data;setTimeout(function(){postMessage(d.id)},d.ms)}";
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })));
      const pending = new Map();
      let nextId = 0;
      let broken = false;
      worker.onmessage = (event) => { const entry = pending.get(event.data); pending.delete(event.data); entry?.fn(); };
      worker.onerror = () => {
        broken = true;
        const entries = [...pending.values()];
        pending.clear();
        entries.forEach((entry) => plain(entry.fn, entry.at - Date.now()));
      };
      return (fn, ms) => {
        const wait = Math.max(0, Number(ms) || 0);
        if (broken) { plain(fn, wait); return; }
        nextId += 1;
        pending.set(nextId, { fn, at: Date.now() + wait });
        worker.postMessage({ id: nextId, ms: wait });
      };
    } catch (_) { return plain; }
  }

  // Timers on a hidden page are throttled hard by the browser; a Web Worker's are not (the extension learned this).
  function startTicker(fn, ms) {
    try {
      const code = `setInterval(function(){postMessage(0)}, ${Number(ms)});`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })));
      worker.onmessage = () => fn();
      worker.onerror = () => { worker.terminate(); setInterval(fn, ms); };
      return;
    } catch (_) { }
    setInterval(fn, ms);
  }

  // ---- panel (same layout as the LC Auto Greeter extension popup), opened from a top-bar button beside the bell ----

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const LOG_TIME = (ts) => { try { return new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); } catch (_) { return ""; } };

  const STATE_TEXT = {
    "no-login": "Connect LiveChat first: your saved greetings then load by themselves",
    loading: "Loading your saved greetings…",
    error: "Could not load your saved greetings. Trying again…",
  };

  function settingsCardHtml(greeter) {
    const settings = greeter.getSettings();
    return `
      <div class="ag-pop" id="autoGreetCard" role="dialog" aria-label="Auto greeting">
        <div class="ag-hdr">
          <div class="ag-dot" id="agDot"></div>
          <div class="ag-hdr-title">LC Auto <span>Greeter</span></div>
          <div class="ag-badge" id="agBadge">OFF</div>
          <button type="button" class="ag-close" id="autoGreetClose" aria-label="Close">✕</button>
        </div>
        <div class="ag-body">
          <label class="ag-toggle-card" id="agToggleCard">
            <div class="ag-toggle-info">
              <div class="ag-toggle-title">Auto Greet</div>
              <div class="ag-toggle-sub" id="agToggleSub"></div>
            </div>
            <span class="ag-switch"><input type="checkbox" id="autoGreetEnabled"${settings.enabled ? " checked" : ""}><span class="ag-track"></span></span>
          </label>

          <div>
            <div class="ag-lbl">Greeting <span class="ag-tag new">New customer</span></div>
            <div class="ag-msg-wrap new-wrap">
              <textarea class="ag-msg-input" id="autoGreetNew" placeholder="e.g. Hi Boss, Welcome to Priority support! I'm Maxine here to assist you!">${escapeHtml(settings.messageNew)}</textarea>
              <div class="ag-char-bar"><span><span id="agCountNew">${settings.messageNew.length}</span> characters</span><button type="button" class="ag-save-inline" id="agSaveNew">Save</button></div>
            </div>
          </div>

          <div>
            <div class="ag-lbl">Greeting <span class="ag-tag ret">Returning customer</span></div>
            <div class="ag-msg-wrap">
              <textarea class="ag-msg-input" id="autoGreetReturning" placeholder="e.g. Hi Boss, Welcome back to our Priority support! I'm Maxine here to assist you!">${escapeHtml(settings.messageReturning)}</textarea>
              <div class="ag-char-bar"><span><span id="agCountReturning">${settings.messageReturning.length}</span> characters</span><button type="button" class="ag-save-inline" id="agSaveReturning">Save</button></div>
            </div>
          </div>

          <div>
            <div class="ag-lbl">Reply <span class="ag-tag ret">Chat transferred to you</span></div>
            <div class="ag-msg-wrap">
              <textarea class="ag-msg-input" id="autoGreetReplyTransferred" placeholder="e.g. Hi boss, my colleague has just transferred your chat to me, I'll be with you shortly">${escapeHtml(settings.replyTransferred)}</textarea>
              <div class="ag-char-bar"><span>Empty = your normal greeting</span><button type="button" class="ag-save-inline" id="agSaveTransferred">Save</button></div>
            </div>
          </div>

          <div>
            <div class="ag-lbl">Reply <span class="ag-tag ret">Chat re-assigned to you (inactivity)</span></div>
            <div class="ag-msg-wrap">
              <textarea class="ag-msg-input" id="autoGreetReplyReassigned" placeholder="e.g. Your chat has been transferred to me due to a connection issue. I'll be with you in a sec ya boss">${escapeHtml(settings.replyReassigned)}</textarea>
              <div class="ag-char-bar"><span>Empty = your normal greeting</span><button type="button" class="ag-save-inline" id="agSaveReassigned">Save</button></div>
            </div>
          </div>

          <div>
            <div class="ag-lbl">Send Delay</div>
            <div class="ag-delay-card">
              <div class="ag-delay-top"><label>Sent after the chat reaches you (same for everyone)</label><span class="ag-dval">${(SEND_DELAY_MS / 1000).toFixed(1)}s</span></div>
            </div>
          </div>

          <div class="ag-status-card">
            <span class="ag-status-icon">📋</span>
            <div class="ag-status-body">
              <div class="ag-status-line off" id="autoGreetStatus"></div>
              <div class="ag-log-list" id="autoGreetLogList"></div>
            </div>
          </div>
          <div class="ag-center"><button type="button" class="ag-save-inline ag-dim" id="autoGreetClearLog">Clear log history</button></div>
        </div>
      </div>`;
  }

  function bindSettingsCard(greeter, container, onChange) {
    const card = container?.querySelector?.("#autoGreetCard");
    if (!card) return;
    const $ = (id) => card.querySelector(`#${id}`);
    const enabled = $("autoGreetEnabled");
    const newText = $("autoGreetNew");
    const returningText = $("autoGreetReturning");
    const status = $("autoGreetStatus");
    let statusTimer = 0;
    // Text the agent is typing is never replaced by what the server says.
    const fields = new Map();
    const paintFields = (settings, ready) => {
      for (const [field, { key, button, dirty }] of fields) {
        if (!dirty && field.value !== settings[key]) field.value = settings[key];
        field.disabled = !ready;
        button.disabled = !ready;
      }
      $("agCountNew").textContent = String(newText.value.length);
      $("agCountReturning").textContent = String(returningText.value.length);
    };

    const paint = () => {
      const settings = greeter.getSettings();
      const state = greeter.settingsState();
      const ready = state === "ready";
      const on = ready && settings.enabled;
      const byServer = on && greeter.serverGreets?.();
      enabled.disabled = !ready;
      paintFields(settings, ready);
      enabled.checked = on;
      $("agDot").classList.toggle("on", on);
      $("agBadge").classList.toggle("on", on);
      $("agBadge").textContent = on ? "ON" : "OFF";
      $("agToggleCard").classList.toggle("on", on);
      $("agToggleSub").textContent = ready ? (byServer ? "Sent by the server, also when this computer is slow" : on ? "Watching for new chats on LiveChat…" : "Enable to auto-send greeting on new chats") : STATE_TEXT[state];
      if (!statusTimer) {
        status.textContent = ready ? (byServer ? "The server is greeting your new chats" : on ? "Watching for new chats…" : "Off — toggle to activate") : STATE_TEXT[state];
        status.className = `ag-status-line ${on ? "on" : "off"}`;
      }
    };
    const flash = (text) => {
      status.textContent = text;
      status.className = "ag-status-line on";
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { statusTimer = 0; paint(); }, 4000);
    };
    const renderLog = (items) => {
      $("autoGreetLogList").innerHTML = items.slice(0, 40)
        .map((item) => `<div class="ag-log-item ${escapeHtml(item.type)}">${escapeHtml(LOG_TIME(item.ts))} ${escapeHtml(item.msg)}</div>`).join("");
    };
    const saveButton = (button, field, key, label) => {
      const entry = { key, button, dirty: false };
      fields.set(field, entry);
      field.addEventListener("input", () => { entry.dirty = true; });
      button.addEventListener("click", async () => {
        const text = field.value.trim();
        entry.dirty = true;
        button.textContent = "Saving…";
        const result = await greeter.saveSettings({ [key]: text });
        if (result.ok) {
          if (field.value.trim() === text) entry.dirty = false;
          greeter.log(`✓ ${label} message saved`, "ok");
        } else {
          greeter.log(`⚠ ${label} message not saved: ${result.error}`, "err");
          flash("Not saved. Press Save again.");
        }
        button.textContent = result.ok ? "✓ Saved" : "Not saved";
        setTimeout(() => { button.textContent = "Save"; }, result.ok ? 1500 : 4000);
      });
    };

    enabled.addEventListener("change", async () => {
      const settings = greeter.getSettings();
      if (enabled.checked && !settings.messageNew.trim() && !settings.messageReturning.trim()) {
        enabled.checked = false;
        greeter.log("⚠ Set at least one greeting message first!", "warn");
        return;
      }
      const turnOn = enabled.checked;
      const result = await greeter.saveSettings({ enabled: turnOn });
      if (result.ok) greeter.log(turnOn ? "▶ Auto greet ON" : "■ Auto greet OFF", turnOn ? "ok" : "");
      else {
        greeter.log(`⚠ ${turnOn ? "Auto greet could not be switched on" : "Auto greet is off on this page, but the server still has it on"}: ${result.error}`, "err");
        flash("Not saved. Try the switch again.");
      }
      paint();
      onChange?.();
    });
    newText.addEventListener("input", () => { $("agCountNew").textContent = String(newText.value.length); });
    returningText.addEventListener("input", () => { $("agCountReturning").textContent = String(returningText.value.length); });
    saveButton($("agSaveNew"), newText, "messageNew", "New-customer");
    saveButton($("agSaveReturning"), returningText, "messageReturning", "Returning-customer");
    saveButton($("agSaveTransferred"), $("autoGreetReplyTransferred"), "replyTransferred", "Transferred-chat");
    saveButton($("agSaveReassigned"), $("autoGreetReplyReassigned"), "replyReassigned", "Re-assigned-chat");

    $("autoGreetClearLog").addEventListener("click", () => greeter.clearLog());

    const stopLog = greeter.onLog(renderLog);
    const stopSettings = greeter.onSettings(paint);
    const unsubscribe = () => { stopLog(); stopSettings(); };
    renderLog(greeter.fullLog ? greeter.fullLog() : greeter.readLog());
    paint();
    greeter.refreshSettings();
    // The server's lines of the log are fetched, so an open panel asks for them now and then.
    const refresher = setInterval(() => { if (greeter.serverGreets?.()) greeter.refreshSettings(); }, 15_000);
    refresher?.unref?.();
    const observer = new MutationObserver(() => { if (!card.isConnected) { unsubscribe(); observer.disconnect(); clearTimeout(statusTimer); clearInterval(refresher); } });
    observer.observe(container.ownerDocument?.body || container, { childList: true, subtree: true });
  }

  function refreshButton(greeter, button) {
    if (!button) return;
    const state = greeter.settingsState();
    const on = state === "ready" && greeter.getSettings().enabled;
    button.classList.toggle("on", on);
    button.classList.toggle("warn", state === "no-login" || state === "error");
    button.title = state !== "ready" ? STATE_TEXT[state] : on ? "Auto greeting is on" : "Auto greeting is off";
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }

  function openPanel(greeter, doc, button) {
    const existing = doc.getElementById("autoGreetOverlay");
    if (existing) { existing.remove(); return null; }
    const overlay = doc.createElement("div");
    overlay.id = "autoGreetOverlay";
    overlay.className = "ag-overlay";
    overlay.innerHTML = settingsCardHtml(greeter);
    doc.body.appendChild(overlay);
    const close = () => { overlay.remove(); doc.removeEventListener("keydown", onKey); button?.focus?.(); };
    const onKey = (event) => { if (event.key === "Escape") close(); };
    doc.addEventListener("keydown", onKey);
    overlay.querySelector("#autoGreetClose").addEventListener("click", close);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    bindSettingsCard(greeter, overlay, () => refreshButton(greeter, button));
    return overlay;
  }

  function mountButton(greeter, doc) {
    if (doc.getElementById("autoGreetBtn")) return doc.getElementById("autoGreetBtn");
    const bell = doc.getElementById("topbarTicketBell");
    const host = bell?.parentElement || doc.querySelector(".topbar-actions");
    if (!host) return null;
    const button = doc.createElement("button");
    button.type = "button";
    button.id = "autoGreetBtn";
    button.className = "icon-btn auto-greet-btn";
    button.setAttribute("aria-label", "Auto greeting");
    button.innerHTML = `✉<span class="auto-greet-dot" aria-hidden="true"></span>`;
    if (bell) bell.after(button); else host.prepend(button);
    button.addEventListener("click", () => openPanel(greeter, doc, button));
    refreshButton(greeter, button);
    return button;
  }

  // ---- boot ----

  const exported = { classifyCustomer, pickMessage, pickCandidates, threadAnswered, normalizeSettings, greetIdFor, createAutoGreeter, createWorkerTimer, customerWrote, customerStarted, openedByAgent, isWelcomeMessage, arrivedAtFromChat, classifyArrival, transferReply, leftChat, hasMessage, SEND_STAGGER_MS, SEND_DELAY_MS, QUIET_RECHECK_MS, settingsCardHtml, bindSettingsCard, mountButton, openPanel, POLL_MS };
  root.AutoGreetCore = exported;

  if (root.__AUTO_GREET_NO_BOOT || typeof root.document === "undefined" || typeof root.fetch !== "function") return;

  const workerTimer = createWorkerTimer();
  const greeter = createAutoGreeter({
    setTimer: workerTimer,
    WebSocket: root.WebSocket,
    fetch: root.fetch.bind(root),
    localStorage: root.localStorage,
    sessionStorage: root.sessionStorage,
    channel: typeof root.BroadcastChannel === "function" ? new root.BroadcastChannel("ca-autogreet-settings") : null,
    accountFromUrl: () => { try { return new URLSearchParams(root.location.search).get("account") || ""; } catch (_) { return ""; } },
  });
  const button = mountButton(greeter, root.document);
  root.AutoGreet = {
    open: () => openPanel(greeter, root.document, button),
    tick: greeter.tick,
    // app.js calls this when LiveChat reports the opened chat, so a new chat is checked now, not at the next poll.
    nudge: () => greeter.nudge().catch((error) => greeter.log(`Auto greeting error: ${error.message}`, "err")),
  };
  // Loaded, saved, switched in another tab, or the LiveChat login ended: keep the button's state in step.
  greeter.onSettings(() => refreshButton(greeter, button));
  // After each check, wake up exactly when a waiting greeting's Send Delay ends instead of at the next poll.
  const safeTick = () => greeter.tick().catch((error) => greeter.log(`Auto greeting error: ${error.message}`, "err"));
  root.addEventListener?.("pagehide", () => greeter.shutdown());
  // With LiveChat already connected the first check runs at once; otherwise app.js is given a moment to restore the login.
  if (greeter.ready()) safeTick();
  setTimeout(() => { safeTick(); startTicker(safeTick, POLL_MS); }, 250);
})(globalThis);
