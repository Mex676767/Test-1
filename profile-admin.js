// Admin page: the "Player Profile" section. Uses the page's LiveChat sign-in; the server checks on every request that the
// login is a LiveChat admin or a Leader, so hiding things here is only for show.
(() => {
  const el = (id) => document.getElementById(id);
  const { esc, dateTime } = PgFeatures;
  const SWITCHES = [["read", "Read name and SW from the profile"], ["write", "Write claims and links to the profile"]];
  const TABLES = { TC: "Player Profile - TC", ZYRA: "Player Profile - ZYRA" };
  let data = null, asking = "", busy = false, lastLogin = "";

  const say = (text, kind = "") => { el("ppStatus").textContent = text; el("ppStatus").className = `bonus-admin-status ${kind}`; };
  function logins() {
    return Object.keys(GROUP_LICENSES).map((accountKey) => ({ accountKey, agentToken: savedLiveChatToken(accountKey) })).filter((login) => login.agentToken).sort((a, b) => (b.accountKey === lastLogin) - (a.accountKey === lastLogin));
  }
  async function send(action, extra) {
    const signedIn = logins();
    if (!signedIn.length) throw new Error("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
    let answer;
    // Somebody signed in to both licenses may be an admin or a Leader on only one of them.
    for (const login of signedIn) {
      const response = await fetch("/player-profile-admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...login, action, ...extra }), signal: AbortSignal.timeout(75_000) })
        .catch(() => { throw new Error("The server did not answer. Press Refresh to see the current state."); });
      answer = await response.json();
      if (!answer.notAdmin && !answer.loginRequired) { lastLogin = login.accountKey; break; }
    }
    if (!answer.ok) throw Object.assign(new Error(answer.error || "The request failed."), answer);
    return answer;
  }
  async function run(action, extra = {}, done = "") {
    if (busy) return;
    busy = true;
    say(action === "list" ? "Loading…" : "Saving…");
    try {
      data = await send(action, extra);
      asking = "";
      say(data.message ? `Not solved: ${data.message}` : done || `Signed in as ${data.you}.`, data.message ? "error" : "success");
    } catch (error) {
      if (error.notAdmin || error.loginRequired || action === "list") data = null;
      say(error.message, "error");
    } finally { busy = false; draw(); }
    if (data && ["list", "switch"].includes(action)) { if (data.switches.read.on) void loadPlayers(); else { list = null; drawPlayers(); } }
  }

  const confirmBox = (id, question, yes) => (asking === id ? `<div class="pg-confirm"><span>${question}</span><button type="button" class="secondary-btn" data-pp-no>Cancel</button><button type="button" class="secondary-btn" data-pp-yes="${esc(id)}">${yes}</button></div>` : "");
  function draw() {
    el("ppBody").hidden = !data;
    if (!data) { list = null; return; }
    el("ppCatchUp").innerHTML = data.catchUp ? `<p class="pp-catchup"><strong>Run the top-up to catch up.</strong> Claims were not written to the profile from ${dateTime(data.catchUp.from)} to ${dateTime(data.catchUp.to)}. Command: <span class="mono">node scripts/profile-topup.mjs --top-up</span></p>` : "";
    el("ppSwitches").innerHTML = SWITCHES.map(([name, label]) => {
      const { on, by, at } = data.switches[name];
      const turn = on ? "OFF" : "ON";
      return `<div class="bonus-config-row"><div><div class="bonus-config-title">${label} <span class="${on ? "pg-live" : ""}">${on ? "ON" : "OFF"}</span></div>
        <div class="bonus-config-meta">${at ? `Turned ${on ? "ON" : "OFF"} by ${esc(by)}, ${dateTime(at)}` : "Never turned ON"}</div></div>
        <div class="bonus-config-actions"><button type="button" class="secondary-btn" data-pp-ask="switch:${name}">Turn ${turn}</button></div>
        ${confirmBox(`switch:${name}`, `Turn ${turn} “${label}”?`, `Yes, turn ${turn}`)}</div>`;
    }).join("");
    el("ppTables").innerHTML = `<p class="bonus-admin-help">Old claims saved as already applied: ${data.seeded ? `${data.seeded.claims}, ${dateTime(data.seeded.at)}` : "not yet"}.${data.waiting ? ` ${data.waiting} change(s) wait to be sent to the profile server.` : ""}</p>`
      + data.tables.map((table) => `<p class="bonus-admin-help${table.warning ? " pp-warning" : ""}">${TABLES[table.group]}: ${table.rows === null ? "not counted yet" : `${table.rows.toLocaleString("en-US")} rows, counted ${dateTime(table.at)}`}${table.warning ? ". More than 18,000 rows: Lark stops at 20,000." : ""}</p>`).join("");
    el("ppProblems").innerHTML = data.problems.length ? `<table class="tc-table"><thead><tr><th>Brand</th><th>Claim ID</th><th>Reason</th><th>Since</th><th></th></tr></thead><tbody>${data.problems.map((item) => `<tr>
      <td>${esc(item.brand)}</td><td class="mono">${esc(item.claimId || "—")}</td><td>${esc(item.reason)}</td><td>${dateTime(item.since)}</td>
      <td><div class="pp-actions"><button type="button" class="secondary-btn" data-pp-retry="${esc(item.id)}">Retry</button>${item.claimId ? `<button type="button" class="secondary-btn" data-pp-ask="accept:${esc(item.id)}">Fixed by hand</button>` : ""}</div>
      ${confirmBox(`accept:${item.id}`, "Did you correct the player's row in Lark yourself? The app then takes this claim as done and writes nothing.", "Yes, it is corrected")}</td></tr>`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No problems.</p>';
    el("ppLog").innerHTML = data.log.length ? `<table class="tc-table"><thead><tr><th>When</th><th>What</th><th>Change</th><th>By</th><th>Access from</th></tr></thead><tbody>${data.log.map((line) => `<tr><td>${dateTime(line.at)}</td>${line.what === "fixed" ? `<td>Claim <span class="mono">${esc(line.claimId)}</span> (${esc(line.brand)})</td><td>Fixed by hand</td>` : `<td>${SWITCHES.find(([name]) => name === line.name)?.[1] || ""}</td><td>${line.on ? "ON" : "OFF"}</td>`}<td>${esc(line.by)}</td><td>${esc(line.via || "")}</td></tr>`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No changes yet.</p>';
  }
  // ---- the player table: read only, except the name ----
  const FILTERS = [["ppBrand", "brand"], ["ppTier", "tier"], ["ppVip", "vip"], ["ppFormer", "former"]];
  const HEAD = [["Username"], ["Name"], ["Brand"], ["Tier"], ["VIP Status"], ["Current SW", "", "num"], ["Total Claim", "", "num"], ["Balance SW", "balance", "num"], ["Total Bonuses Claimed", "claims", "num"]];
  const query = { q: "", group: "", brand: "", tier: "", vip: "", former: "", sort: "username", down: false, page: 1 };
  let list = null, open = null, asked = 0, typing = 0, checks = 0, checkTimer = 0;
  const money = (value) => (value === null || value === undefined ? "—" : `${value < 0 ? "-" : ""}RM${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 2 })}`);
  const walletBox = ({ current, total, balance }) => `<div class="pp-wallet"><div><span>Current SW</span><strong>${money(current)}</strong>${current === null ? "<span>SW not in P&amp;L</span>" : ""}</div><div><span>Total Claim</span><strong>${money(total)}</strong></div><div><span>Balance SW</span><strong>${money(balance)}</strong></div></div>`;

  async function loadPlayers() {
    const turn = ++asked;
    try {
      const answer = await send("players", { query });
      if (turn !== asked) return; // a newer search is on its way
      list = answer.off ? null : answer;
      if (list) query.page = list.page;
      drawPlayers();
      // A reading of Lark is going on: looked at again until it is done.
      clearTimeout(checkTimer);
      if (list?.syncing && checks < 40) { checks += 1; checkTimer = setTimeout(() => { if (!document.hidden) void loadPlayers(); }, 15_000); }
    } catch (error) { if (turn === asked) { if (error.notAdmin || error.loginRequired) { data = null; draw(); say(error.message, "error"); } else el("ppSynced").textContent = error.message; } }
  }
  function drawPlayers() {
    el("ppOff").hidden = !data || data.switches.read.on;
    el("ppPlayers").hidden = !list;
    if (!list) { open = null; return; }
    const brands = list.options.brand.filter((item) => !query.group || item.group === query.group).map((item) => item.code);
    for (const [id, name] of FILTERS) {
      const values = name === "brand" ? brands : list.options[name];
      el(id).innerHTML = `<option value="">All</option>${values.map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join("")}`;
      el(id).value = query[name]; // also refreshes the text the page's own dropdown shows
    }
    el("ppSynced").textContent = `${list.syncedAt ? `Last synced with Lark: ${dateTime(list.syncedAt)}.` : "Not synced with Lark yet."}${list.syncing ? " Reading Lark now, this takes a few minutes…" : ""}`;
    const head = HEAD.map(([label, sort, kind]) => `<th class="${kind || ""}"${sort && query.sort === sort ? ` aria-sort="${query.down ? "descending" : "ascending"}"` : ""}>${sort ? `<button type="button" class="pp-link" data-pp-sort="${sort}">${label} ${query.sort === sort ? (query.down ? "↓" : "↑") : "↕"}</button>` : label}</th>`).join("");
    el("ppRows").innerHTML = list.rows.length ? `<table class="tc-table pp-table"><thead><tr>${head}</tr></thead><tbody>${list.rows.map((row) => `<tr data-pp-open="${esc(row.id)}"${open?.id === row.id ? ' class="pp-opened"' : ""}>
      <td><button type="button" class="pp-link mono" aria-expanded="${open?.id === row.id}">${esc(row.username)}</button></td><td>${esc(row.name || "—")}</td><td>${esc(row.brand)}</td><td>${esc(row.tier || "—")}</td><td>${esc(row.vip || "—")}</td>
      <td class="num">${money(row.current)}</td><td class="num">${money(row.total)}</td><td class="num">${money(row.balance)}</td><td class="num">${row.claims.toLocaleString("en-US")}</td></tr>${open?.id === row.id ? detail() : ""}`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No players found.</p>';
    el("ppPages").innerHTML = `<span>${list.total.toLocaleString("en-US")} players · page ${list.page} of ${list.pages}</span><button type="button" class="secondary-btn" data-pp-page="${list.page - 1}"${list.page <= 1 ? " disabled" : ""}>Previous</button><button type="button" class="secondary-btn" data-pp-page="${list.page + 1}"${list.page >= list.pages ? " disabled" : ""}>Next</button>`;
  }
  function detail() {
    const player = open.player;
    const link = (label, url) => `<span>${label}: ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">open chat</a>` : "—"}</span>`;
    return `<tr class="pp-detail"><td colspan="${HEAD.length}">${!player ? esc(open.error || "Loading…") : `${walletBox(player.wallet)}
      <div class="pp-counts">${player.counts.map((item) => `<div><span>${esc(item.name)}</span><strong>${item.count}</strong></div>`).join("")}</div>
      <p class="pp-more"><span>Last Claim Date: ${player.lastClaim ? dateTime(player.lastClaim).slice(0, 10) : "—"}</span>${link("Latest TG link", player.tg)}${link("Latest LC link", player.lc)}<span>Former VVIP: ${esc(player.former || "—")}</span></p>
      <form class="pp-name" data-pp-rename><label>Name <input class="input" name="name" maxlength="60" value="${esc(open.draft ?? player.name)}"${open.saving ? " disabled" : ""}></label><button class="secondary-btn"${open.saving ? " disabled" : ""}>${open.saving ? "Saving…" : "Save name"}</button><span role="status">${esc(open.error || "")}</span></form>`}</td></tr>`;
  }
  async function openPlayer(id) {
    if (open?.id === id) { open = null; drawPlayers(); return; }
    const mine = open = { id, player: null, error: "" };
    drawPlayers();
    try { const answer = await send("player", { id }); mine.player = answer.player; if (!answer.player) mine.error = answer.off ? "Player Profile is OFF." : "This player's row was not found. Press Refresh table."; }
    catch (error) { mine.error = error.message; }
    if (open === mine) drawPlayers();
  }
  async function rename(name) {
    const mine = open;
    Object.assign(mine, { draft: name, saving: true, error: "" });
    drawPlayers();
    try {
      const answer = await send("rename", { id: mine.id, name });
      if (answer.off) throw new Error("Player Profile is OFF.");
      Object.assign(mine, { player: answer.player || mine.player, draft: undefined, error: "Saved." });
      const row = list?.rows.find((item) => item.id === mine.id);
      if (row && answer.player) row.name = answer.player.name;
    } catch (error) { mine.error = error.message; }
    mine.saving = false;
    if (open === mine) drawPlayers();
  }
  const search = (changes) => { Object.assign(query, { page: 1 }, changes); open = null; void loadPlayers(); };
  el("ppFilters").addEventListener("submit", (event) => event.preventDefault());
  el("ppSearch").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => search({ q: el("ppSearch").value.trim() }), 350); });
  el("ppGroup").addEventListener("change", () => search({ group: el("ppGroup").value, brand: "" }));
  for (const [id, name] of FILTERS) el(id).addEventListener("change", () => search({ [name]: el(id).value }));
  el("ppPages").addEventListener("click", (event) => { const page = Number(event.target.closest("[data-pp-page]")?.dataset.ppPage); if (page) { query.page = page; open = null; void loadPlayers(); } });
  el("ppRows").addEventListener("submit", (event) => { event.preventDefault(); if (!open?.saving) void rename(event.target.elements.name.value.trim()); });
  el("ppRows").addEventListener("click", (event) => {
    const sort = event.target.closest("[data-pp-sort]")?.dataset.ppSort;
    if (sort) { search({ sort, down: query.sort === sort ? !query.down : true }); return; }
    const row = event.target.closest("[data-pp-open]");
    if (row) void openPlayer(row.dataset.ppOpen);
  });
  el("ppSync").addEventListener("click", async () => {
    checks = 0;
    try { const answer = await send("refresh"); if (!answer.off && !answer.syncing) el("ppSynced").textContent = "Lark was read less than 5 minutes ago."; } catch (error) { el("ppSynced").textContent = error.message; return; }
    void loadPlayers();
  });

  el("ppCard").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || busy) return;
    const { ppAsk, ppYes, ppRetry } = button.dataset;
    if (button.id === "ppReload") { asking = ""; void run("list"); }
    else if (ppAsk) { asking = ppAsk; draw(); }
    else if ("ppNo" in button.dataset) { asking = ""; draw(); }
    else if (ppRetry) void run("retry", { id: ppRetry }, "Tried again.");
    else if (ppYes?.startsWith("switch:")) { const name = ppYes.slice(7), on = !data.switches[name].on; void run("switch", { name, on, confirmed: true }, `The switch is ${on ? "ON" : "OFF"}.`); }
    else if (ppYes?.startsWith("accept:")) void run("accept", { id: ppYes.slice(7), confirmed: true }, "Marked as fixed.");
  });
  if (logins().length) void run("list"); else say("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
})();
