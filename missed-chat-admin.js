(() => {
  // Admin-only report: missed chats (VR-MC-01). /livechat-missed-chats judges one archive page at a time; this page adds
  // them up and takes out the chats known to be Non-VVIP or without an ID (the records behind the count above).
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const LICENSE_LABEL = { lc1: "License 1", lc2: "License 2" };
  const RETRY_WAITS = [5000, 15000, 30000, 60_000, 120_000]; // a month is an hour of reading: wait out a busy LiveChat
  const PAGE_GAP_MS = 1000; // LiveChat's request limit is shared with every agent
  const DAY_MS = 86_400_000;
  const MAX_DAYS = 31;
  const REASON_KEY = { "Non-VVIP": "nonVvip", "No ID": "noId" };
  const num = (value) => Number(value || 0).toLocaleString("en-US");
  const klDay = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
  const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const dmy = (day) => day.split("-").reverse().join("/");
  const SWITCH_KEY = "missedChat:leaveOutMaintenance";
  let stopRequested = false;
  let busy = false;

  function setStatus(text, kind = "") { $("mcStatus").textContent = text; $("mcStatus").className = `bonus-admin-status ${kind}`; }

  async function post(url, body) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const data = await response.json().catch(() => null);
        if (!data?.ok) throw Object.assign(new Error(data?.error || `The server answered HTTP ${response.status}.`), { status: response.status });
        return data;
      } catch (err) {
        if ([400, 401, 403, 404, 405].includes(err.status) || attempt >= RETRY_WAITS.length || stopRequested) throw err;
        setStatus(`Busy (${err.message}). Trying again in ${RETRY_WAITS[attempt] / 1000}s…`);
        await sleep(RETRY_WAITS[attempt]);
      }
    }
  }

  // Chats recorded as Non-VVIP or No ID: "lc1:<thread>" -> reason.
  async function excludedChats() {
    const map = new Map();
    let cursor = "";
    do {
      const data = await post("/crosscheck", { step: "exclusions", cursor });
      if (data.configured === false) throw new Error("the records are not available");
      for (const item of data.exclusions || []) if (REASON_KEY[item.reason]) map.set(`${item.account}:${item.threadId || `c-${item.chatId}`}`, REASON_KEY[item.reason]);
      cursor = data.next;
    } while (cursor);
    return map;
  }

  function add(run, data, excluded) {
    run.chats += data.chats;
    for (const [key, count] of Object.entries(data.notCounted || {})) run.notCounted[key] = (run.notCounted[key] || 0) + count;
    const seen = new Set();
    for (const finding of data.findings || []) {
      const reason = excluded.get(`${finding.accountKey}:${finding.threadId}`) || excluded.get(`${finding.accountKey}:c-${finding.chatId}`);
      if (!reason) { run.findings.push(finding); continue; }
      if (!seen.has(finding.threadId)) run.notCounted[reason] = (run.notCounted[reason] || 0) + 1;
      seen.add(finding.threadId);
    }
  }

  const NUMBER_HEADS = new Set(["No reply before the chat closed", "Reassigned after 1 minute", "Total", "Minutes", "Chats"]);
  function table(head, rows) {
    if (!rows.length) return `<p class="bonus-admin-help">None.</p>`;
    return `<table class="tc-table"><thead><tr>${head.map((h) => `<th${NUMBER_HEADS.has(h) ? ' class="num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.join("")}</tr>`).join("")}</tbody></table>`;
  }
  const td = (value) => `<td>${esc(value)}</td>`;
  const tdNum = (value) => `<td class="num">${num(value)}</td>`;
  const link = (item) => `<td><a href="https://my.livechatinc.com/archives/${encodeURIComponent(item.threadId)}" target="_blank" rel="noopener">${esc(item.threadId)}</a><br>${esc(LICENSE_LABEL[item.accountKey])}</td>`;
  const chatRows = (items) => items.slice().sort((a, b) => a.customerAt.localeCompare(b.customerAt)).map((item) => [
    td(item.agent), link(item), td(item.customerAt), td(item.endAt.slice(11)), tdNum(item.minutes), td(item.why), td(item.lastMessage),
  ]);
  const CHAT_HEAD = ["Agent", "Chat", "Customer waiting since", "Closed / reassigned", "Minutes", "Why", "Customer's last message"];

  function render(run, complete) {
    const missed = run.findings.filter((item) => item.verdict === "missed");
    const check = run.findings.filter((item) => item.verdict === "check");
    const agents = new Map();
    for (const item of missed) {
      const row = agents.get(item.agent) || [item.agent, 0, 0];
      row[item.kind === "autoAssign" ? 2 : 1] += 1;
      agents.set(item.agent, row);
    }
    const perAgent = [...agents.values()].sort((a, b) => (b[1] + b[2]) - (a[1] + a[2]) || a[0].localeCompare(b[0]));
    const reasons = Object.entries(run.notCounted).sort((a, b) => b[1] - a[1]);
    $("mcResults").innerHTML = `
      <article class="tc-result">
        ${complete ? "" : `<p class="tc-bad">Partial: the numbers below are only the part read so far.</p>`}
        ${run.warning ? `<p class="tc-warn">${esc(run.warning)}</p>` : ""}
        <div class="tc-big"><strong id="mcMissed">${num(missed.length)}</strong> missed chats</div>
        <p class="bonus-admin-help">${num(run.chats)} archived chats read. Only agents whose name starts with “R.” are counted. <span id="mcCheck">${num(check.length)}</span> more to check by a person. A chat can count for two agents: one who let it be reassigned, and one who did not reply before it closed. ${run.maintenance.from ? `Maintenance chats left out from ${dmy(run.maintenance.from)}${run.maintenance.to ? ` to ${dmy(run.maintenance.to)}` : ""}.` : "Maintenance chats are included (switch off)."}</p>
        <h4>Per agent</h4>${table(["Agent", "No reply before the chat closed", "Reassigned after 1 minute", "Total"], perAgent.map(([agent, a, b]) => [td(agent), tdNum(a), tdNum(b), tdNum(a + b)]))}
        <h4>Missed chats</h4>${table(CHAT_HEAD, chatRows(missed))}
        <h4>To check (not counted)</h4>${table(CHAT_HEAD, chatRows(check))}
        <details><summary>Why the other chats are not counted</summary>${table(["Reason", "Chats"], reasons.map(([key, count]) => [td(run.reasons[key] || key), tdNum(count)]))}</details>
      </article>`;
  }

  async function count() {
    if (busy) return;
    const from = $("mcFrom").value;
    const last = $("mcTo").value;
    const accounts = ["lc1", "lc2"].filter((key) => $(`mc_${key}`).checked);
    if (!from || !last || last < from) return setStatus("Choose a first day and a last day that is not earlier.", "error");
    if ((Date.parse(last) - Date.parse(from)) / DAY_MS >= MAX_DAYS) return setStatus(`Choose at most ${MAX_DAYS} days at a time.`, "error");
    if (!accounts.length) return setStatus("Choose at least one license.", "error");
    const maintenance = $("mcMaintOn").checked ? { from: $("mcMaintFrom").value, to: $("mcMaintTo").value } : { from: "", to: "" };
    if ($("mcMaintOn").checked && !maintenance.from) return setStatus("Choose the first maintenance day, or turn the maintenance switch off.", "error");
    if (maintenance.to && maintenance.to < maintenance.from) return setStatus("The last maintenance day is earlier than the first.", "error");
    const ask = { from, to: dayAfter(last), maintenanceFrom: maintenance.from, maintenanceTo: maintenance.to };
    busy = true; stopRequested = false;
    $("mcRun").disabled = true; $("mcStop").disabled = false; $("mcResults").innerHTML = "";
    const run = { chats: 0, findings: [], notCounted: {}, reasons: {}, warning: "", maintenance };
    let started = false;
    try {
      setStatus("Reading the Non-VVIP / No ID records…");
      let excluded = new Map();
      try { excluded = await excludedChats(); }
      catch (err) { run.warning = `The Non-VVIP / No ID records could not be read (${err.message}), so such chats may be in the lists below.`; }
      for (const accountKey of accounts) {
        let pageId = "";
        let read = 0;
        const began = Date.now();
        do {
          if (stopRequested) break;
          if (started) await sleep(PAGE_GAP_MS);
          const data = await post("/livechat-missed-chats", { ...ask, accountKey, pageId });
          started = true;
          run.reasons = data.reasons;
          add(run, data, excluded);
          for (const chat of data.pending || []) {
            if (stopRequested) break;
            await sleep(PAGE_GAP_MS);
            add(run, await post("/livechat-missed-chats", { ...ask, accountKey, step: "chat", ...chat }), excluded);
          }
          read += data.chats + (data.pending || []).length;
          pageId = data.nextPageId;
          render(run, false);
          const left = data.found > read && read ? Math.ceil((Date.now() - began) / read * (data.found - read) / 60_000) : 0;
          setStatus(`${LICENSE_LABEL[accountKey]}: ${num(read)} chats read${data.found ? ` of about ${num(data.found)}` : ""}${left ? `, about ${left} min left for this license` : ""}…`);
        } while (pageId);
      }
      render(run, !stopRequested);
      setStatus(stopRequested ? "Stopped. The numbers are only the part read so far." : "Finished.", stopRequested ? "" : "success");
    } catch (err) {
      if (started) render(run, false);
      setStatus(`Stopped early: ${err.message}`, "error");
    } finally {
      busy = false; $("mcRun").disabled = false; $("mcStop").disabled = true;
    }
  }

  // The switch is remembered in this browser; storage can be blocked (private windows), then it is simply on.
  function showMaintenance() { $("mcMaintDates").classList.toggle("hidden", !$("mcMaintOn").checked); }
  try { if (localStorage.getItem(SWITCH_KEY) === "off") $("mcMaintOn").checked = false; } catch (_) { }
  $("mcMaintOn").addEventListener("change", () => {
    try { localStorage.setItem(SWITCH_KEY, $("mcMaintOn").checked ? "on" : "off"); } catch (_) { }
    showMaintenance();
  });
  showMaintenance();

  const today = klDay(Date.now());
  $("mcFrom").value = today;
  $("mcTo").value = today;
  $("mcRun").addEventListener("click", count);
  $("mcStop").addEventListener("click", () => { stopRequested = true; setStatus("Stopping after the current page…"); });
})();
