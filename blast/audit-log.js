(() => {
  const form = document.getElementById("auditSearchForm");
  const status = document.getElementById("auditStatus");
  const results = document.getElementById("auditResults");
  const more = document.getElementById("auditMore");
  let chatId = "", accountKey = "", cursor = null, rows = [], busy = false;
  function render() {
    results.replaceChildren();
    const table = document.createElement("table");
    const header = table.insertRow();
    for (const name of ["Time (MY)", "Agent account", "Action", "Result", "Queued thread", "Run", "Message ID"]) {
      const th = document.createElement("th"); th.textContent = name; header.append(th);
    }
    for (const item of rows) {
      const row = table.insertRow();
      for (const value of [new Date(item.at).toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur" }), item.agent, item.action, item.outcome, item.requestedThreadId, item.runId, item.messageId]) {
        row.insertCell().textContent = value || "—";
      }
    }
    results.append(table);
  }
  async function search(append) {
    if (busy) return;
    busy = true; more.disabled = true;
    try {
      if (!append) {
        accountKey = document.getElementById("auditAccount").value;
        const input = document.getElementById("auditChat").value.trim();
        chatId = input;
        if (/^https?:/i.test(input)) {
          const url = new URL(input);
          if (url.hostname !== "my.livechatinc.com") throw new Error("Use a LiveChat chat link or chat ID.");
          chatId = url.pathname.match(/^\/chats\/([^/]+)/)?.[1] || "";
        }
        if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(chatId)) throw new Error("Enter a chat ID or a /chats/ link.");
        cursor = null; rows = []; results.replaceChildren(); more.hidden = true;
      }
      status.textContent = "Loading history…";
      const response = await fetch("/blast-audit", {
        method: "POST", headers: { "Content-Type": "application/json", "x-scan-key": document.getElementById("auditAdminKey").value.trim() },
        body: JSON.stringify({ operation: "search", chatId, accountKey, cursor }), signal: AbortSignal.timeout(15000),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "History unavailable");
      rows.push(...data.events); cursor = data.cursor;
      render(); more.hidden = !cursor;
      status.textContent = rows.length ? `${rows.length} entries for ${chatId}` : "No recorded history found for this chat in this workspace.";
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; more.disabled = false; }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void search(false); });
  more.addEventListener("click", () => { void search(true); });
})();
