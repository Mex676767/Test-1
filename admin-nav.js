// Admin console: the menu, the tabs inside a page, day and night, and what Home says is on now. It only shows and hides:
// every section keeps its own script, and the server still checks every request.
(() => {
  const el = (id) => document.getElementById(id);
  const pages = [...document.querySelectorAll(".ad-page")], PAGE = "ad-page", THEME = "ad-theme";
  const saved = (key) => { try { return localStorage.getItem(key) || ""; } catch (_) { return ""; } };
  const save = (key, value) => { try { localStorage.setItem(key, value); } catch (_) { } };

  function theme(name) {
    document.documentElement.dataset.theme = name === "light" ? "light" : "dark";
    el("adTheme").textContent = name === "light" ? "Dark mode" : "Light mode";
  }
  el("adTheme").addEventListener("click", () => { const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; save(THEME, next); theme(next); });
  theme(saved(THEME));

  function openTab(id) {
    for (const button of el(id).parentElement.querySelectorAll(":scope > .ad-tabs > button")) {
      const mine = button.getAttribute("aria-controls") === id;
      button.setAttribute("aria-selected", String(mine));
      el(button.getAttribute("aria-controls")).hidden = !mine;
    }
  }
  function show(name) {
    const target = pages.some((page) => page.dataset.page === name) ? name : "home";
    for (const page of pages) page.hidden = page.dataset.page !== target;
    for (const link of document.querySelectorAll("#adLinks [data-go]")) { if (link.dataset.go === target) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current"); }
    el("adMenu").textContent = document.querySelector(`#adLinks [data-go="${target}"]`).firstChild.textContent;
    el("adSide").classList.remove("open"); el("adMenu").setAttribute("aria-expanded", "false");
    try { history.replaceState(null, "", `#${target}`); } catch (_) { }
    save(PAGE, target);
    dispatchEvent(new Event("resize")); // the report draws its chart as wide as the page is now
  }
  document.addEventListener("click", (event) => {
    const go = event.target.closest("[data-go]"), tab = event.target.closest(".ad-tabs > button");
    if (go) { event.preventDefault(); show(go.dataset.go); if (go.dataset.openTab) openTab(go.dataset.openTab); if (!document.body.classList.contains("embedded")) scrollTo(0, 0); }
    if (tab) openTab(tab.getAttribute("aria-controls"));
  });
  el("adMenu").addEventListener("click", () => el("adMenu").setAttribute("aria-expanded", String(el("adSide").classList.toggle("open"))));
  addEventListener("hashchange", () => show(location.hash.slice(1)));

  // Home and the menu repeat what the sections already show, so nothing is asked from the server twice.
  const badge = (name, value) => { el(`adBadge_${name}`).textContent = value; el(`adBadge_${name}`).hidden = !value; };
  function sum() {
    const signedIn = el("pgSignInStatus").classList.contains("success");
    el("pgSignInCard").classList.toggle("done", signedIn);
    const known = signedIn && el("pgActive").childElementCount > 0, on = known && !!document.querySelector("#pgActive .pg-on");
    el("adHero").dataset.state = !known ? "unknown" : on ? "on" : "off";
    el("adNowPg").textContent = !known ? "Sign in to see if PG maintenance is ON" : on ? "PG maintenance is ON" : "PG maintenance is OFF";
    el("adNowPgSub").textContent = !known ? "" : on ? `Agents see the red banner. ${(document.querySelector("#pgActive .bonus-config-meta")?.firstChild?.textContent || "").trim()}` : "Agents see no banner.";
    badge("pg", on ? "ON" : "");
    const ready = !el("ppBody").hidden, problems = document.querySelectorAll("#ppProblems tbody tr").length + document.querySelectorAll("#ppCatchUp .pp-catchup, #ppTables .pp-warning").length;
    el("adNote_players").textContent = !ready ? "" : problems ? String(problems) : "";
    el("adNote_players").className = problems ? "bad" : "good";
    badge("players", ready && problems ? String(problems) : "");
    el("adLook").innerHTML = !ready ? '<li class="none">Sign in to see it.</li>' : [...document.querySelectorAll("#ppProblems tbody tr")].slice(0, 5).map((row) => { const td = row.children, text = (n) => td[n].textContent.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]); return `<li><b>${text(0)}</b><span>${text(2)}</span><time>${text(3)}</time></li>`; }).join("") || '<li class="none">Nothing. The daily check runs at 5:00 PM and lists problems here.</li>';
    el("adHealth_tab").textContent = ready && problems ? `Data check (${problems})` : "Data check";
  }
  const watch = new MutationObserver(sum);
  for (const id of ["pgActive", "ppProblems", "ppCatchUp", "ppTables", "ppBody", "pgSignInStatus"]) watch.observe(el(id), { childList: true, attributes: true, attributeFilter: ["hidden", "class"] });
  // Signing in opens the sections that waited for it, without a Refresh. One that is already loading is left alone.
  let wasIn = el("pgSignInStatus").classList.contains("success");
  new MutationObserver(() => {
    const now = el("pgSignInStatus").classList.contains("success");
    if (now && !wasIn) for (const [status, reload] of [["ppStatus", "ppReload"], ["irStatus", "irReload"]]) if (/^Not signed in/.test(el(status).textContent)) el(reload).click();
    wasIn = now;
  }).observe(el("pgSignInStatus"), { attributes: true, attributeFilter: ["class"] });

  el("adFind").addEventListener("submit", (event) => { event.preventDefault(); show("players"); openTab("adPlayers"); const box = el("ppSearch"); box.value = el("adFindBox").value.trim(); box.dispatchEvent(new Event("input", { bubbles: true })); box.focus(); });
  window.adminShow = show;
  show(location.hash.slice(1) || saved(PAGE));
  sum();
})();
