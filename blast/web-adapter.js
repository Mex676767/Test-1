(() => {
  if (globalThis.chrome?.storage?.local && globalThis.chrome?.runtime?.sendMessage) return;

  globalThis.__blastWebAdapter = true;

  const storageListeners = [];
  const runtimeListeners = [];
  const prefix = "ca-livechat-engagement:";
  const TOKEN_KEY = "ca-livechat-agent-token";
  const TOKEN_EXPIRY_KEY = "ca-livechat-agent-token-expiry";
  const STATE_KEY = "ca-livechat-oauth-state";
  const PENDING_ACCOUNT_KEY = "ca-livechat-oauth-pending-account";
  const SELECTED_ACCOUNT_KEY = "ca-livechat-selected-account";
  const DETECTED_ACCOUNT_KEY = "rc-livechat-account";
  const AGENT_ACCOUNT_ID_KEY = "ca-livechat-agent-account-id";
  let stopRequested = false;
  let pauseRequested = false;
  let pauseWaiters = [];
  let runSequence = 0;
  let activeRunId = 0;
  let journal = null;
  let recoveryIdle = false;
  let heldFor = "";
  let unloading = false;
  // Messages saved as "on its way" that did not go out yet. When the page closes at that very moment they are certain not to
  // be sent (nothing goes out once unloading is true), and the next page is told so. Without that note (a crash) they count
  // as possibly sent, and are not sent again.
  const waitingToSend = new Set();
  const notSentKey = () => `${prefix}not-sent:${selectedAccount()}`;
  window.addEventListener("pagehide", () => {
    unloading = true;
    if (waitingToSend.size) try { sessionStorage.setItem(notSentKey(), JSON.stringify([...waitingToSend])); } catch (_) {}
  });

  const setPaused = (next) => {
    pauseRequested = next;
    if (!next) {
      pauseWaiters.forEach((resolve) => resolve());
      pauseWaiters = [];
    }
  };
  const waitWhilePaused = () => pauseRequested && !stopRequested
    ? new Promise((resolve) => pauseWaiters.push(resolve))
    : Promise.resolve();

  const readArea = (name) => { try { return JSON.parse(localStorage.getItem(prefix + name) || "{}"); } catch (_) { return {}; } };
  const writeArea = (name, next, previous) => {
    localStorage.setItem(prefix + name, JSON.stringify(next));
    const changes = {};
    new Set([...Object.keys(previous), ...Object.keys(next)]).forEach((key) => {
      if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) changes[key] = { oldValue: previous[key], newValue: next[key] };
    });
    if (Object.keys(changes).length) storageListeners.forEach((fn) => fn(changes, name));
  };
  const pick = (data, keys) => {
    if (keys == null) return { ...data };
    if (typeof keys === "string") return { [keys]: data[keys] };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, data[key]]));
    return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, data[key] ?? fallback]));
  };
  const area = (name) => ({
    get(keys, callback) { const value = pick(readArea(name), keys); callback?.(value); return Promise.resolve(value); },
    set(values, callback) { const old = readArea(name); writeArea(name, { ...old, ...values }, old); callback?.(); return Promise.resolve(); },
    remove(keys, callback) { const old = readArea(name); const next = { ...old }; (Array.isArray(keys) ? keys : [keys]).forEach((key) => delete next[key]); writeArea(name, next, old); callback?.(); return Promise.resolve(); },
    clear(callback) { const old = readArea(name); writeArea(name, {}, old); callback?.(); return Promise.resolve(); },
  });
  const emit = (message) => runtimeListeners.forEach((fn) => fn(message, {}, () => {}));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const validAccountKey = (value) => /^lc[12]$/.test(String(value || "")) ? String(value) : "";
  const detectedAccount = () => {
    const configured = validAccountKey(new URLSearchParams(location.search).get("account"));
    if (configured) return configured;
    const own = validAccountKey(sessionStorage.getItem(DETECTED_ACCOUNT_KEY));
    if (own) return own;
    try { return validAccountKey(window.parent?.sessionStorage?.getItem(DETECTED_ACCOUNT_KEY)); } catch (_) { return ""; }
  };
  const selectedAccount = () => detectedAccount() || validAccountKey(sessionStorage.getItem(SELECTED_ACCOUNT_KEY));
  const journalKey = () => `${prefix}queue:${selectedAccount()}`;
  const imagesKey = () => `${prefix}queue-images:${selectedAccount()}`; // only of a queue saved before 30 Dec 2026
  let queueImages = {};
  const savedQueue = () => { try { return JSON.parse(sessionStorage.getItem(journalKey()) || "null"); } catch (_) { return null; } };

  // ---- Saved queue ----
  // Kept in IndexedDB: Chrome's sessionStorage holds 5 million characters, 20,000 rows need several times that. The list is
  // written once ("runs"); then every chat has its own small record ("rows"), so a save costs the same at row 20,000 as at
  // row 1. This tab's sessionStorage only says which queue is its own, and whether it is paused.
  // The rule that prevents a second send: the save is FINISHED before a message goes out. No save = no send.
  const DB_NAME = "ca-blast";
  const KEEP_SAVED_MS = 7 * 86400000; // what a closed tab left behind
  let database = null;
  const openDatabase = () => database ||= new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { for (const name of ["runs", "rows", "history", "drafts"]) request.result.createObjectStore(name); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      db.onclose = () => { database = null; };
      resolve(db);
    };
  }).catch((error) => { database = null; throw error; });

  // Resolves when the browser has really stored the change (or read the data), never before.
  async function transact(names, mode, work) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const db = await openDatabase();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(names, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
          let requests;
          tx.oncomplete = () => resolve(Array.isArray(requests) ? requests.map((item) => item.result) : requests?.result);
          tx.onabort = () => reject(tx.error || new Error("The browser did not store it"));
          try { requests = work(...names.map((name) => tx.objectStore(name))); } catch (error) { reject(error); tx.abort(); }
        });
      } catch (error) {
        // The browser had closed the connection: nothing was written yet, so open it again, once.
        if (attempt >= 2 || error?.name !== "InvalidStateError") throw error;
        database = null;
      }
    }
  }
  const newSaveId = () => `${Date.now()}-${crypto.randomUUID()}`; // starts with its time, see dropOldSaves
  const recordsOf = (id) => globalThis.IDBKeyRange.bound([id], [id, []]);

  const saveRun = (run) => transact(["runs", "rows"], "readwrite", (runs, rows) => {
    const first = JSON.stringify(run.jobs[0]?.messages);
    const same = run.jobs.length > 1 && run.jobs.every((job) => JSON.stringify(job.messages) === first);
    runs.put({
      jobs: same ? run.jobs.map(({ messages, ...job }) => job) : run.jobs,
      sharedMessages: same ? run.jobs[0].messages : null,
      images: run.images, delay: run.delay, concurrency: run.concurrency,
    }, run.id);
    for (const [index, progress] of Object.entries(run.progress)) rows.put(progress, [run.id, Number(index)]);
  });
  async function loadRun(id) {
    const [run, keys, rows, lines] = await transact(["runs", "rows", "history"], "readonly", (runs, saved, history) =>
      [runs.get(id), saved.getAllKeys(recordsOf(id)), saved.getAll(recordsOf(id)), history.getAll(recordsOf(id))]);
    if (!run) return null;
    const jobs = run.sharedMessages ? run.jobs.map((job) => ({ ...job, messages: run.sharedMessages })) : run.jobs;
    return { id, jobs, images: run.images || {}, delay: run.delay, concurrency: run.concurrency, lines,
      progress: Object.fromEntries(keys.map((key, i) => [key[1], rows[i]])) };
  }
  const forgetRun = (id) => transact(["runs", "rows", "history"], "readwrite", (runs, rows, history) => {
    runs.delete(id); rows.delete(recordsOf(id)); history.delete(recordsOf(id));
  }).catch(() => {});
  // What a closed tab left behind goes after a week. A queue's records without their list go at once.
  async function dropOldSaves(ownId) {
    const old = (id) => id !== ownId && Number.parseInt(id, 10) < Date.now() - KEEP_SAVED_MS;
    const [runKeys, rowKeys, lineKeys, draftKeys] = await transact(["runs", "rows", "history", "drafts"], "readonly",
      (...stores) => stores.map((store) => store.getAllKeys()));
    const kept = new Set(runKeys.filter((id) => !old(id)));
    const lost = (keys) => [...new Set(keys.map((key) => key[0]))].filter((id) => !kept.has(id));
    await transact(["runs", "rows", "history", "drafts"], "readwrite", (runs, rows, history, drafts) => {
      runKeys.filter(old).forEach((id) => runs.delete(id));
      lost(rowKeys).forEach((id) => rows.delete(recordsOf(id)));
      lost(lineKeys).forEach((id) => history.delete(recordsOf(id)));
      draftKeys.filter(old).forEach((id) => drafts.delete(id));
    });
  }
  const pointTo = (run) => sessionStorage.setItem(journalKey(), JSON.stringify({ v: 2, id: run.id, total: run.jobs.length, paused: Boolean(run.paused) }));
  const savePaused = (paused) => {
    if (journal) journal.paused = paused;
    const pointer = savedQueue();
    if (pointer) try { sessionStorage.setItem(journalKey(), JSON.stringify({ ...pointer, paused })); } catch (_) {}
  };
  // A queue that was running when the widget was updated is still whole in sessionStorage: it moves over with its progress.
  async function readQueue(pointer) {
    if (!Array.isArray(pointer.jobs)) {
      const run = await loadRun(pointer.id);
      let notSent = [];
      try { notSent = JSON.parse(sessionStorage.getItem(notSentKey()) || "[]"); } catch (_) {}
      if (run && notSent.length) {
        const changed = Object.entries(run.progress).filter(([, row]) => {
          const entries = Object.values(row.events || {}).filter((entry) => !entry.done && notSent.includes(entry.id));
          entries.forEach((entry) => { entry.dispatched = false; });
          return entries.length;
        });
        await transact(["rows"], "readwrite", (rows) => { changed.forEach(([index, row]) => rows.put(row, [run.id, Number(index)])); });
      }
      sessionStorage.removeItem(notSentKey());
      return run;
    }
    let images = {};
    try { images = JSON.parse(sessionStorage.getItem(imagesKey()) || "{}") || {}; } catch (_) {}
    const run = { ...pointer, id: `${Date.now()}-${pointer.id}`, images, progress: pointer.progress || {} };
    await saveRun(run);
    pointTo(run);
    sessionStorage.removeItem(imagesKey());
    return { ...run, lines: [] };
  }

  // An error with "hold" is not the chat's fault: the whole run waits, and this chat is tried again after Resume.
  const holdError = (hold, message, extra = {}) => Object.assign(new Error(message), { hold, ...extra });
  const HOLD_TEXT = {
    storage: "Paused: the browser could not save the progress, so nothing more is sent. Free some disk space, then press Resume.",
    login: "Paused: your LiveChat login has ended. Connect LiveChat Account again, then press Resume.",
    server: "Paused: the server or LiveChat did not answer for some minutes. Press Resume to continue.",
  };
  async function saveRow(runKey, index, progress, runId) {
    if (unloading) throw new Error("Widget reloading");
    if (stopRequested || runId !== activeRunId) return;
    try { await transact(["rows"], "readwrite", (rows) => rows.put(progress, [runKey, index])); }
    catch (error) { throw holdError("storage", `The progress could not be saved: ${error?.message || error}`); }
  }

  // A pasted list that is too big for sessionStorage (popup.js decides).
  globalThis.__blastBigDraft = {
    newId: newSaveId,
    save: (id, draft) => transact(["drafts"], "readwrite", (drafts) => drafts.put(draft, id)),
    load: (id) => transact(["drafts"], "readonly", (drafts) => drafts.get(id)),
    drop: (id) => transact(["drafts"], "readwrite", (drafts) => { drafts.delete(id); }).catch(() => {}),
  };
  globalThis.__blastSavedQueue = savedQueue;
  globalThis.__blastSessionKey = name => `${prefix}${name}:${selectedAccount()}`;
  const accountStorageKey = (base, accountKey) => `${base}:${accountKey || selectedAccount()}`;
  let refusedToken = ""; // a login LiveChat turned down before its time
  const token = (accountKey = selectedAccount()) => {
    const value = accountKey && Number(sessionStorage.getItem(accountStorageKey(TOKEN_EXPIRY_KEY, accountKey)) || 0) > Date.now()
      ? sessionStorage.getItem(accountStorageKey(TOKEN_KEY, accountKey)) || ""
      : "";
    return value === refusedToken ? "" : value;
  };
  globalThis.__blastAgentConnected = () => Boolean(token());
  let nextActionAt = 0;
  let actionThrottle = Promise.resolve();

  const waitForActionSlot = () => {
    const slot = actionThrottle.then(async () => {
      const wait = Math.max(0, nextActionAt - Date.now());
      if (wait) await sleep(wait);
      nextActionAt = Date.now() + 300;
    });
    actionThrottle = slot.catch(() => {});
    return slot;
  };

  async function currentAgentAccountId() {
    const accountKey = selectedAccount();
    const storageKey = accountStorageKey(AGENT_ACCOUNT_ID_KEY, accountKey);
    const cached = sessionStorage.getItem(storageKey);
    if (cached) return cached;
    const accessToken = token(accountKey);
    if (!accessToken) throw holdError("login", "Your agent authorization expired. Connect LiveChat again.");
    const response = await fetch("https://accounts.livechat.com/v2/info", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await response.json();
    if (!response.ok || !data.account_id) throw new Error("Could not identify the connected LiveChat agent. Reconnect and try again.");
    sessionStorage.setItem(storageKey, String(data.account_id));
    return String(data.account_id);
  }

  const AGENT_EMAIL_KEY = "ca-livechat-agent-email";
  async function currentAgentIds() {
    const accountKey = selectedAccount();
    const login = await currentAgentAccountId();
    const emailKey = accountStorageKey(AGENT_EMAIL_KEY, accountKey);
    let email = sessionStorage.getItem(emailKey) || "";
    if (!email) {
      try {
        const response = await fetch("/livechat-agent-identity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountKey, agentToken: token(accountKey) }),
        });
        const data = await response.json();
        if (data?.ok && String(data.email || "").includes("@")) {
          email = String(data.email).trim();
          sessionStorage.setItem(emailKey, email);
        }
      } catch (_) { }
    }
    return [...new Set([email, login].filter(Boolean))];
  }

  function extractIds(url) {
    try {
      const path = new URL(url).pathname.split("/").filter(Boolean);
      const chats = path.indexOf("chats");
      if (chats >= 0 && path[chats + 1]) return { chatId: path[chats + 1], threadId: path[chats + 2] || "" };
      const archives = path.indexOf("archives");
      return { chatId: "", threadId: archives >= 0 ? path[archives + 1] || "" : "" };
    } catch (_) { return { chatId: "", threadId: "" }; }
  }

  function recordFailures(failures) {
    const entries = failures.map(({ job, index, stage, reason }) => ({ timestamp: new Date().toISOString(), jobNumber: Number(job?.queueIndex ?? index) + 1, threadId: extractIds(job?.url || "").threadId, url: job?.url || "", stage, reason })).reverse();
    try {
      const old = readArea("local");
      writeArea("local", { ...old, failureLog: [...entries, ...(old.failureLog || [])].slice(0, 2000) }, old);
    } catch (_) {
      emit({ type: "PROGRESS", log: "Warning: the failed-chat log could not be saved in this browser.", logType: "err" });
    }
  }

  async function detectAccountFromUrl(url) {
    const ids = extractIds(url);
    if (!ids.threadId) return "";
    const response = await fetch("/livechat-chat-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: ids.threadId, ...(ids.chatId ? { realChatId: ids.chatId } : {}) }),
    });
    const data = await response.json();
    return response.ok && data.ok ? validAccountKey(data.accountKey) : "";
  }

  const sleepUnlessStopped = async (ms, runId) => {
    const until = Date.now() + ms;
    while (Date.now() < until && !runWasStopped(runId)) await sleep(1000);
  };
  // No answer, or LiveChat's request limit: that is not this chat's fault. It waits, longer each time, and after about five
  // minutes the run pauses, so that a lost connection does not use up the rest of the list.
  const STATUS_WAITS_S = [2, 4, 8, 15, 30, 60, 60, 60, 60];
  async function chatStatus(body, runId) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await fetch("/livechat-chat-status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const data = await response.json();
        if (response.status < 500 && response.status !== 429 && !data.limited) return { response, data };
      } catch (_) {}
      if (runWasStopped(runId)) throw new Error("Stopped by user");
      if (attempt >= STATUS_WAITS_S.length) throw holdError("server", "The server or LiveChat did not answer.");
      if (!attempt) emit({ type: "PROGRESS", log: "No answer from the server or LiveChat. Waiting, then trying again.", logType: "info" });
      await sleepUnlessStopped(STATUS_WAITS_S[attempt] * 1000, runId);
      if (runWasStopped(runId)) throw new Error("Stopped by user");
    }
  }

  async function resolveChat(url, runId) {
    const ids = extractIds(url);
    if (ids.chatId) {
      const { response, data } = await chatStatus({ chatId: ids.threadId || ids.chatId, realChatId: ids.chatId }, runId);
      if (!response.ok || !data.ok || data.notFound || !data.chatId) {
        throw new Error(data.error || "This LiveChat chat could not be found.");
      }
      if (data.accountKey && data.accountKey !== selectedAccount()) {
        throw new Error("This chat belongs to the other LiveChat workspace. Open the app there and reconnect before sending.");
      }
      return { chatId: data.chatId, threadId: ids.threadId, isActive: data.isActive, users: data.raw?.users || [] };
    }
    if (!ids.threadId) throw new Error("The LiveChat archive link is invalid.");
    const { response, data } = await chatStatus({ chatId: ids.threadId }, runId);
    if (!response.ok || !data.ok || !data.chatId) throw new Error(data.error || "This archive is outside the recent lookup window.");
    if (data.accountKey && data.accountKey !== selectedAccount()) {
      throw new Error("This chat belongs to the other LiveChat workspace. Open the app there and reconnect before sending.");
    }
    return { chatId: data.chatId, threadId: ids.threadId, isActive: data.isActive, users: data.raw?.users || [] };
  }

  const auditContexts = new Map();
  async function auditRequest(body) {
    const response = await fetch("/blast-audit", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, accountKey: selectedAccount(), agentToken: token() }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Blast history unavailable");
    return data;
  }
  let auditWarningShown = false;
  // Blast history goes to the server in groups: one save for up to 1,000 lines or 150 chats, at least every 10 minutes and
  // when the run pauses or ends. One save per line was 6 to 10 a chat, and Cloudflare's free plan allows 1,000 a day.
  // Lines not sent yet are also kept in the browser, so a reload does not lose them.
  const HISTORY_LINES = 1000;
  const HISTORY_CHATS = 150;
  const HISTORY_WAIT_MS = 10 * 60000;
  let historyLines = [];
  let historyChats = new Set();
  let historyCount = 0;
  let historyRetryAt = 0;
  let historyBusy = false;
  let historySending = Promise.resolve(true);
  const saveHistoryLines = (work) => transact(["history"], "readwrite", (history) => { work(history); }).catch(() => {});
  function auditEvent(chatId, actionName, outcome, messageId = "") {
    const context = auditContexts.get(chatId);
    if (!context) return;
    const at = Date.now();
    const line = { id: `${at.toString(36)}-${(historyCount += 1).toString(36)}`, at, chatId, ...context, action: actionName, outcome, messageId };
    historyLines.push(line);
    historyChats.add(chatId);
    void saveHistoryLines((history) => history.put(line, [line.runId, line.id]));
    const due = historyLines.length >= HISTORY_LINES || historyChats.size >= HISTORY_CHATS || at - historyLines[0].at >= HISTORY_WAIT_MS;
    if (due && !historyBusy && at >= historyRetryAt) void sendHistory(false);
  }
  // all = also the last, smaller group.
  function sendHistory(all) {
    historyBusy = true;
    historySending = historySending.then(async () => {
      while (historyLines.length) {
        const chats = new Set();
        const group = [];
        for (const line of historyLines) {
          chats.add(line.chatId);
          if (group.length >= HISTORY_LINES || chats.size > HISTORY_CHATS) break;
          group.push(line);
        }
        try {
          await auditRequest({ operation: "append_group", lines: group.map(({ at, ...line }) => ({ ...line, ageMs: Math.max(0, Date.now() - at) })) });
        } catch (_) {
          historyRetryAt = Date.now() + HISTORY_WAIT_MS;
          if (!auditWarningShown) {
            auditWarningShown = true;
            emit({ type: "PROGRESS", log: "Warning: blast history could not be saved. Delivery continues; this run's audit history may be incomplete.", logType: "err" });
          }
          return false;
        }
        historyLines = historyLines.slice(group.length);
        historyChats = new Set(historyLines.map((line) => line.chatId));
        void saveHistoryLines((history) => group.forEach((line) => history.delete([line.runId, line.id])));
        if (!all) return true;
      }
      return true;
    }).finally(() => { historyBusy = false; });
    return historySending;
  }
  // Each action used to wait for two history saves. It still takes about that long, so that the slower "chats at a time"
  // settings do not send faster than before (LiveChat's request limit is shared by the whole account).
  const ACTION_PACE_MS = 400;
  async function action(name, body, formData, beforeDispatch) {
    const chatId = body?.chat_id || body?.chat?.id || body?.id;
    const tracked = ["resume_chat", "send_event", "deactivate_chat", "add_user_to_chat", "remove_user_from_chat"].includes(name);
    if (tracked) auditEvent(chatId, name, "attempt", body?.event?.custom_id);
    try {
      const result = await liveChatAction(name, body, formData, beforeDispatch);
      if (tracked) auditEvent(chatId, name, "accepted", body?.event?.custom_id);
      return result;
    } catch (error) {
      if (tracked && !unloading) auditEvent(chatId, name, "failed_or_unknown", body?.event?.custom_id);
      throw error;
    } finally {
      if (tracked && !unloading) await sleep(ACTION_PACE_MS);
    }
  }

  async function liveChatAction(name, body, formData, beforeDispatch) {
    let accessToken = token();
    // notSent: certain that LiveChat did not do it, so it may be done again later.
    let notSent = true;
    if (!accessToken) throw holdError("login", "Your agent authorization expired. Connect LiveChat again.", { action: name, notSent });
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await waitForActionSlot();
      if (unloading) throw new Error("Widget reloading");
      await beforeDispatch?.();
      if (unloading) throw new Error("Widget reloading");
      waitingToSend.delete(body?.event?.custom_id);
      let response;
      let text;
      try {
        response = await fetch(`https://api.livechatinc.com/v3.6/agent/action/${name}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, ...(formData ? {} : { "Content-Type": "application/json" }) },
          body: formData || JSON.stringify(body || {}),
        });
        text = await response.text();
      } catch (error) {
        if (unloading) throw new Error("Widget reloading");
        notSent = false;
        if (attempt >= maxAttempts) throw error;
        await sleep(Math.min(8000, 1000 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 400));
        if (name === "send_event" && body?.event?.custom_id) {
          const chat = await action("get_chat", { chat_id: body.chat_id });
          if ((chat.thread?.events || []).some((item) => item.custom_id === body.event.custom_id)) return {};
        }
        continue;
      }
      let data = {}; try { data = text ? JSON.parse(text) : {}; } catch (_) {}
      const errorType = String(data.error?.type || data.error?.code || "").toLowerCase();
      if (response.status === 401 || errorType === "authentication") {
        const renewed = token();
        if (renewed && renewed !== accessToken && attempt < maxAttempts) { accessToken = renewed; continue; }
        refusedToken = accessToken;
        throw holdError("login", "LiveChat no longer accepts your login. Connect LiveChat again.", { action: name, notSent });
      }
      const isTransient = response.status === 429 || response.status >= 500 || ["too_many_requests", "request_timeout", "service_unavailable", "internal"].includes(errorType);
      if (isTransient && attempt < maxAttempts && (name !== "send_event" || response.status === 429)) {
        const retryAfter = Number(response.headers?.get?.("retry-after"));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30000, 1000 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 400);
        await sleep(backoff);
        continue;
      }
      if (!response.ok || data.error) {
        const message = data.error?.message || (typeof data.error === "string" ? data.error : "") || `${name} failed (${response.status})`;
        if (["missing_access", "authorization"].includes(errorType)) {
          throw new Error(`${message}. This agent does not have access to the chat's group.`);
        }
        throw new Error(message);
      }
      return data;
    }
    throw new Error(`${name} stayed rate limited after automatic retries. Try again later.`);
  }

  const dataUrlFile = (dataUrl, fileName) => {
    const [meta, encoded] = dataUrl.split(",");
    const mime = /data:([^;]+)/.exec(meta)?.[1] || "application/octet-stream";
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return new File([bytes], fileName || "image.png", { type: mime });
  };

  const reuseUploadedFile = () => { try { return localStorage.getItem("ca-blast-reuse-upload") === "1"; } catch (_) { return false; } };
  const uploadedFiles = new Map();
  const fnv = (text) => { let h = 0x811c9dc5; for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); };
  const uploadKey = (job) => { const dataUrl = jobImageDataUrl(job); return dataUrl ? `data:${dataUrl.length}:${fnv(dataUrl)}:${job.imageFileName || ""}` : `url:${job.imageUrl}:${job.imageFileName || ""}`; };

  const imageIdFor = (dataUrl) => `img-${dataUrl.length}-${fnv(dataUrl)}`;
  function dedupeJobImages(jobs) {
    const images = {};
    const slim = jobs.map((job) => {
      if (!job || !job.imageDataUrl) return job;
      const id = imageIdFor(job.imageDataUrl);
      images[id] = job.imageDataUrl;
      const { imageDataUrl, ...rest } = job;
      return { ...rest, imageId: id };
    });
    return { jobs: slim, images };
  }
  const jobImageDataUrl = (job) => job.imageDataUrl || (job.imageId && queueImages[job.imageId]) || null;

  async function uploadImage(job) {
    let file;
    const dataUrl = jobImageDataUrl(job);
    if (dataUrl) file = dataUrlFile(dataUrl, job.imageFileName);
    else if (job.imageUrl) {
      const response = await fetch(job.imageUrl);
      if (!response.ok) throw new Error(`Image download failed (${response.status}).`);
      const blob = await response.blob();
      file = new File([blob], job.imageFileName || job.imageUrl.split("/").pop() || "image", { type: blob.type });
    }
    if (!file) return null;
    const form = new FormData();
    form.append("file", file);
    return { uploaded: await action("upload_file", null, form), fileName: file.name };
  }

  async function sendImage(chatId, job, send = action) {
    if (job.imageId && !jobImageDataUrl(job)) throw new Error("The image for this queue is missing (it was not saved). Start the run again.");
    if (!jobImageDataUrl(job) && !job.imageUrl) return;
    let upload;
    if (reuseUploadedFile()) {
      const key = uploadKey(job);
      if (!uploadedFiles.has(key)) {
        const pending = uploadImage(job);
        uploadedFiles.set(key, pending);
        pending.catch(() => { if (uploadedFiles.get(key) === pending) uploadedFiles.delete(key); });
      }
      upload = await uploadedFiles.get(key);
    } else {
      upload = await uploadImage(job);
    }
    if (!upload) return;
    await send("send_event", { chat_id: chatId, event: { type: "file", url: upload.uploaded.url, visibility: "all", alternative_text: upload.fileName } });
  }

  const runWasStopped = (runId) => unloading || stopRequested || runId !== activeRunId;

  async function sendCheckpointed(body, progress, key, save) {
    const saved = progress.events[key];
    if (saved?.done) return;
    if (saved?.dispatched) {
      const chat = await action("get_chat", { chat_id: body.chat_id });
      if (!(chat.thread?.events || []).some(event => event.custom_id === saved.id)) {
        throw new Error("Delivery could not be confirmed after widget reload; this chat was not resent. Check its history.");
      }
    } else {
      const entry = progress.events[key] = { id: saved?.id || crypto.randomUUID(), done: false, dispatched: false };
      await save();
      try {
        // Saved as "on its way" before it goes out. If that cannot be saved, it does not go out.
        await action("send_event", { ...body, event: { ...body.event, custom_id: entry.id } }, null, async () => {
          if (entry.dispatched) return;
          entry.dispatched = true;
          waitingToSend.add(entry.id);
          try { await save(); } catch (error) { if (!unloading) waitingToSend.delete(entry.id); entry.dispatched = false; throw error; }
        });
      } catch (error) {
        if (error.hold === "login" && error.action === "send_event" && error.notSent) entry.dispatched = false;
        throw error;
      }
    }
    progress.events[key].done = true;
    await save();
  }

  const retryableError = (error) => error?.name === "TypeError"
    || /failed to fetch|network|load failed|rate limited|timed? ?out|temporar|unavailable|busy|too many|\(5\d\d\)|\(429\)/i.test(String(error?.message || ""));

  // Answers with the reason when the chat has to wait until Resume, otherwise with nothing: then it is finished with.
  async function runJob(job, index, total, delay, runId) {
    const progress = journal.progress[index] ||= { events: {} };
    if (progress.done) return null;
    const runKey = journal.id;
    const save = () => saveRow(runKey, index, progress, runId);
    let held = null;
    let resumed = Boolean(progress.resumed);
    let temporarilyAddedAgent = Boolean(progress.added);
    let agentAccountId = progress.agentAccountId || "";
    let chatId = progress.chatId || "";
    let enteredChat = false;
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          if (job.imageId && !jobImageDataUrl(job)) throw new Error("The image for this queue is missing (it was not saved). Start the run again.");
          emit({ type: "PROGRESS", text: `Opening chat ${index + 1} of ${total}…`, progress: `${index + 1}/${total}`, log: `Opening ${job.url}`, logType: "info" });
          const chat = await resolveChat(job.url, runId);
          if (runWasStopped(runId)) throw new Error("Stopped by user");
          chatId = chat.chatId;
          auditContexts.set(chatId, { runId: runKey, requestedThreadId: chat.threadId || "" });
          progress.chatId = chatId;
          await save();
          if (progress.delivered || progress.deliveryFinished) {
            return;
          }
          // A saved resume belongs to this blast; preserve recovery of its unfinished delivery.
          if (chat.isActive === true && !resumed && !temporarilyAddedAgent && !enteredChat) {
            progress.skipped = "Chat is ongoing";
            auditEvent(chatId, "skip_ongoing", "skipped");
            progress.deliveryFinished = true;
            progress.done = true;
            await save();
            emit({ type: "PROGRESS", text: "Skipped: chat is ongoing", progress: `${index + 1}/${total}`, log: `Skipped: chat is ongoing — ${job.url}`, logType: "info" });
            return;
          }
          if (enteredChat) {
          } else if (chat.isActive !== true) {
            try {
              progress.resumed = true;
              resumed = true;
              await save();
              await action("resume_chat", { chat: { id: chat.chatId } });
              resumed = true;
            } catch (error) {
              // Certainly not opened by this blast: nothing to close, and if somebody else opens it meanwhile, it is theirs.
              if (error.hold === "storage" || (error.hold && error.notSent)) { progress.resumed = false; resumed = false; }
              if (!/already.+active|active.+already/i.test(error.message)) throw error;
            }
            enteredChat = true;
          } else {
            const agentIds = await currentAgentIds();
            const present = new Set((chat.users || []).map((user) => String(user?.id || "").toLowerCase()));
            if (!agentIds.some((id) => present.has(id.toLowerCase()))) {
              let added = "";
              let lastError = null;
              for (const id of agentIds) {
                try {
                  progress.added = true;
                  progress.agentAccountId = id;
                  await save();
                  await action("add_user_to_chat", { chat_id: chat.chatId, user_id: id, user_type: "agent", visibility: "all", ignore_requester_presence: true });
                  added = id;
                  break;
                } catch (error) {
                  lastError = error;
                  if (error.hold) { if (error.hold === "storage" || error.notSent) progress.added = false; throw error; }
                  if (/already/i.test(error.message)) { added = ""; break; }
                  if (!/user_id|not found/i.test(error.message)) throw error;
                }
              }
              if (!added && lastError && !/already/i.test(lastError.message)) { progress.added = false; throw lastError; }
              if (added) { agentAccountId = added; temporarilyAddedAgent = true; } else progress.added = false;
            }
            enteredChat = true;
          }
          for (let i = 0; i < job.messages.length; i += 1) {
            if (runWasStopped(runId)) throw new Error("Stopped by user");
            await sendCheckpointed({ chat_id: chat.chatId, event: { type: "message", text: job.messages[i], visibility: "all" } }, progress, `message:${i}`, save);
            if (i < job.messages.length - 1) await sleep(delay);
          }
          if (runWasStopped(runId)) throw new Error("Stopped by user");
          if (!progress.events.image?.done) await sendImage(chat.chatId, job, (_name, body) => sendCheckpointed(body, progress, "image", save));
          progress.delivered = true;
          await save();
          break;
        } catch (error) {
          if (runWasStopped(runId) || unloading || error.hold || attempt >= 3 || !retryableError(error)) throw error;
          emit({ type: "PROGRESS", text: `Chat ${index + 1}: retrying…`, progress: `${index + 1}/${total}`, log: `↻ Chat ${index + 1}: ${error.message}. Trying again (${attempt + 1}/3)`, logType: "info" });
          await sleep(2000 * attempt);
        }
      }
    } catch (error) {
      if (unloading) return null;
      const stopped = runWasStopped(runId) || error.message === "Stopped by user";
      if (error.hold && !stopped) held = error;
      else if (!stopped) recordFailures([{ job, index, stage: "LiveChat API", reason: error.message }]);
      if (!held) emit({
        type: "PROGRESS",
        text: stopped ? "Stopping…" : `Chat ${index + 1} failed`,
        progress: `${index + 1}/${total}`,
        log: stopped ? `■ Chat ${index + 1} stopped before completion` : `✗ Chat ${index + 1}: ${error.message}`,
        logType: stopped ? "info" : "err",
      });
    } finally {
      if (unloading) return null;
      const keep = async () => { try { await save(); } catch (error) { if (error.hold) held ||= error; } };
      if (!held) progress.deliveryFinished = true;
      await keep();
      // Without a login or a connection the chat cannot be closed now: that happens after Resume.
      if (held && held.hold !== "storage") return held;
      let cleanupFailed = false;
      if (temporarilyAddedAgent && chatId && agentAccountId) {
        try {
          await action("remove_user_from_chat", {
            chat_id: chatId,
            user_id: agentAccountId,
            user_type: "agent",
          });
          progress.added = false;
          await keep();
        } catch (error) { cleanupFailed = true; if (error.hold) held ||= error; }
      }
      if (resumed && chatId) {
        try {
          try {
            await action("deactivate_chat", { id: chatId, ignore_requester_presence: true });
          } catch (error) {
            if (error.hold) throw error;
            const current = await action("get_chat", { chat_id: chatId });
            if (current.thread?.active !== false) throw error;
          }
          const closed = await action("get_chat", { chat_id: chatId });
          if (closed.thread?.active === true) throw new Error("Chat is still active");
          progress.resumed = false;
          await keep();
        } catch (error) { cleanupFailed = true; if (error.hold) held ||= error; }
      }
      if (unloading) return null;
      progress.done = !cleanupFailed && !held;
      await keep();
      if (held) { progress.done = false; return runWasStopped(runId) ? null : held; }
      if (cleanupFailed) emit({ type: "PROGRESS", text: `Retrying cleanup for chat ${index + 1}…`, log: `Chat ${index + 1}: delivery finished; cleanup still pending`, logType: "info" });
      else if (progress.delivered) emit({ type: "PROGRESS", text: `Completed chat ${index + 1} of ${total}`, progress: `${index + 1}/${total}`, log: `✓ Chat ${index + 1} sent and cleaned up`, logType: "ok" });
      return null;
    }
  }

  // Pauses the whole run for a reason that is not one chat's fault. Resume continues with the same chats.
  function holdRun(error) {
    if (pauseRequested && heldFor === error.hold) return;
    heldFor = error.hold;
    const open = Object.values(journal?.progress || {}).filter((row) => row.resumed && !row.done).length;
    savePaused(true);
    setPaused(true);
    emit({ type: "PAUSED", text: HOLD_TEXT[error.hold] + (open ? ` ${open} chat${open === 1 ? " stays" : "s stay"} open until then.` : "") });
    if (error.hold === "login") renderConnection(oauthConfig);
    else void sendHistory(true);
  }

  async function runJobs(jobs, delay, concurrency, runId) {
    let cursor = 0;
    const rows = journal.progress;
    const runToEnd = async (job, index) => {
      let held = null;
      for (;;) {
        await waitWhilePaused();
        if (runWasStopped(runId)) break;
        held = await runJob(job, index, jobs.length, delay, runId);
        if (!held || runWasStopped(runId)) break;
        holdRun(held);
      }
      // Stopped while this chat was waiting for Resume: close it if this blast had opened it.
      const row = rows[index];
      if (held && !unloading && row?.resumed && row.chatId && token()) {
        try { await action("deactivate_chat", { id: row.chatId, ignore_requester_presence: true }); } catch (_) {}
      }
    };
    const linkQueues = new Map();
    const runInLinkOrder = async (job, index) => {
      const key = String(job.url || '').trim().toLowerCase();
      const previous = (linkQueues.get(key) || Promise.resolve()).catch(() => {});
      const current = previous.then(async () => {
        if (rows[index]?.done) return;
        await runToEnd(job, index);
      });
      linkQueues.set(key, current);
      try {
        await current;
      } finally {
        if (linkQueues.get(key) === current) linkQueues.delete(key);
      }
    };
    const worker = async () => {
      while (!runWasStopped(runId)) {
        await waitWhilePaused();
        if (runWasStopped(runId)) return;
        const index = cursor++;
        if (index >= jobs.length) return;
        await runInLinkOrder(jobs[index], index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, Math.max(1, concurrency || 1), jobs.length) }, worker));
    for (let attempt = 0; attempt < 3 && !runWasStopped(runId); attempt++) {
      const pending = jobs.map((job, index) => ({ job, index })).filter(({ index }) => !journal.progress[index]?.done);
      if (!pending.length) break;
      await sleep(1000 * (attempt + 1));
      for (const { job, index } of pending) {
        if (runWasStopped(runId)) return;
        await runToEnd(job, index);
      }
    }
    if (!unloading && runId === activeRunId) {
      if (jobs.some((_, index) => !journal.progress[index]?.done)) {
        savePaused(true);
        setPaused(true);
        recoveryIdle = true;
        void sendHistory(true);
        emit({ type: "PAUSED", text: "Messages processed; chat cleanup is pending. Resume retries cleanup only." });
        return;
      }
      await sendHistory(true);
      if (unloading || runId !== activeRunId) return;
      const finished = Object.values(rows);
      const counts = { sent: finished.filter((row) => row.delivered).length, skipped: finished.filter((row) => row.skipped).length };
      counts.failed = jobs.length - counts.sent - counts.skipped;
      const { id } = journal;
      sessionStorage.removeItem(journalKey());
      queueImages = {};
      journal = null;
      emit({ type: "DONE", stopped: stopRequested, counts });
      await forgetRun(id);
    }
  }

  function launchQueue(saved) {
    auditWarningShown = false;
    auditContexts.clear();
    recoveryIdle = false;
    heldFor = "";
    journal = saved;
    stopRequested = false;
    setPaused(Boolean(saved.paused));
    const runId = ++runSequence;
    activeRunId = runId;
    uploadedFiles.clear();
    const run = async () => {
      if (runWasStopped(runId)) return;
      const latest = savedQueue();
      if (!latest || latest.id !== saved.id) {
        journal = null;
        emit({ type: "DONE", stopped: false });
        return;
      }
      let run;
      try { run = await readQueue(latest); }
      catch (error) {
        if (runWasStopped(runId)) return;
        savePaused(true);
        setPaused(true);
        recoveryIdle = true;
        emit({ type: "PAUSED", text: `Paused: the saved list could not be read (${error?.message || error}). Press Resume to try again.` });
        return;
      }
      if (runWasStopped(runId)) return;
      if (!run) {
        sessionStorage.removeItem(journalKey());
        journal = null;
        emit({ type: "DONE", stopped: true, text: "The saved list is no longer in this browser. Check Blast history before you send it again." });
        return;
      }
      journal = run;
      journal.paused = pauseRequested;
      queueImages = run.images;
      const known = new Set(historyLines.map((line) => line.id));
      historyLines = [...run.lines.filter((line) => !known.has(line.id)), ...historyLines];
      historyChats = new Set(historyLines.map((line) => line.chatId));
      try { await runJobs(run.jobs, run.delay, run.concurrency, runId); }
      finally { if (!unloading && runId !== activeRunId) await sendHistory(true); }
    };
    const task = globalThis.navigator?.locks
      ? navigator.locks.request(`blast-delivery:${selectedAccount()}`, run)
      : run();
    task.catch(error => emit({ type: "ERROR", text: error.message }));
  }

  globalThis.__blastRestoreQueue = () => {
    const saved = savedQueue();
    if (saved && !token()) { emit({ type: "AUTH_REQUIRED" }); return; }
    if (saved && !journal) launchQueue(saved);
  };

  function connectAgent(client, authWindow = null) {
    const state = crypto.randomUUID();
    sessionStorage.setItem(STATE_KEY, state);
    sessionStorage.setItem(PENDING_ACCOUNT_KEY, client.key);
    sessionStorage.setItem(SELECTED_ACCOUNT_KEY, client.key);
    const redirectUri = oauthConfig.redirectUri || `${location.origin}/blast/oauth.html`;
    const url = new URL("https://accounts.livechat.com/");
    url.search = new URLSearchParams({ response_type: "token", client_id: client.clientId, redirect_uri: redirectUri, state, prompt: "consent" }).toString();
    if (authWindow && !authWindow.closed) authWindow.location.href = url.toString();
    else return window.open(url, "livechat-agent-oauth", "popup=yes,width=560,height=720");
    return authWindow;
  }

  async function accountForConnection(clients) {
    const workspaceAccount = detectedAccount();
    if (clients.some((client) => client.key === workspaceAccount)) return workspaceAccount;

    const typedFirstUrl = String(document.getElementById("bulkLinks")?.value || "")
      .split("\n")
      .map((value) => value.trim())
      .find(Boolean);
    const firstUrl = typedFirstUrl || (readArea("local").chatEntries || []).find((entry) => String(entry?.url || "").trim())?.url;
    if (firstUrl) {
      const detected = await detectAccountFromUrl(firstUrl);
      if (detected) {
        sessionStorage.setItem(SELECTED_ACCOUNT_KEY, detected);
        return detected;
      }
    }

    const connected = clients.filter((client) => Boolean(token(client.key)));
    if (connected.length === 1) return connected[0].key;

    const previous = validAccountKey(sessionStorage.getItem(SELECTED_ACCOUNT_KEY));
    return clients.some((client) => client.key === previous) ? previous : "";
  }

  let connectionExpiryTimer = null;
  function renderConnection(config) {
    const banner = document.getElementById("bridgeBanner");
    if (!banner) return;
    const clients = Array.isArray(config.clients) && config.clients.length
      ? config.clients
      : (config.clientId ? [{ key: "lc1", label: "LiveChat Account 1", clientId: config.clientId }] : []);
    const workspaceAccount = detectedAccount();
    const accountKey = selectedAccount();
    const client = clients.find((item) => item.key === accountKey);
    const connected = Boolean(token(accountKey));
    const missingWorkspaceClient = workspaceAccount && !clients.some((item) => item.key === workspaceAccount);
    clearTimeout(connectionExpiryTimer);
    if (connected) {
      banner.innerHTML = "";
      banner.style.display = "none";
      const expiresAt = Number(sessionStorage.getItem(accountStorageKey(TOKEN_EXPIRY_KEY, accountKey)) || 0);
      if (expiresAt > Date.now()) connectionExpiryTimer = setTimeout(() => renderConnection(oauthConfig), Math.min(expiresAt - Date.now() + 1000, 2 ** 31 - 1));
      return;
    }
    banner.style.display = "";
    const accountLabel = workspaceAccount === "lc2" ? "LiveChat Account 2 (LC2)" : "LiveChat Account 1 (LC1)";
    const connectionNote = connected
      ? ""
      : missingWorkspaceClient
        ? `${accountLabel} OAuth is not configured. Add ${workspaceAccount === "lc2" ? "LIVECHAT_CLIENT_ID_2" : "LIVECHAT_CLIENT_ID"} in Cloudflare Pages.`
        : !clients.length
          ? "LiveChat OAuth has not been configured yet."
          : workspaceAccount
            ? `Ready to connect to ${accountLabel}.`
            : "Detected automatically from this workspace or the first chat link.";
    banner.innerHTML = `<div class="connection-card${connected ? " is-connected" : ""}"><div class="connection-state"><span class="connection-dot"></span><div class="connection-copy"><div class="connection-title">${workspaceAccount ? accountLabel : "LiveChat Account"}</div>${connectionNote ? `<div class="connection-note">${connectionNote}</div>` : ""}</div></div><div class="connection-controls"><button id="agentConnectBtn" class="connection-button">${connected ? "Reconnect" : "Connect"}</button></div></div>`;
    const button = document.getElementById("agentConnectBtn");
    button.disabled = !clients.length || Boolean(missingWorkspaceClient);
    button.style.opacity = button.disabled ? ".45" : "1";
    button.addEventListener("click", async () => {
      const authWindow = window.open("about:blank", "livechat-agent-oauth", "popup=yes,width=560,height=720");
      if (!authWindow) {
        const note = banner.querySelector(".connection-note");
        if (note) note.textContent = "The sign-in window was blocked. Allow pop-ups for this app, then try Connect again.";
        return;
      }
      button.disabled = true;
      button.textContent = "Detecting…";
      try {
        const detectedKey = await accountForConnection(clients);
        const detectedClient = clients.find((item) => item.key === detectedKey);
        if (!detectedClient) {
          authWindow.close();
          const note = banner.querySelector(".connection-note");
          if (note) note.textContent = workspaceAccount
            ? `${workspaceAccount === "lc2" ? "LiveChat Account 2 (LC2)" : "LiveChat Account 1 (LC1)"} OAuth is not configured. Add ${workspaceAccount === "lc2" ? "LIVECHAT_CLIENT_ID_2" : "LIVECHAT_CLIENT_ID"} in Cloudflare Pages.`
            : "Paste one customer link below, then press Connect again so this LiveChat Account can be detected.";
          const linksInput = document.getElementById("bulkLinks");
          if (!workspaceAccount) {
            linksInput?.scrollIntoView({ behavior: "smooth", block: "center" });
            linksInput?.focus();
          }
          button.textContent = "Connect";
          button.disabled = false;
          return;
        }
        sessionStorage.setItem(SELECTED_ACCOUNT_KEY, detectedKey);
        connectAgent(detectedClient, authWindow);
      } catch (_) {
        authWindow.close();
        const note = banner.querySelector(".connection-note");
        if (note) note.textContent = "Could not detect this LiveChat Account. Paste a valid customer link and try again.";
        button.textContent = "Connect";
        button.disabled = false;
      }
    });
  }

  let oauthConfig = { configured: false, clients: [], clientId: "", redirectUri: "" };
  window.addEventListener("storage", (event) => {
    if (event.storageArea === sessionStorage && event.key === DETECTED_ACCOUNT_KEY) renderConnection(oauthConfig);
  });
  window.addEventListener("message", (event) => {
    const callbackOrigin = oauthConfig.redirectUri ? new URL(oauthConfig.redirectUri).origin : location.origin;
    if (event.origin !== callbackOrigin || event.data?.source !== "ca-livechat-oauth") return;
    if (event.data.state !== sessionStorage.getItem(STATE_KEY)) return;
    if (event.data.type === "SUCCESS") {
      const accountKey = sessionStorage.getItem(PENDING_ACCOUNT_KEY) || selectedAccount();
      sessionStorage.setItem(accountStorageKey(TOKEN_KEY, accountKey), event.data.token);
      sessionStorage.setItem(accountStorageKey(TOKEN_EXPIRY_KEY, accountKey), String(event.data.expiresAt));
      sessionStorage.setItem(SELECTED_ACCOUNT_KEY, accountKey);
      renderConnection(oauthConfig);
    } else emit({ type: "ERROR", text: event.data.error || "LiveChat authorization failed." });
  });
  fetch("/livechat-oauth-config", { cache: "no-store" }).then((response) => response.json()).then((config) => { oauthConfig = config; renderConnection(config); }).catch(() => renderConnection(oauthConfig));

  globalThis.chrome = {
    storage: { local: area("local"), sync: area("sync"), onChanged: { addListener(fn) { storageListeners.push(fn); } } },
    runtime: {
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      openOptionsPage() { location.href = "settings.html"; },
      sendMessage(message) {
        if (message?.type === "STOP") {
          const id = journal?.id || savedQueue()?.id;
          sessionStorage.removeItem(journalKey());
          sessionStorage.removeItem(imagesKey());
          journal = null;
          if (id) void forgetRun(id);
          stopRequested = true;
          activeRunId = ++runSequence;
          setPaused(false);
        }
        if (message?.type === "PAUSE" && !stopRequested) {
          savePaused(true);
          setPaused(true);
          emit({ type: "PAUSED" });
          void sendHistory(true);
        }
        if (message?.type === "RESUME" && !stopRequested) {
          savePaused(false);
          if (heldFor === "login") renderConnection(oauthConfig);
          heldFor = "";
          setPaused(false);
          if (recoveryIdle && journal) launchQueue(journal);
          emit({ type: "RESUMED" });
        }
        if (message?.type === "LOG_FAILURES") recordFailures((message.failures || []).map((failure) => ({ ...failure, stage: failure.stage || "queue validation", reason: failure.reason || "Invalid queue item" })));
        if (message?.type === "START") {
          if (!token()) {
            setTimeout(() => emit({ type: "AUTH_REQUIRED" }), 0);
          } else {
            if (journal) return Promise.resolve();
            const packed = dedupeJobImages(message.jobs || []);
            const run = { id: newSaveId(), jobs: packed.jobs, images: packed.images, delay: Number(message.delay) || 0, concurrency: Number(message.concurrency) || 1, progress: {}, paused: false };
            journal = run;
            stopRequested = false;
            recoveryIdle = false;
            setPaused(false);
            const startId = ++runSequence;
            activeRunId = startId;
            // The whole list is stored before the first chat is opened.
            saveRun(run).then(() => {
              if (runWasStopped(startId)) return forgetRun(run.id);
              run.paused = pauseRequested;
              pointTo(run);
              void dropOldSaves(run.id).catch(() => {});
              launchQueue(run);
            }).catch((error) => {
              if (runWasStopped(startId)) return;
              journal = null;
              void forgetRun(run.id);
              emit({ type: "ERROR", text: `Cannot save recoverable queue: ${error?.message || error}. Nothing was sent.` });
              emit({ type: "DONE", stopped: true });
            });
          }
        }
        return Promise.resolve();
      },
    },
  };
})();
