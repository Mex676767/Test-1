(() => {
  // Admin-only report: chats kept out of Customer Approaching on purpose (confirmed Non-VVIP, or the customer gave
  // no ID). Reads the exclusion records through /crosscheck (no key); nothing is saved or changed.
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const LICENSE_LABEL = { lc1: "License 1", lc2: "License 2" };
  const REASONS = ["Non-VVIP", "No ID"];
  const RETRY_WAITS = [3000, 8000];
  const DAY_MS = 86_400_000;
  const num = (value) => Number(value || 0).toLocaleString("en-US");
  const klDay = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let busy = false;

  function setStatus(text, kind = "") { $("exStatus").textContent = text; $("exStatus").className = `bonus-admin-status ${kind}`; }

  async function page(cursor) {
    const response = await fetch("/crosscheck", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ step: "exclusions", cursor }),
    });
    const data = await response.json().catch(() => null);
    if (!data) throw Object.assign(new Error(`The server answered HTTP ${response.status}.`), { status: response.status });
    if (!data.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status });
    return data;
  }

  async function pageWithRetry(cursor) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await page(cursor); }
      catch (err) {
        if ([400, 401, 403, 404, 405].includes(err.status) || attempt >= RETRY_WAITS.length) throw err;
        setStatus(`The server is busy (${err.message}). Trying again in ${RETRY_WAITS[attempt] / 1000}s…`);
        await sleep(RETRY_WAITS[attempt]);
      }
    }
  }

  function allDays(from, last) {
    const days = [];
    for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${last}T00:00:00Z`); ms += DAY_MS) days.push(new Date(ms).toISOString().slice(0, 10));
    return days;
  }

  // rows: [label, Non-VVIP, No ID]; a total column is added.
  function table(rows, firstHead) {
    if (!rows.length) return `<p class="bonus-admin-help">None.</p>`;
    const head = [firstHead, ...REASONS, "Total"];
    return `<table class="tc-table"><thead><tr>${head.map((h, i) => `<th${i ? ' class="num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(([label, a, b]) => `<tr><td>${esc(label)}</td><td class="num">${num(a)}</td><td class="num">${num(b)}</td><td class="num">${num(a + b)}</td></tr>`).join("")}</tbody></table>`;
  }

  function grouped(items, keyOf) {
    const map = new Map();
    for (const item of items) {
      const key = keyOf(item);
      const row = map.get(key) || [key, 0, 0];
      row[1 + REASONS.indexOf(item.reason)] += 1;
      map.set(key, row);
    }
    return [...map.values()];
  }
  const byTotal = (a, b) => (b[1] + b[2]) - (a[1] + a[2]) || String(a[0]).localeCompare(String(b[0]));

  function render(items, days) {
    const of = (reason) => items.filter((item) => item.reason === reason).length;
    const perDay = new Map(grouped(items, (item) => klDay(item.time)).map((row) => [row[0], row]));
    const licenses = grouped(items, (item) => LICENSE_LABEL[item.account] || item.account).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    $("exResults").innerHTML = `
      <article class="tc-result">
        <div class="tc-big"><strong>${num(items.length)}</strong> chats not stored in Customer Approaching</div>
        <table class="tc-table"><tbody>
          <tr><td>Non-VVIP (a lookup found no P&amp;L match)</td><td class="num">${num(of("Non-VVIP"))}</td></tr>
          <tr><td>No ID (the customer gave no username or UID)</td><td class="num">${num(of("No ID"))}</td></tr>
        </tbody></table>
        <h4>Per license</h4>${table(licenses, "License")}
        <h4>Per day (Kuala Lumpur time)</h4>${table(days.map((day) => perDay.get(day) || [day, 0, 0]), "Day")}
        <h4>Per agent</h4>${table(grouped(items, (item) => item.agent || "(no agent name)").sort(byTotal), "Agent")}
        <h4>Per brand</h4>${table(grouped(items, (item) => item.brand || "(brand not known)").sort(byTotal), "Brand")}
      </article>`;
  }

  async function count() {
    if (busy) return;
    const from = $("exFrom").value;
    const last = $("exTo").value;
    const accounts = ["lc1", "lc2"].filter((key) => $(`ex_${key}`).checked);
    if (!from || !last || last < from) return setStatus("Choose a first day and a last day that is not earlier.", "error");
    if (!accounts.length) return setStatus("Choose at least one license.", "error");
    busy = true; $("exRun").disabled = true; $("exResults").innerHTML = "";
    try {
      const items = [];
      let cursor = "";
      let read = 0;
      do {
        const data = await pageWithRetry(cursor);
        if (data.configured === false) return setStatus("Exclusion records are not available (the UNKNOWN_TICKS store is not set in Cloudflare).", "error");
        for (const item of data.exclusions || []) {
          read += 1;
          const day = klDay(item.time);
          if (day >= from && day <= last && accounts.includes(item.account) && REASONS.includes(item.reason)) items.push(item);
        }
        cursor = data.next;
        if (cursor) setStatus(`${num(read)} records read so far…`);
      } while (cursor);
      render(items, allDays(from, last));
      setStatus(`Finished. ${num(read)} records read, ${num(items.length)} in the chosen dates.`, "success");
    } catch (err) {
      setStatus(err.message, "error");
    } finally {
      busy = false; $("exRun").disabled = false;
    }
  }

  const today = klDay(Date.now());
  $("exFrom").value = today;
  $("exTo").value = today;
  $("exRun").addEventListener("click", count);
})();
