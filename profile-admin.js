// Admin page: the "Player Profile" section. Uses the page's LiveChat sign-in; the server checks on every request that the
// login is a LiveChat admin or a Leader, so hiding things here is only for show.
(() => {
  const el = (id) => document.getElementById(id);
  const { esc, dateTime } = PgFeatures;
  // Always on, without buttons (owner decision, 28/12/2026): the go-live scripts turn them on. These names are for the log.
  const SWITCHES = [["read", "Read name and SW from the profile"], ["write", "Write claims and links to the profile"], ["inquiries", "Save inquiries"]];
  // What can be done about an inquiry on the problem list: [button, question, "Yes" button]. The others can only be tried again.
  const INQUIRY_DONE = {
    several: ["Already counted", "Is this case already in the old data? The app then adds nothing for it.", "Yes, already counted"],
    sheet: ["Fixed by hand", "Did you correct this row in the sheet yourself? The app then leaves it as it is.", "Yes, it is corrected"],
    time: ["Leave it out", "Leave this case out? Its inquiry is then not counted.", "Yes, leave it out"],
    name: ["Internal bonus is right", "Is this option an internal bonus? It is then not listed again.", "Yes, it is"],
    tab: ["OK, seen", "Take this line off the list?", "Yes"], old: ["OK, seen", "Take this line off the list?", "Yes"],
    differs: ["The sheet is right", "Is the sheet right for these players? The app then changes their numbers in the table Player Inquiry to those of the sheet.", "Yes, the sheet is right"],
  };
  const SEEN = ["OK, seen", "Take this line off the list? The app never changes a total by itself. The line comes back only when more is missing.", "Yes"];
  const SEEN_DATES = ["OK, seen", "Take this line off the list? The app never changes a date by itself here. The line comes back only when the dates are other ones.", "Yes"];
  const doneText = (item) => (item.kind === "check" ? (item.code === "dates" ? SEEN_DATES : SEEN) : item.kind === "inquiry" ? INQUIRY_DONE[item.id === "inq:old:differs" ? "differs" : item.code] : item.claimId ? ["Fixed by hand", "Did you correct the player's row in Lark yourself? The app then takes this claim as done and writes nothing.", "Yes, it is corrected"] : null);
  const canRetry = (item) => (item.kind === "check" ? item.code === "low" : !["name", "tab", "old"].includes(item.kind && item.code));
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
    if (data && action === "list") { if (data.switches.read.on) void loadPlayers(); else { list = null; drawPlayers(); } }
  }

  const confirmBox = (id, question, yes) => (asking === id ? `<div class="pg-confirm"><span>${question}</span><button type="button" class="secondary-btn" data-pp-no>Cancel</button><button type="button" class="secondary-btn" data-pp-yes="${esc(id)}">${yes}</button></div>` : "");
  // The old lines of the inquiry sheet come into the app's database some every night.
  function oldText(inquiries) {
    const old = inquiries?.old, number = (value) => value.toLocaleString("en-US");
    if (!old) return "";
    if (old.done) return ` All ${number(old.all)} old lines of the sheet are in the app's database since ${dateTime(old.at)}.`;
    return ` Old lines of the sheet in the app's database: ${number(old.have)} of ${number(old.all)}. The rest comes by itself, some every night from 04:00.${inquiries.held ? ` ${number(inquiries.held)} older case(s) that were saved again wait for that.` : ""}`;
  }
  function dailyText(daily) {
    if (!daily) return "";
    const last = daily.last ? ` Last: ${dateTime(daily.last.at)}, ${daily.last.added} missing case(s) added, ${daily.last.low} player(s) with a Total Claim that is too low${daily.last.empty === undefined ? "" : `, ${daily.last.empty} claim(s) with an empty row, ${daily.last.lost} without a row`}${daily.last.dates ? `. Dates of the last claims: ${daily.last.dates.differ} player(s) with another date than the claim database, ${daily.last.dates.hand} date(s) ticked by hand (OK)${daily.last.dates.undone ? `, ${daily.last.dates.undone} date(s) without a claim that is open in the claim log but not in its row (OK)` : ""}${daily.last.dates.waiting ? `, ${daily.last.dates.waiting} still being written` : ""}` : ""}.` : "";
    return `<p class="bonus-admin-help">Daily check: ${daily.on ? `ON, next ${dateTime(daily.next)}` : "OFF"}.${last}</p>`;
  }
  // The automatic clean-up of Customer Approaching (cleanup-server/): numbers and record IDs, no buttons.
  const RUNS = { delete: "clean-up", dry: "dry run", copy: "copying" };
  function cleanupText(cleanup) {
    if (cleanup === null || cleanup === undefined) return "";
    if (!cleanup) return '<p class="bonus-admin-help pp-warning">Clean-up of Customer Approaching: the server did not answer.</p>';
    const number = (value) => Number(value || 0).toLocaleString("en-US"), mode = { on: "ON", dry: "only test runs, nothing is deleted by itself" }[cleanup.mode] || "OFF", { run, last } = cleanup;
    const ended = [["delete", last.delete], ["dry", last.dry]].filter(([, one]) => one).map(([kind, one]) => `<p class="bonus-admin-help">Last ${RUNS[kind]}: ${dateTime(one.at)}. ${one.ok ? "" : `Stopped: ${esc(one.problem)} `}${kind === "delete" ? `${number(one.deleted)} rows deleted` : `${number(one.free)} rows can be deleted`}, ${number(one.stayed)} looked at and kept${one.left ? `, ${number(one.left)} rows left in the table` : ""}.</p>`).join("");
    return `<p class="bonus-admin-help">Clean-up of Customer Approaching: ${mode}. ${cleanup.rows === null ? "The table was not counted yet." : `${number(cleanup.rows)} rows, counted ${dateTime(cleanup.countedAt)}.`} Deleted in all: ${number(cleanup.deleted)}, a copy of each is kept.</p>`
      + cleanup.warnings.map((text) => `<p class="pp-catchup">${esc(text)}</p>`).join("")
      + (run ? `<p class="bonus-admin-help">A ${RUNS[run.kind]} is going on since ${dateTime(run.startedAt)}: ${number(run.looked)} rows looked at, ${number(run.deleted)} deleted.${run.waits ? " It waits, because of the setting." : ""}</p>` : "") + ended
      + (cleanup.stays.length ? `<details class="bonus-admin-help"><summary>Why rows were kept</summary>${cleanup.stays.map((one) => `<p>${esc(one.reason)}: ${number(one.rows)}<br><span class="mono">${one.ids.map(esc).join(" ")}${one.rows > one.ids.length ? " …" : ""}</span></p>`).join("")}</details>` : "");
  }
  function draw() {
    el("ppBody").hidden = !data;
    if (!data) { list = null; return; }
    el("ppCatchUp").innerHTML = (data.catchUp ? `<p class="pp-catchup"><strong>Run the top-up to catch up.</strong> Claims were not written to the profile from ${dateTime(data.catchUp.from)} to ${dateTime(data.catchUp.to)}. Command: <span class="mono">node scripts/profile-topup.mjs --top-up</span></p>` : "")
      + (data.daily?.on && data.daily.last?.noNew ? `<p class="pp-catchup"><strong>The daily check finds no new cases in Customer Approaching.</strong> ${data.daily.last.newest ? `The newest one is from ${dateTime(data.daily.last.newest)}, more than 24 hours old.` : "It finds no case at all."} Is there a new table for this month? Put its ID first in <span class="mono">DAILY_CHECK_TABLES</span> (profile-server/wrangler.jsonc) and deploy the Player Profile Worker.</p>` : "")
      + (data.inquiries?.catchUp ? `<p class="pp-catchup"><strong>Run the inquiry script to catch up.</strong> Inquiries were not saved from ${dateTime(data.inquiries.catchUp.from)} to ${dateTime(data.inquiries.catchUp.to)}. Command: <span class="mono">node scripts/inquiry-import.mjs --add</span></p>` : "");
    el("ppTables").innerHTML = `<p class="bonus-admin-help">Old claims saved as already applied: ${data.seeded ? `${data.seeded.claims}, ${dateTime(data.seeded.at)}` : "not yet"}.</p>
      <p class="bonus-admin-help">Counting of inquiries: ${data.inquiries?.ready ? `ON, ${data.inquiries.rows.toLocaleString("en-US")} new ones saved` : "not ON yet"}.${data.inquiries?.waiting ? ` ${data.inquiries.waiting.toLocaleString("en-US")} change(s) wait for the next batch (every 5 minutes).` : ""}${oldText(data.inquiries)}</p>
      ${dailyText(data.daily)}${cleanupText(data.cleanup)}`
      // "Left Secret Wallet" in P&L only takes off what is in the profile, so a claim that is not there yet is shown in red.
      + (data.unwritten ? `<p class="bonus-admin-help pp-warning">${data.unwritten} claim(s) are not written to the Player Profile yet, so "Left Secret Wallet" is too high for these players. The app keeps trying; see Problems.</p>` : "")
      + (data.waiting ? `<p class="bonus-admin-help pp-warning">${data.waiting}${data.waiting >= 100 ? " or more" : ""} change(s) could not be sent to the profile server yet. They are sent again with the next saves and lookups.</p>` : "")
      + (data.switches.write.on && !data.catchUp && !data.unwritten && data.waiting === 0 ? '<p class="bonus-admin-help">All claims the app saved are in the Player Profile.</p>' : "")
      + data.tables.map((table) => `<p class="bonus-admin-help${table.warning ? " pp-warning" : ""}">${TABLES[table.group]}: ${table.rows === null ? "not counted yet" : `${table.rows.toLocaleString("en-US")} rows, counted ${dateTime(table.at)}`}${table.warning ? ". More than 18,000 rows: Lark stops at 20,000." : ""}</p>`).join("");
    el("ppProblems").innerHTML = data.problems.length ? `<table class="tc-table"><thead><tr><th>Brand</th><th>Case ID</th><th>Reason</th><th>Since</th><th></th></tr></thead><tbody>${data.problems.map((item) => { const done = doneText(item); return `<tr>
      <td>${esc(item.brand)}</td><td class="mono">${esc(item.claimId || "—")}</td><td>${esc(item.reason)}</td><td>${dateTime(item.since)}</td>
      <td><div class="pp-actions">${!canRetry(item) ? "" : `<button type="button" class="secondary-btn" data-pp-retry="${esc(item.id)}">Retry</button>`}${done ? `<button type="button" class="secondary-btn" data-pp-ask="accept:${esc(item.id)}">${done[0]}</button>` : ""}</div>
      ${done ? confirmBox(`accept:${item.id}`, done[1], done[2]) : ""}</td></tr>`; }).join("")}</tbody></table>` : '<p class="bonus-admin-help">No problems.</p>';
    el("ppLog").innerHTML = data.log.length ? `<table class="tc-table"><thead><tr><th>When</th><th>What</th><th>Change</th><th>By</th><th>Access from</th></tr></thead><tbody>${data.log.map((line) => `<tr><td>${dateTime(line.at)}</td>${line.what === "download" ? "<td>Inquiry report</td><td>Excel download</td>" : line.what === "fixed" ? `<td>${line.kind === "check" ? `Daily check ${line.claimId ? `<span class="mono">${esc(line.claimId)}</span>` : ""}` : line.kind === "inquiry" ? `Inquiry ${line.claimId ? `<span class="mono">${esc(line.claimId)}</span>` : ""}` : `Claim <span class="mono">${esc(line.claimId)}</span>`}${line.brand ? ` (${esc(line.brand)})` : ""}</td><td>${line.kind ? "Taken off the list" : "Fixed by hand"}</td>` : `<td>${SWITCHES.find(([name]) => name === line.name)?.[1] || ""}</td><td>${line.on ? "ON" : "OFF"}</td>`}<td>${esc(line.by)}</td><td>${esc(line.via || "")}</td></tr>`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No changes yet.</p>';
  }
  // ---- the player table: read only, except the name ----
  const FILTERS = [["ppBrand", "brand"], ["ppTier", "tier"], ["ppVip", "vip"], ["ppFormer", "former"], ["ppInquiry", "inquiry"]];
  const HEAD = [["Username"], ["Name"], ["Brand"], ["Tier"], ["VIP Status"], ["Current SW", "", "num"], ["Total Claim", "", "num"], ["Balance SW", "balance", "num"], ["Total Bonuses Claimed", "claims", "num"], ["Total Inquiries", "inquiries", "num"], ["Last Inquiry", "lastInquiry"], ["Last Inquiry Time", "lastInquiryAt"]];
  const query = { q: "", group: "", brand: "", tier: "", vip: "", former: "", inquiry: "", lastFrom: "", lastTo: "", sort: "username", down: false, page: 1 };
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
      const values = name === "brand" ? brands : name === "inquiry" ? [...list.options.inquiry.columns, ...list.options.inquiry.bonus] : list.options[name];
      el(id).innerHTML = `<option value="">All</option>${values.map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join("")}`;
      el(id).value = query[name]; // also refreshes the text the page's own dropdown shows
    }
    el("ppSynced").textContent = `${list.syncedAt ? `Last synced with Lark: ${dateTime(list.syncedAt)}.` : "Not synced with Lark yet."}${list.syncing ? " Reading Lark now, this takes a few minutes…" : ""}`;
    const head = HEAD.map(([label, sort, kind]) => `<th class="${kind || ""}"${sort && query.sort === sort ? ` aria-sort="${query.down ? "descending" : "ascending"}"` : ""}>${sort ? `<button type="button" class="pp-link" data-pp-sort="${sort}">${label} ${query.sort === sort ? (query.down ? "↓" : "↑") : "↕"}</button>` : label}</th>`).join("");
    el("ppRows").innerHTML = list.rows.length ? `<table class="tc-table pp-table"><thead><tr>${head}</tr></thead><tbody>${list.rows.map((row) => `<tr data-pp-open="${esc(row.id)}"${open?.id === row.id ? ' class="pp-opened"' : ""}>
      <td><button type="button" class="pp-link mono" aria-expanded="${open?.id === row.id}">${esc(row.username)}</button></td><td>${esc(row.name || "—")}</td><td>${esc(row.brand)}</td><td>${esc(row.tier || "—")}</td><td>${esc(row.vip || "—")}</td>
      <td class="num">${money(row.current)}</td><td class="num">${money(row.total)}</td><td class="num">${money(row.balance)}</td><td class="num">${row.claims.toLocaleString("en-US")}</td><td class="num">${row.inquiries.toLocaleString("en-US")}</td><td>${esc(row.lastInquiry || "—")}</td><td>${row.lastInquiryAt ? dateTime(row.lastInquiryAt) : "—"}</td></tr>${open?.id === row.id ? detail() : ""}`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No players found.</p>';
    el("ppPages").innerHTML = `<span>${list.total.toLocaleString("en-US")} players · page ${list.page} of ${list.pages}</span><button type="button" class="secondary-btn" data-pp-page="${list.page - 1}"${list.page <= 1 ? " disabled" : ""}>Previous</button><button type="button" class="secondary-btn" data-pp-page="${list.page + 1}"${list.page >= list.pages ? " disabled" : ""}>Next</button>`;
  }
  function detail() {
    const player = open.player;
    const link = (label, url) => `<span>${label}: ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">open chat</a>` : "—"}</span>`;
    return `<tr class="pp-detail"><td colspan="${HEAD.length}">${!player ? esc(open.error || "Loading…") : `${walletBox(player.wallet)}
      <div class="pp-counts">${player.counts.map((item) => `<div><span>${esc(item.name)}</span><strong>${item.count}</strong></div>`).join("")}</div>
      <h4 class="pp-inquiries">Inquiries: ${player.inquiries.total.toLocaleString("en-US")}${player.inquiries.last ? ` <small>last: ${esc(player.inquiries.last)}, ${dateTime(player.inquiries.lastAt)}</small>` : ""}</h4>
      ${player.inquiries.list.length ? `<div class="pp-counts">${player.inquiries.list.map((item) => `<div><span>${esc(item.name)}${item.col === item.name ? "" : " (internal bonus)"}</span><strong>${item.count.toLocaleString("en-US")}</strong></div>`).join("")}</div>` : ""}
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
  for (const [id, name] of [["ppLastFrom", "lastFrom"], ["ppLastTo", "lastTo"]]) el(id).addEventListener("change", () => search({ [name]: el(id).value }));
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
    else if (ppYes?.startsWith("accept:")) void run("accept", { id: ppYes.slice(7), confirmed: true }, "Marked as fixed.");
  });
  if (logins().length) void run("list"); else say("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
})();
