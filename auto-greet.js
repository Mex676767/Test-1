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
// Settings are per browser and LiveChat account, and default to off.
(function (root) {
  "use strict";

  const API = "https://api.livechatinc.com/v3.6/agent/action/";
  const SETTINGS_KEY = "ca-autogreet-settings";
  const GREETED_KEY = "ca-autogreet-greeted";
  const CLAIM_PREFIX = "ca-autogreet-claim:";
  const LOG_KEY = "ca-autogreet-log";
  const IDENTITY_KEY = "ca-autogreet-identity";
  const POLL_MS = 3000;
  const MAX_THREAD_AGE_MS = 30 * 60_000;
  const CLAIM_TTL_MS = 60_000;
  const GREETED_TTL_MS = 24 * 60 * 60_000;
  const MAX_SEND_FAILURES = 3;
  const MAX_DELAY_MS = 10_000;
  const LOG_LIMIT = 60;
  const DEFAULTS = Object.freeze({ enabled: false, messageNew: "", messageReturning: "", delayMs: 0 });
  const MESSAGE_TYPES = new Set(["message", "file", "rich_message"]);

  const lower = (value) => String(value ?? "").trim().toLowerCase();
  const toMs = (value) => { const time = Date.parse(value || ""); return Number.isFinite(time) ? time : 0; };
  const validAccount = (value) => (/^lc[12]$/.test(String(value || "")) ? String(value) : "");
  const greetIdFor = (threadId) => `frt-${threadId}`;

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

  // LiveChat agent ids are e-mail logins; customers and bots have opaque ids.
  const isHumanAgentId = (id, customerIds) => {
    const value = lower(id);
    return value.includes("@") && !customerIds.has(value);
  };

  // Active threads this agent is in, not obviously answered, and not ancient.
  function pickCandidates(chats, myIds, now) {
    const candidates = [];
    for (const chat of Array.isArray(chats) ? chats : []) {
      const thread = chat?.last_thread_summary;
      if (!chat?.id || !thread?.id || thread.active === false) continue;
      const users = Array.isArray(chat.users) ? chat.users : [];
      const me = users.find((user) => isMe(user, myIds));
      if (!me || me.present === false) continue;
      const createdAt = toMs(thread.created_at);
      if (createdAt && now - createdAt > MAX_THREAD_AGE_MS) continue;
      const customerIds = new Set(users.filter((user) => user?.type === "customer").map((user) => lower(user.id)));
      const lastMessage = chat.last_event_per_type?.message;
      if (lastMessage?.thread_id === thread.id && isHumanAgentId(lastMessage.event?.author_id, customerIds)) continue;
      candidates.push({ chatId: String(chat.id), threadId: String(thread.id), createdAt: createdAt || now });
    }
    return candidates;
  }

  // True when the thread already has our greeting or any message from a human agent (so it needs no first response).
  function threadAnswered(chat, threadId) {
    const users = Array.isArray(chat?.users) ? chat.users : [];
    const customerIds = new Set(users.filter((user) => user?.type === "customer").map((user) => lower(user.id)));
    const events = Array.isArray(chat?.thread?.events) ? chat.thread.events : [];
    const greetId = greetIdFor(threadId);
    return events.some((event) => event?.custom_id === greetId
      || (MESSAGE_TYPES.has(event?.type) && isHumanAgentId(event?.author_id, customerIds)));
  }

  function normalizeSettings(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    const delay = Number(value.delayMs);
    return {
      enabled: value.enabled === true,
      messageNew: typeof value.messageNew === "string" ? value.messageNew : "",
      messageReturning: typeof value.messageReturning === "string" ? value.messageReturning : "",
      delayMs: Number.isFinite(delay) ? Math.min(MAX_DELAY_MS, Math.max(0, Math.round(delay))) : 0,
    };
  }

  // ---- runtime ----

  function createAutoGreeter(deps) {
    const fetchImpl = deps.fetch;
    const local = deps.localStorage;
    const session = deps.sessionStorage;
    const now = deps.now || (() => Date.now());
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const random = deps.random || Math.random;
    const accountFromUrl = deps.accountFromUrl || (() => "");
    const tabId = deps.tabId || `tab-${now()}-${Math.floor(random() * 1e9)}`;
    const logListeners = new Set();

    let ticking = false;
    let identityRetryAt = 0;
    const identityByToken = new Map();
    const firstSeen = new Map();
    const settled = new Map();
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

    const settingsKey = (account) => `${SETTINGS_KEY}:${account || accountKey() || "default"}`;
    const getSettings = (account) => normalizeSettings(readJson(local, settingsKey(account), DEFAULTS));
    function saveSettings(patch, account) {
      const next = normalizeSettings({ ...getSettings(account), ...patch });
      writeJson(local, settingsKey(account), next);
      return next;
    }

    function readLog() { const items = readJson(local, LOG_KEY, []); return Array.isArray(items) ? items : []; }
    function log(msg, type = "") {
      const items = readLog();
      items.unshift({ ts: now(), msg: String(msg), type });
      if (items.length > LOG_LIMIT) items.length = LOG_LIMIT;
      writeJson(local, LOG_KEY, items);
      logListeners.forEach((fn) => { try { fn(items); } catch (_) { } });
    }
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
      if (current && current.owner !== tabId && now() - Number(current.at || 0) < CLAIM_TTL_MS) return false;
      writeJson(local, key, { owner: tabId, at: now() });
      return readJson(local, key, null)?.owner === tabId;
    }
    const stillClaimed = (threadId) => readJson(local, CLAIM_PREFIX + threadId, null)?.owner === tabId;
    function release(threadId) {
      try { if (stillClaimed(threadId)) local.removeItem(CLAIM_PREFIX + threadId); } catch (_) { }
    }

    async function api(token, name, body) {
      const response = await fetchImpl(API + name, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      const text = await response.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (_) { }
      if (!response.ok || data.error) {
        const error = new Error(data.error?.message || (typeof data.error === "string" ? data.error : "") || `${name} failed (${response.status})`);
        error.status = response.status;
        throw error;
      }
      return data;
    }

    async function myIds(account, token) {
      if (identityByToken.has(token)) return identityByToken.get(token);
      const cached = readJson(session, `${IDENTITY_KEY}:${account}`, null);
      if (cached?.token === token && Array.isArray(cached.ids) && cached.ids.length) {
        const ids = new Set(cached.ids);
        identityByToken.set(token, ids);
        return ids;
      }
      if (now() < identityRetryAt) return null;
      try {
        const response = await fetchImpl("/livechat-agent-identity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountKey: account, agentToken: token }),
        });
        const data = await response.json();
        const ids = [data?.login, data?.email].map(lower).filter(Boolean);
        if (!data?.ok || !ids.length) throw new Error(data?.error || "unknown agent");
        const set = new Set(ids);
        identityByToken.set(token, set);
        writeJson(session, `${IDENTITY_KEY}:${account}`, { token, ids });
        return set;
      } catch (error) {
        identityRetryAt = now() + 30_000;
        log(`Could not identify your LiveChat agent (${error.message}). Retrying in 30 s.`, "err");
        return null;
      }
    }

    async function listActiveChats(token) {
      const chats = [];
      let pageId = "";
      for (let page = 0; page < 3; page += 1) {
        const data = await api(token, "list_chats", pageId
          ? { page_id: pageId }
          : { filters: { include_active: true, include_chats_without_threads: false }, limit: 100, sort_order: "desc" });
        chats.push(...(Array.isArray(data.chats_summary) ? data.chats_summary : []));
        pageId = data.next_page_id || "";
        if (!pageId) break;
      }
      return chats;
    }

    async function greet(candidate, token) {
      const { chatId, threadId } = candidate;
      if (!claim(threadId)) return "claimed-elsewhere";
      try {
        await sleep(100 + Math.floor(random() * 300));
        if (!stillClaimed(threadId)) return "claimed-elsewhere";
        const chat = await api(token, "get_chat", { chat_id: chatId, thread_id: threadId });
        if (chat?.thread?.active === false) { settled.set(threadId, "closed"); return "closed"; }
        if (threadAnswered(chat, threadId)) {
          settled.set(threadId, "answered");
          log(`Skipped ${chatId}: already answered.`, "info");
          return "answered";
        }
        const settings = getSettings();
        if (!settings.enabled) return "disabled";
        const customer = (Array.isArray(chat?.users) ? chat.users : []).find((user) => user?.type === "customer");
        const status = classifyCustomer(customer);
        const text = pickMessage(settings, status);
        if (!text) return "no-message";
        await api(token, "send_event", {
          chat_id: chatId,
          event: { type: "message", text, visibility: "all", custom_id: greetIdFor(threadId) },
        });
        markGreeted(threadId);
        settled.set(threadId, "greeted");
        const kind = status.isReturning === true ? "returning" : status.isReturning === false ? "new" : "unknown → new";
        const name = customer?.name ? ` (${customer.name})` : "";
        log(`Greeted ${chatId}${name}: ${kind} customer${status.detail ? `, ${status.detail}` : ""}.`, "ok");
        return "greeted";
      } catch (error) {
        const count = (failures.get(threadId) || 0) + 1;
        failures.set(threadId, count);
        if (count >= MAX_SEND_FAILURES) settled.set(threadId, "failed");
        log(`Greeting ${chatId} failed (${error.message})${count >= MAX_SEND_FAILURES ? " — giving up on this chat." : " — will retry."}`, "err");
        return "failed";
      } finally {
        release(threadId);
      }
    }

    async function tick() {
      if (ticking) return [];
      ticking = true;
      try {
        const settings = getSettings();
        if (!settings.enabled || (!settings.messageNew.trim() && !settings.messageReturning.trim())) return [];
        const account = accountKey();
        const token = account && agentToken(account);
        if (!token) { warnOnce(`token:${account}`, "Auto greeting is on, but LiveChat is not connected in this widget. Connect LiveChat to start."); return []; }
        warned.delete(`token:${account}`);
        const ids = await myIds(account, token);
        if (!ids) return [];
        let chats;
        try {
          chats = await listActiveChats(token);
        } catch (error) {
          if (error.status === 401) warnOnce("list-401", "LiveChat login expired. Connect LiveChat again to keep auto greeting.");
          else warnOnce(`list:${error.message}`, `Could not list chats (${error.message}).`);
          return [];
        }
        warned.delete("list-401");
        const time = now();
        const due = [];
        for (const candidate of pickCandidates(chats, ids, time)) {
          if (settled.has(candidate.threadId) || isGreeted(candidate.threadId)) continue;
          if (!firstSeen.has(candidate.threadId)) firstSeen.set(candidate.threadId, time);
          if (time < firstSeen.get(candidate.threadId) + settings.delayMs) continue;
          due.push(candidate);
        }
        if (firstSeen.size > 500) {
          for (const key of [...firstSeen.keys()].slice(0, firstSeen.size - 500)) firstSeen.delete(key);
        }
        return await Promise.all(due.map((candidate) => greet(candidate, token)));
      } finally {
        ticking = false;
      }
    }

    return {
      tick,
      getSettings,
      saveSettings,
      readLog,
      clearLog() { writeJson(local, LOG_KEY, []); logListeners.forEach((fn) => { try { fn([]); } catch (_) { } }); },
      onLog(fn) { logListeners.add(fn); return () => logListeners.delete(fn); },
      log,
      accountKey,
    };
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

  function settingsCardHtml(greeter) {
    const settings = greeter.getSettings();
    const delay = (settings.delayMs / 1000).toFixed(1);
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
            <div class="ag-lbl">Send Delay</div>
            <div class="ag-delay-card">
              <div class="ag-delay-top"><label for="autoGreetDelay">Wait before sending</label><span class="ag-dval" id="agDelayVal">${delay}s</span></div>
              <input type="range" id="autoGreetDelay" min="0" max="${MAX_DELAY_MS / 1000}" step="0.5" value="${delay}">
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
    const delay = $("autoGreetDelay");
    const status = $("autoGreetStatus");
    let statusTimer = 0;

    const paint = () => {
      const on = greeter.getSettings().enabled;
      enabled.checked = on;
      $("agDot").classList.toggle("on", on);
      $("agBadge").classList.toggle("on", on);
      $("agBadge").textContent = on ? "ON" : "OFF";
      $("agToggleCard").classList.toggle("on", on);
      $("agToggleSub").textContent = on ? "Watching for new chats on LiveChat…" : "Enable to auto-send greeting on new chats";
      if (!statusTimer) {
        status.textContent = on ? "Watching for new chats…" : "Off — toggle to activate";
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
      button.addEventListener("click", () => {
        greeter.saveSettings({ [key]: field.value.trim() });
        greeter.log(`✓ ${label} message saved`, "ok");
        button.textContent = "✓ Saved";
        setTimeout(() => { button.textContent = "Save"; }, 1500);
      });
    };

    enabled.addEventListener("change", () => {
      const settings = greeter.getSettings();
      if (enabled.checked && !settings.messageNew.trim() && !settings.messageReturning.trim()) {
        enabled.checked = false;
        greeter.log("⚠ Set at least one greeting message first!", "warn");
        return;
      }
      greeter.saveSettings({ enabled: enabled.checked });
      greeter.log(enabled.checked ? "▶ Auto greet ON" : "■ Auto greet OFF", enabled.checked ? "ok" : "");
      paint();
      onChange?.();
    });
    newText.addEventListener("input", () => { $("agCountNew").textContent = String(newText.value.length); });
    returningText.addEventListener("input", () => { $("agCountReturning").textContent = String(returningText.value.length); });
    saveButton($("agSaveNew"), newText, "messageNew", "New-customer");
    saveButton($("agSaveReturning"), returningText, "messageReturning", "Returning-customer");
    delay.addEventListener("input", () => {
      const next = greeter.saveSettings({ delayMs: Number(delay.value) * 1000 });
      $("agDelayVal").textContent = `${(next.delayMs / 1000).toFixed(1)}s`;
    });
    $("autoGreetClearLog").addEventListener("click", () => greeter.clearLog());

    const unsubscribe = greeter.onLog(renderLog);
    renderLog(greeter.readLog());
    paint();
    const observer = new MutationObserver(() => { if (!card.isConnected) { unsubscribe(); observer.disconnect(); clearTimeout(statusTimer); } });
    observer.observe(container.ownerDocument?.body || container, { childList: true, subtree: true });
  }

  function refreshButton(greeter, button) {
    if (!button) return;
    const on = greeter.getSettings().enabled;
    button.classList.toggle("on", on);
    button.title = on ? "Auto greeting is on" : "Auto greeting is off";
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

  const exported = { classifyCustomer, pickMessage, pickCandidates, threadAnswered, normalizeSettings, createAutoGreeter, settingsCardHtml, bindSettingsCard, mountButton, openPanel, POLL_MS, MAX_THREAD_AGE_MS };
  root.AutoGreetCore = exported;

  if (root.__AUTO_GREET_NO_BOOT || typeof root.document === "undefined" || typeof root.fetch !== "function") return;

  const greeter = createAutoGreeter({
    fetch: root.fetch.bind(root),
    localStorage: root.localStorage,
    sessionStorage: root.sessionStorage,
    accountFromUrl: () => { try { return new URLSearchParams(root.location.search).get("account") || ""; } catch (_) { return ""; } },
  });
  const button = mountButton(greeter, root.document);
  root.AutoGreet = {
    open: () => openPanel(greeter, root.document, button),
    tick: greeter.tick,
  };
  // Another tab of this browser may switch it on or off; keep the button's state in step.
  root.addEventListener?.("storage", (event) => { if (String(event.key || "").startsWith(SETTINGS_KEY)) refreshButton(greeter, button); });
  const safeTick = () => { greeter.tick().catch((error) => greeter.log(`Auto greeting error: ${error.message}`, "err")); };
  setTimeout(() => { safeTick(); startTicker(safeTick, POLL_MS); }, 2000);
})(globalThis);
