// Admin page: "All bonuses" (every card as agents see it) and "Demo for agents" (the real widget with an example player).
// Both come from one frame with the widget in demo mode (widget-demo.js): it tells this page which cards it draws, so there
// is no second list here that could get old. Nothing here saves or sends anything.
(() => {
  const el = (id) => document.getElementById(id), esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  // One line for the reader per bonus. A bonus without a line here still shows its card.
  const HOW = {
    riskPlayer: "The agent types the reload amount and the app works out the bonus. The inquiry is the day tag (7D, 14D, 30D …) when the list has one.",
    gracePeriod: "The agent activates it first. After the deposit, the agent claims it.",
    topPnl: "Shows the batch date and the amount.",
    ltvTest: "Shows the amount the player can get.",
    vipBooster: "The agent types the deposit amount before Claim works.",
    birthday: "Needs the ID picture. Shows from one day before until one day after the birthday.",
    telegram28: "Shows the amount the player can get.",
    redeemCode: "Shows the code. The agent types the deposit amount first.",
    specialReload: "The agent types the deposit amount before Claim works.",
    vs96Feedback: "Both feedback answers must be filled in first.",
    christmas: "Shows the code. The agent types the deposit amount first.",
    mooncake: "Shows the amount the player can get.",
  };
  // Bonuses that are over. The widget can still draw them, but no player gets one (the dates are in functions/_lib/halloween.js).
  const ENDED = [{ key: "halloween", name: "Halloween · Trick or Treat", mark: "🎃", tone: "orange", value: [["Ended in October 2026", ""]], button: "Claim", kind: "reload", inquiry: "Halloween Day 1 to 3", how: "Not shown to agents any more.", off: "ended" }];
  let cards = null, kind = "";

  const added = () => (typeof configs === "undefined" ? [] : configs);
  function list() {
    const off = added().map((config, index) => ({ config, index })).filter(({ config }) => !config.active)
      .map(({ config, index }) => ({ key: config.key, name: config.label, mark: config.label.slice(0, 1).toUpperCase(), tone: "blue", value: [["Eligible", "eligible-value"]], button: "Claim", kind: "added", inquiry: config.inquiry, off: "switched off", edit: index }));
    return [...(cards || []), ...off, ...(cards ? ENDED : [])];
  }
  const className = (value) => (/^[\w -]*$/.test(value) ? value : "");
  function draw() {
    const shown = list();
    el("bnStatus").hidden = !!cards;
    el("bnShelf").innerHTML = shown.filter((b) => !kind || b.kind === kind).map((b) => `<article class="${b.off ? "off" : ""}"><div class="ticket bonus-tone-${className(b.tone)}"><div class="ticket-main"><div class="ticket-icon" aria-hidden="true">${esc(b.mark)}</div><div class="ticket-body"><div class="ticket-name">${esc(b.name)}</div><div class="ticket-meta${b.code ? " mono code" : ""}">${b.value.map(([text, look]) => `<span class="${className(look)}">${esc(text)}</span>`).join("")}</div></div></div><div class="ticket-btns"><span class="claim-btn">${esc(b.button)}</span></div></div>
      <p>${esc(b.how || HOW[b.key] || (b.kind === "added" ? "Added on this page, below." : ""))}</p><div class="ad-under"><span>Inquiry: ${esc(b.inquiry || "not set")}${b.off ? ` (${b.off})` : ""}</span>${!b.off ? `<button type="button" class="ad-link" data-demo="${esc(b.key)}">Show in the demo</button>` : b.edit === undefined ? "" : `<button type="button" class="ad-link" data-edit-config="${b.edit}">Edit</button>`}</div></article>`).join("");
    const on = shown.filter((b) => !b.off);
    el("adChips").className = "ad-chips ca-bonus-section";
    el("adChips").innerHTML = on.map((b) => `<button type="button" class="bonus-tone-${className(b.tone)}" data-demo="${esc(b.key)}">${esc(b.name)}</button>`).join("") || '<span class="bonus-admin-help">Loading…</span>';
    el("dmJump").innerHTML = on.map((b) => `<button type="button" data-demo="${esc(b.key)}">${esc(b.name)}</button>`).join("");
  }
  el("bnFilter").addEventListener("click", (event) => { const b = event.target.closest("[data-kind]"); if (!b) return; kind = b.dataset.kind; for (const x of el("bnFilter").children) x.setAttribute("aria-pressed", String(x === b)); draw(); });

  // ---- the frame ----
  const frame = el("dmFrame");
  let ready = false, waiting = [], late = 0, light = false;
  // The frame is sandboxed, so it has no address of its own to send to. It only ever gets bonus names and button presses.
  const send = (type, data = {}) => { const message = { source: "ca-admin", type, ...data }; if (ready) frame.contentWindow.postMessage(message, "*"); else waiting.push(message); };
  const sendConfigs = () => send("configs", { configs: added().filter((c) => c.active).map(({ key, label, inquiry, amountEligible }) => ({ key, label, inquiry, amountEligible, active: true })) });
  function open() {
    ready = false;
    clearTimeout(late);
    late = setTimeout(() => { if (!ready) { el("bnStatus").hidden = false; el("bnStatus").className = "bonus-admin-status error"; el("bnStatus").textContent = "The cards could not be loaded. Reload this page to try again."; } }, 20_000);
    frame.src = "/?demo=1&ticketDemo=1";
  }
  addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.data?.source !== "ca-demo") return;
    const { type } = event.data;
    if (type === "ready") {
      const queued = waiting;
      ready = true; waiting = [];
      sendConfigs();
      if (light) send("theme", { theme: "light" });
      for (const message of queued) if (message.type !== "configs") frame.contentWindow.postMessage(message, "*");
    }
    if (type === "cards") { cards = event.data.cards; draw(); }
    if (type === "states") drawStates(event.data.groups);
  });
  const GROUPS = [["free bonuses", "Free bonus today"], ["birthday", "Birthday"]];
  function drawStates(groups) {
    el("dmStates").innerHTML = groups.map((group, g) => `<div><span>${esc(GROUPS.find(([word]) => group.name.includes(word))?.[1] || group.name)}</span>${group.options.map((option, o) => `<button type="button" data-state="${g}:${o}" aria-pressed="${option.on}">${esc(option.text)}</button>`).join("")}</div>`).join("");
  }
  el("dmStates").addEventListener("click", (event) => { const b = event.target.closest("[data-state]"); if (!b) return; const [group, option] = b.dataset.state.split(":").map(Number); send("state", { group, option }); });
  document.addEventListener("click", (event) => {
    const demo = event.target.closest("[data-demo]"), edit = event.target.closest("[data-edit-config]");
    if (edit) document.querySelector(`#configList [data-edit="${edit.dataset.editConfig}"]`)?.click();
    if (demo) { window.adminShow("demo"); send("jump", { key: demo.dataset.demo }); }
  });
  el("dmReset").addEventListener("click", open);
  el("dmTheme").addEventListener("click", () => { light = !light; send("theme", { theme: light ? "light" : "dark" }); el("dmTheme").textContent = light ? "Widget in dark mode" : "Widget in light mode"; });
  el("dmBig").addEventListener("click", () => { el("dmBig").textContent = el("dmStage").classList.toggle("big") ? "Normal size" : "Bigger for a shared screen"; });

  // The list of added bonuses came in, or one was changed: the widget draws it too.
  new MutationObserver(() => { draw(); if (ready) sendConfigs(); }).observe(el("configList"), { childList: true });
  draw();
  open();
})();
