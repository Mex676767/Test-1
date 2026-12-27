// Admin page: PG Maintenance, the three go-live switches, and the "Test new features" area.
// Uses the page's LiveChat sign-in (savedLiveChatToken, connectLiveChat, GROUP_LICENSES in bonus-admin.js). The server
// checks that sign-in on every request; hiding the sections here is only for show.
(() => {
  const el = (id) => document.getElementById(id);
  const { esc, dateTime, duration } = PgFeatures;
  const FEATURE_NAMES = { banner: "Banner", tierGlow: "Tier V glow", quickTicket: "Quick PG ticket" };
  const FEATURE_HELP = { banner: "Red banner at the top of the widget while PG maintenance is ON.", tierGlow: "Gold glow on the tier badge of Tier V players.", quickTicket: "“Open PG ticket” button and popup on the Retention tab." };
  let current = { rev: 0, switches: {}, active: null };
  // The signed state the server last gave us; kept for this tab, so a reload right after a change does not show the old one.
  const KNOWN = "pg-admin-known";
  let known = null;
  try { known = JSON.parse(sessionStorage.getItem(KNOWN) || "null"); } catch (_) { }
  let editing = null; // the record in the form, or null for a new one
  let asking = ""; // which confirmation is open: "off" or "switch:<feature>"
  let busy = false;
  let brandNames = [];
  let logRows = [], logNext = "";

  const say = (id, text, kind = "") => { el(id).textContent = text; el(id).className = `bonus-admin-status ${kind}`; };
  function login() {
    for (const accountKey of Object.keys(GROUP_LICENSES)) { const agentToken = savedLiveChatToken(accountKey); if (agentToken) return { accountKey, agentToken }; }
    return null;
  }
  async function ask(action, extra = {}) {
    const res = await fetch("/pg-maintenance-admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...login(), action, known, ...extra }), signal: AbortSignal.timeout(30_000) }).catch(() => { throw new Error("The server did not answer. Nothing may have been saved: press Refresh to see."); });
    const data = await res.json();
    if (data.ok) return data;
    if (data.loginRequired) { showSignedIn(""); say("pgSignInStatus", `${data.error} Nothing was changed.`, "error"); }
    throw Object.assign(new Error(data.error || "The request failed."), data);
  }

  /* ---- sign-in ---- */
  function showSignedIn(name) {
    el("pgLogins").innerHTML = Object.entries(GROUP_LICENSES).map(([key, label]) => `<button type="button" class="secondary-btn" data-pg-login="${key}">${savedLiveChatToken(key) ? "✓ " : ""}Sign in with LiveChat, ${esc(label)}</button>`).join("");
    el("pgLogins").hidden = !!name;
    say("pgSignInStatus", name ? `Signed in as ${name}.` : "Not signed in.", name ? "success" : "");
    for (const card of document.querySelectorAll(".pg-signed-in")) card.hidden = !name;
    if (!name) el("pgTestFrame").removeAttribute("src");
    else if (!el("pgTestFrame").getAttribute("src")) el("pgTestFrame").src = "/pg-test.html";
  }
  async function start() {
    if (!login()) { showSignedIn(""); return; }
    say("pgSignInStatus", "Checking your sign-in…");
    try {
      take(await ask("list"));
      void loadBrands();
      void loadLog();
      void checkTracking();
    } catch (err) {
      if (!err.loginRequired) showSignedIn("");
      say("pgSignInStatus", err.message, "error");
    }
  }
  el("pgLogins").addEventListener("click", async (event) => {
    const key = event.target.closest("[data-pg-login]")?.dataset.pgLogin;
    if (!key) return;
    try { say("pgSignInStatus", "Complete the login in the new window…"); await connectLiveChat(key); renderGroupLogins(); await start(); }
    catch (err) { say("pgSignInStatus", err.message, "error"); }
  });

  /* ---- maintenance ---- */
  function take(data) {
    current = { rev: data.rev, switches: data.switches, active: data.active };
    known = data.known || null;
    try { sessionStorage.setItem(KNOWN, JSON.stringify(known)); } catch (_) { }
    showSignedIn(data.you);
    draw();
    if (data.logged) { addLog([data.logged]); drawLog(); }
    // On the admin page this section sits in a frame: the banner at the top of that page follows at once.
    try { if (window.parent !== window) window.parent.PgLive?.show(data.banner); } catch (_) { }
  }
  async function loadBrands() {
    try {
      const data = await (await fetch("/lark-brand-list")).json();
      brandNames = data.brands || [];
    } catch (_) { brandNames = []; }
    drawBrands(editing?.brands || []);
  }
  function drawBrands(chosen) {
    const names = [...new Set([...brandNames, ...chosen])];
    el("pgBrands").hidden = el("pgBrandMode").value !== "some";
    el("pgBrands").innerHTML = names.length ? names.map((name) => `<label><input type="checkbox" value="${esc(name)}" ${chosen.includes(name) ? "checked" : ""} /> ${esc(name)}</label>`).join("") : "The brand list could not be loaded. Press Refresh to try again.";
  }
  const brandsText = (record) => (record.brands?.length ? record.brands.join(", ") : "All");

  function draw() {
    const record = current.active;
    // One maintenance at a time: while it is ON, the form only opens to edit it.
    el("pgForm").hidden = el("pgFormTitle").hidden = !!record && !editing;
    el("pgActive").innerHTML = record ? `
      <div class="bonus-config-row">
        <div><div class="bonus-config-title">PG maintenance <span class="pg-on">ON</span></div>
        <div class="bonus-config-meta">Affects: ${esc(record.affects)} · Brands: ${esc(brandsText(record))} · Since: ${dateTime(record.startedAt)} · Expected end: ${record.expectedEndAt ? dateTime(record.expectedEndAt) : "Not confirmed"}${record.note ? `<br>Note: ${esc(record.note)}` : ""}<br>Turned ON by ${esc(record.createdBy)}${record.updatedAt !== record.createdAt ? ` · Edited by ${esc(record.updatedBy)}, ${dateTime(record.updatedAt)}` : ""}</div></div>
        <div class="bonus-config-actions"><button type="button" class="secondary-btn" data-pg-edit>Edit</button><button type="button" class="secondary-btn" data-pg-off>Turn OFF</button></div>
        ${asking === "off" ? '<div class="pg-confirm"><span>Turn OFF PG maintenance? Agents then see “PG is back to normal” for 10 minutes.</span><button type="button" class="secondary-btn" data-pg-no>Keep ON</button><button type="button" class="secondary-btn" data-pg-off-yes>Yes, turn OFF</button></div>' : ""}
      </div>` : '<p class="bonus-admin-help">PG maintenance is OFF.</p>';
    el("pgSwitches").innerHTML = Object.entries(FEATURE_NAMES).map(([key, name]) => {
      const entry = current.switches[key] || {};
      const next = entry.on ? "OFF" : "ON";
      return `<div class="bonus-config-row"><div><div class="bonus-config-title">${name} <span class="${entry.on ? "pg-live" : ""}">${entry.on ? "ON" : "OFF"}</span></div>
        <div class="bonus-config-meta">${FEATURE_HELP[key]}<br>${entry.at ? `Last changed by ${esc(entry.by)}, ${dateTime(entry.at)}` : "Never changed"}</div></div>
        <div class="bonus-config-actions"><button type="button" class="secondary-btn" data-pg-switch="${key}">Turn ${next}</button></div>
        ${asking === `switch:${key}` ? `<div class="pg-confirm"><span>Turn ${name} ${next} for all agents?</span><button type="button" class="secondary-btn" data-pg-no>Cancel</button><button type="button" class="secondary-btn" data-pg-switch-yes="${key}">Yes, turn ${next}</button></div>` : ""}</div>`;
    }).join("");
  }

  const dayOf = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
  function readTime(dayId, timeId, what) {
    const day = el(dayId).value, time = el(timeId).value.trim();
    if (!day && !time) return null;
    if (!day || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`${what}: choose the day and type the time as HH:mm.`);
    return Date.parse(`${day}T${time.padStart(5, "0")}:00+08:00`);
  }
  function fillForm(record) {
    editing = record;
    el("pgFormTitle").textContent = record ? "Edit PG maintenance" : "Turn ON PG maintenance";
    el("pgSave").textContent = record ? "Save changes" : "Turn ON";
    el("pgCancelEdit").hidden = !record;
    el("pgAffects").value = record?.affects || "";
    el("pgStartDay").value = record ? dayOf(record.startedAt) : "";
    el("pgStartTime").value = record ? PgFeatures.clock(record.startedAt) : "";
    el("pgEndDay").value = record?.expectedEndAt ? dayOf(record.expectedEndAt) : "";
    el("pgEndTime").value = record?.expectedEndAt ? PgFeatures.clock(record.expectedEndAt) : "";
    el("pgBrandMode").value = record?.brands?.length ? "some" : "all";
    el("pgNote").value = record?.note || "";
    drawBrands(record?.brands || []);
    draw();
  }
  // One change at a time; on a conflict the newest state is shown.
  async function change(statusId, action, extra, done) {
    if (busy) return false;
    busy = true;
    say(statusId, "Saving…");
    try {
      asking = "";
      take(await ask(action, { rev: current.rev, ...extra }));
      say(statusId, done, "success");
      return true;
    } catch (err) {
      if (err.conflict || err.gone || err.existingId) { try { take(await ask("list")); } catch (_) { } }
      if (err.existingId && current.active) fillForm(current.active);
      if (editing && editing.id !== current.active?.id) fillForm(null);
      draw();
      say(statusId, err.message, "error");
      if (err.loginRequired) el("pgSignInCard").scrollIntoView({ block: "center" });
      return false;
    } finally { busy = false; }
  }
  el("pgForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const allBrands = el("pgBrandMode").value === "all";
      const body = {
        affects: el("pgAffects").value, allBrands,
        brands: allBrands ? [] : [...el("pgBrands").querySelectorAll("input:checked")].map((box) => box.value),
        startedAt: readTime("pgStartDay", "pgStartTime", "Start"), expectedEndAt: readTime("pgEndDay", "pgEndTime", "Expected end"), note: el("pgNote").value,
      };
      const saved = editing ? await change("pgStatus", "edit", { ...body, id: editing.id }, "Changes saved.") : await change("pgStatus", "on", body, `PG maintenance is ON.${current.switches.banner?.on ? "" : " Agents do not see it yet: the Banner switch is OFF."}`);
      if (saved) fillForm(null);
    } catch (err) { say("pgStatus", err.message, "error"); }
  });
  el("pgCancelEdit").addEventListener("click", () => fillForm(null));
  el("pgBrandMode").addEventListener("change", () => drawBrands(editing?.brands || []));
  el("pgReload").addEventListener("click", async () => {
    try { take(await ask("list")); say("pgStatus", ""); void loadLog(); void checkTracking(); if (!brandNames.length) await loadBrands(); } catch (err) { say("pgStatus", err.message, "error"); }
  });
  document.addEventListener("click", async (event) => {
    const data = event.target.closest?.("button")?.dataset;
    if (!data) return;
    if (data.pgNo !== undefined) { asking = ""; draw(); }
    if (data.pgOff !== undefined) { asking = "off"; draw(); }
    if (data.pgSwitch) { asking = `switch:${data.pgSwitch}`; draw(); }
    if (data.pgEdit !== undefined) { fillForm(current.active); el("pgFormTitle").scrollIntoView({ block: "center" }); }
    if (data.pgOffYes !== undefined && await change("pgStatus", "off", { id: current.active?.id }, "PG maintenance is OFF.")) fillForm(null);
    if (data.pgSwitchYes) {
      const on = !current.switches[data.pgSwitchYes]?.on;
      await change("pgSwitchStatus", "switch", { feature: data.pgSwitchYes, on }, `${FEATURE_NAMES[data.pgSwitchYes]} is ${on ? "ON" : "OFF"}.`);
    }
  });

  /* ---- toggle log ---- */
  // The server's list can be a minute behind a change, so lines this page already has are kept.
  function addLog(lines) {
    const all = new Map([...logRows, ...lines].map((line) => [line.id, line]));
    logRows = [...all.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  function drawLog(problem = "") {
    el("pgLog").innerHTML = `${problem ? `<p class="bonus-admin-status error">${esc(problem)}</p>` : ""}${logRows.length ? `<table class="tc-table"><thead><tr><th>Time</th><th>Change</th><th>By</th><th>Details</th></tr></thead><tbody>${logRows.map((line) => `<tr><td>${dateTime(line.at)}</td><td>${esc(line.what)}</td><td>${esc(line.who)}</td><td>${esc(line.detail)}${line.unsaved ? " (this line could not be kept in the log)" : ""}</td></tr>`).join("")}</tbody></table>` : problem ? "" : '<p class="bonus-admin-help">No changes yet.</p>'}`;
    el("pgLogMore").hidden = !logNext;
  }
  async function loadLog(cursor = "") {
    try {
      const page = await ask("log", { cursor });
      if (cursor || !logRows.length) logNext = page.next;
      addLog(page.log);
      drawLog();
    } catch (err) { drawLog(`The log could not be loaded. ${err.message}`); }
  }
  el("pgLogMore").addEventListener("click", () => loadLog(logNext));

  // Whether tickets and follow-ups can be recorded in Lark; agents would not notice a missing column.
  async function checkTracking() {
    try {
      const { tracking, cases } = await ask("tracking");
      const problems = [
        !tracking.set ? "LARK_TABLE_MAINTENANCE_TRACKING is not set, so nothing is recorded there" : tracking.unreadable ? "the maintenance tracking table could not be opened" : tracking.missing.length ? `the maintenance tracking table has no usable column ${tracking.missing.join(", ")}` : "",
        cases.unreadable ? "the Customer Approaching table could not be opened" : cases.missing.length ? `Customer Approaching has no usable column ${cases.missing.join(", ")}` : "",
      ].filter(Boolean);
      say("pgTracking", problems.length ? `Lark: ${problems.join("; ")}.` : "Lark: the maintenance tracking table and Follow Up Detail are ready.", problems.length ? "error" : "success");
    } catch (err) { say("pgTracking", `Lark could not be checked. ${err.message}`, "error"); }
  }

  /* ---- history ---- */
  el("pgTo").value = dayOf(Date.now());
  el("pgFrom").value = dayOf(Date.now() - 29 * 86_400_000);
  el("pgHistoryRun").addEventListener("click", async () => {
    const target = el("pgHistory");
    try {
      const fromMs = Date.parse(`${el("pgFrom").value}T00:00:00+08:00`), toMs = Date.parse(`${el("pgTo").value}T00:00:00+08:00`) + 86_400_000;
      if (!(toMs > fromMs)) throw new Error("Choose a first and a last day.");
      target.textContent = "Loading…";
      const rows = [];
      let cursor = "";
      do { const page = await ask("history", { fromMs, toMs, cursor }); rows.push(...page.history); cursor = page.next; } while (cursor);
      target.innerHTML = rows.length ? `<table class="tc-table"><thead><tr><th>Affects</th><th>Brands</th><th>Start</th><th>End</th><th>Duration</th><th>Turned ON by</th><th>Turned OFF by</th></tr></thead><tbody>${rows.map((record) => `<tr><td>${esc(record.affects)}</td><td>${esc(brandsText(record))}</td><td>${dateTime(record.startedAt)}</td><td>${dateTime(record.endedAt)}</td><td>${duration(record.endedAt - record.startedAt)}</td><td>${esc(record.createdBy)}</td><td>${esc(record.endedBy)}</td></tr>`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No ended maintenance in these days. Records are kept for 90 days.</p>';
    } catch (err) { target.innerHTML = `<p class="bonus-admin-status error">${esc(err.message)}</p>`; }
  });

  /* ---- test area: the preview is its own page; only the controls are here ---- */
  const CONTROLS = { player: "ptPlayer", inquiry: "ptInquiry", banner: "ptBanner", theme: "ptTheme", note: "ptNote", late: "ptLate", error: "ptError", noChat: "ptNoChat", noStatus: "ptNoStatus", noLevel: "ptNoLevel", noDepartment: "ptNoDepartment" };
  const settings = () => Object.fromEntries(Object.entries(CONTROLS).map(([key, id]) => [key, el(id).type === "checkbox" ? el(id).checked : el(id).value]));
  const sendSettings = (reset = false) => el("pgTestFrame").contentWindow?.postMessage({ type: "pg-test", settings: settings(), login: login(), reset }, location.origin);
  el("pgTestCard").addEventListener("change", () => sendSettings());
  el("pgTestFrame").addEventListener("load", () => { if (el("pgTestFrame").getAttribute("src")) sendSettings(); });
  el("pgTestReset").addEventListener("click", () => {
    for (const id of Object.values(CONTROLS)) { if (el(id).type === "checkbox") el(id).checked = false; else el(id).value = el(id).options[0].value; }
    sendSettings(true);
  });

  void start();
})();
