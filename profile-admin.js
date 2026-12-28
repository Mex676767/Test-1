// Admin page: the "Player Profile" section. Uses the page's LiveChat sign-in; the server checks on every request that the
// login's email is on the admin list, so hiding things here is only for show.
(() => {
  const el = (id) => document.getElementById(id);
  const { esc, dateTime } = PgFeatures;
  const SWITCHES = [["read", "Read name and SW from the profile"], ["write", "Write claims and links to the profile"]];
  const TABLES = { TC: "Player Profile - TC", ZYRA: "Player Profile - ZYRA" };
  let data = null, asking = "", busy = false;

  const say = (text, kind = "") => { el("ppStatus").textContent = text; el("ppStatus").className = `bonus-admin-status ${kind}`; };
  function logins() {
    return Object.keys(GROUP_LICENSES).map((accountKey) => ({ accountKey, agentToken: savedLiveChatToken(accountKey) })).filter((login) => login.agentToken);
  }
  async function send(action, extra) {
    const signedIn = logins();
    if (!signedIn.length) throw new Error("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
    let answer;
    // Somebody signed in to both licenses may be on the list with only one of the two emails.
    for (const login of signedIn) {
      const response = await fetch("/player-profile-admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...login, action, ...extra }), signal: AbortSignal.timeout(75_000) })
        .catch(() => { throw new Error("The server did not answer. Press Refresh to see the current state."); });
      answer = await response.json();
      if (!answer.notAdmin && !answer.loginRequired) break;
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
  }

  const confirmBox = (id, question, yes) => (asking === id ? `<div class="pg-confirm"><span>${question}</span><button type="button" class="secondary-btn" data-pp-no>Cancel</button><button type="button" class="secondary-btn" data-pp-yes="${esc(id)}">${yes}</button></div>` : "");
  function draw() {
    el("ppBody").hidden = !data;
    if (!data) return;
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
    el("ppLog").innerHTML = data.log.length ? `<table class="tc-table"><thead><tr><th>When</th><th>Switch</th><th>Changed to</th><th>By</th></tr></thead><tbody>${data.log.map((line) => `<tr><td>${dateTime(line.at)}</td><td>${SWITCHES.find(([name]) => name === line.name)?.[1] || ""}</td><td>${line.on ? "ON" : "OFF"}</td><td>${esc(line.by)}</td></tr>`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No changes yet.</p>';
  }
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
