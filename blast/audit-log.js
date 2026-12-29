(() => {
  const form = document.getElementById("auditSearchForm");
  const status = document.getElementById("auditStatus");
  const results = document.getElementById("auditResults");
  const more = document.getElementById("auditMore");
  let chatId = "", accountKey = "", cursor = null, rows = [], busy = false;
  const field = id => document.getElementById(id);
  const filterIds = ["auditAgent", "auditAction", "auditOutcome", "auditFrom", "auditTo", "auditText"];
  const labels = { send_event: "Send message", resume_chat: "Reopen chat", deactivate_chat: "Close chat", skip_ongoing: "Skip ongoing chat", add_user_to_chat: "Add agent", remove_user_from_chat: "Remove agent", failed_or_unknown: "Failed or unknown", accepted: "Accepted", attempt: "Attempt", skipped: "Skipped" };
  let request = null, generation = 0;
  function filtered() {
    const agent = field("auditAgent").value.trim().toLowerCase(), text = field("auditText").value.trim().toLowerCase();
    const from = field("auditFrom").value, to = field("auditTo").value;
    return rows.filter(item => {
      const day = new Date(item.at + 8 * 3600000).toISOString().slice(0, 10);
      return (!agent || String(item.agent).toLowerCase().includes(agent))
        && (!field("auditAction").value || item.action === field("auditAction").value)
        && (!field("auditOutcome").value || item.outcome === field("auditOutcome").value)
        && (!from || day >= from) && (!to || day <= to)
        && (!text || [item.requestedThreadId, item.runId, item.messageId].some(value => String(value || "").toLowerCase().includes(text)));
    });
  }
  function render() {
    results.replaceChildren();
    const table = document.createElement("table");
    const header = table.insertRow();
    for (const name of ["Time (MY)", "Agent account", "Action", "Result", "Queued thread", "Run", "Message ID"]) {
      const th = document.createElement("th"); th.textContent = name; header.append(th);
    }
    const visible = filtered();
    field("auditCount").textContent = visible.length + " matching / " + rows.length + " loaded entries. Filters apply to loaded entries only; load older entries to search further back.";
    field("auditExport").disabled = !visible.length;
    for (const item of visible) {
      const row = table.insertRow(); row.dataset.outcome = item.outcome;
      for (const value of [new Date(item.at).toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur" }), item.agent, labels[item.action] || item.action, labels[item.outcome] || item.outcome, item.requestedThreadId, item.runId, item.messageId]) {
        row.insertCell().textContent = value || "—";
      }
    }
    results.append(table);
  }
  async function search(append) {
    if (busy) return;
    busy = true; more.disabled = true; field("auditSearch").disabled = true;
    const current = ++generation; const controller = new AbortController(); request = controller;
    let timeout = setTimeout(() => controller.abort(), 15000);
    try {
      if (!append) {
        cursor = null; rows = []; render(); more.hidden = true;
        accountKey = document.getElementById("auditAccount").value;
        const input = document.getElementById("auditChat").value.trim();
        chatId = input;
        if (/^https?:/i.test(input)) {
          const url = new URL(input);
          if (url.hostname !== "my.livechatinc.com") throw new Error("Use a LiveChat chat link or chat ID.");
          chatId = url.pathname.match(/^\/chats\/([^/]+)/)?.[1] || "";
        }
        if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(chatId)) throw new Error("Enter a chat ID or a /chats/ link.");
        cursor = null; rows = []; render(); more.hidden = true;
      }
      status.textContent = "Loading history…";
      // The server looks through the saved groups a part at a time: ask on until it has seen them all.
      do {
        clearTimeout(timeout); timeout = setTimeout(() => controller.abort(), 15000);
        const response = await fetch("/blast-audit", {
          method: "POST", headers: { "Content-Type": "application/json", "x-scan-key": document.getElementById("auditAdminKey").value.trim() },
          body: JSON.stringify({ operation: "search", chatId, accountKey, cursor }), signal: controller.signal,
        });
        const data = await response.json();
        if (current !== generation) return;
        if (!response.ok || !data.ok) throw new Error(data.error || "History unavailable");
        rows.push(...data.events); cursor = data.cursor;
      } while (String(cursor || "").startsWith("group:"));
      render(); more.hidden = !cursor;
      status.textContent = rows.length ? `${rows.length} entries for ${chatId}` : "No recorded history found for this chat in this workspace.";
    } catch (error) { if (current === generation) status.textContent = error.name === "AbortError" ? "Search timed out. Please try again." : error.message; }
    finally { clearTimeout(timeout); if (current === generation) { busy = false; more.disabled = false; field("auditSearch").disabled = false; request = null; } }
  }
  filterIds.forEach(id => field(id).addEventListener("input", render));
  field("auditReset").addEventListener("click", () => { filterIds.forEach(id => { field(id).value = ""; }); render(); });
  field("auditClear").addEventListener("click", () => {
    generation++; request?.abort(); request = null; busy = false;
    field("auditAdminKey").value = ""; rows = []; cursor = null; chatId = ""; accountKey = "";
    more.hidden = true; more.disabled = false; field("auditSearch").disabled = false; render();
    status.textContent = "Locked. Enter the admin key to search again.";
  });
  field("auditExport").addEventListener("click", () => {
    const quote = value => '"' + String(value ?? "").replace(/^[\s]*[=+@-]/, match => "'" + match).replace(/"/g, '""') + '"';
    const data = [["Time (MY)", "Workspace", "Chat", "Agent", "Action", "Result", "Queued thread", "Run", "Message ID"], ...filtered().map(item => [new Date(item.at).toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur" }), accountKey, chatId, item.agent, item.action, item.outcome, item.requestedThreadId, item.runId, item.messageId])];
    const url = URL.createObjectURL(new Blob(["\ufeff" + data.map(row => row.map(quote).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = "blast-history-" + accountKey + "-" + chatId + ".csv"; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  render();
  form.addEventListener("submit", event => { event.preventDefault(); void search(false); });
  more.addEventListener("click", () => { void search(true); });
})();
