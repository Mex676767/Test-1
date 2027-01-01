// The widget as a demo: /?demo=1&ticketDemo=1, used by the admin page ("Demo for agents" and the cards of "All bonuses").
// It is the real widget with an example player. Three things keep it apart from real data:
//   1. index.html tells the browser to block every request of the page (Content-Security-Policy) before anything runs;
//   2. this file answers the widget's own fetch() with samples, so nothing even tries to leave;
//   3. the admin page shows it in a sandboxed frame, where it cannot see the saved LiveChat logins.
// Agents never load this file.
(() => {
  if (!window.CA_DEMO) return;
  const NAME = "Demo Player", USER = "demo001", AGENT = "Demo Agent", CHAT = "preview-test";
  const BRANDS = ["AC", "ACE", "BIG", "BM", "DB", "EZ", "FUN", "HOT", "JK", "JOM", "JUS", "LPK", "MAX", "MY", "NOW", "OG", "OMG", "ONG", "PP", "RM", "RUSH", "SA", "SK", "SPIN", "VS", "YES", "ZAS"];
  let configs = []; // the bonuses added on the admin page: their names only, sent by that page

  // Saved things live in this page only, and are gone when it closes.
  function memory() {
    const kept = new Map();
    return { getItem: (key) => kept.get(String(key)) ?? null, setItem: (key, value) => { kept.set(String(key), String(value)); }, removeItem: (key) => { kept.delete(String(key)); }, clear: () => kept.clear(), key: (index) => [...kept.keys()][index] ?? null, get length() { return kept.size; } };
  }
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { value: memory() });
  // No LiveChat around it, no windows, no links out.
  Object.defineProperty(window, "LiveChat", { get: () => undefined, set() { } });
  window.open = () => null;
  addEventListener("click", (event) => { if (event.target.closest?.("a[href]")) event.preventDefault(); }, true);

  const ANSWERS = {
    "/app-bootstrap": () => ({ ok: true, agents: [AGENT], brands: BRANDS, bonuses: configs }),
    "/lark-pic-list": () => ({ ok: true, pics: [AGENT] }),
    "/lark-brand-list": () => ({ ok: true, brands: BRANDS }),
    "/bonus-config": () => ({ ok: true, configured: true, configs }),
    "/pg-maintenance": () => ({ ok: true, now: Date.now(), features: { banner: true, tierGlow: true, quickTicket: true }, active: null, ended: null }),
    "/lark-search": () => ({ ok: true, row: { tier: "Tier 3", customerName: NAME }, otherBrands: [], lookupWarnings: [], caRecordId: null, justCreated: false, notVip: false }),
  };
  window.fetch = async (input) => {
    const path = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, location.href).pathname;
    const body = ANSWERS[path]?.() || { ok: false, error: "Demo: nothing is saved or sent." };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  // What belongs to the admin preview is not shown to agents; the page appears once the example player is in.
  document.head.append(Object.assign(document.createElement("style"), { textContent: "html:not(.demo-ready) body { visibility: hidden; } .hw-preview-switch, .preview-example-control, .preview-readonly-note, .preview-mode-badge, .preview-reset-btn { display: none !important; } .demo-away { margin: 40px 24px; color: var(--text-muted); text-align: center; line-height: 1.6; }" }));
  // Knowledge and QA open with examples; both pages lock themselves for that (see the top of their index.html). Blast is never opened inside the demo.
  new MutationObserver(() => {
    for (const frame of document.querySelectorAll("iframe[data-src]")) {
      if (frame.dataset.src === "/qa/index.html" || frame.dataset.src === KNOWLEDGE) continue; // app.js adds ?preview=1 to QA: its made-up chats
      if (frame.dataset.src === "/knowledge/index.html") { frame.dataset.src = KNOWLEDGE; frame.addEventListener("load", () => sendTheme(frame)); continue; }
      frame.replaceWith(Object.assign(document.createElement("p"), { className: "demo-away", textContent: "This tab opens in the real app. The demo has the other tabs." }));
    }
  }).observe(document, { childList: true, subtree: true });

  const KNOWLEDGE = "/knowledge/index.html?demo=1";
  const sendTheme = (frame) => frame.contentWindow?.postMessage({ source: "ca-demo", type: "theme", light: document.documentElement.dataset.theme === "light" }, "*");
  new MutationObserver(() => { const frame = document.querySelector("#knowledgeView iframe"); if (frame?.src) sendTheme(frame); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  const tell = (type, data) => { if (window.parent !== window) window.parent.postMessage({ source: "ca-demo", type, ...data }, location.origin); };
  const all = (selector, where = document) => [...where.querySelectorAll(selector)];
  const cardsNow = () => all("#chatList .ticket-stack > .ticket");
  const keyOf = (card) => card.querySelector("[data-program]")?.dataset.program || "";

  document.addEventListener("DOMContentLoaded", () => {
    // app.js has run: its functions and variables are used from here on, so the demo follows every change of the widget.
    const fill = window.applyPreviewSampleState;
    window.applyPreviewSampleState = (chat) => {
      fill(chat);
      const sample = state[chat.chatId];
      if (!sample || sample.demo) { if (sample?.matchedRow) delete sample.matchedRow.halloween; return; }
      Object.assign(sample, { demo: true, username: USER, usernameDraft: USER, ticketRecord: null, ticketRef: "", ticketLookupRef: "" });
      sample.matchedRow.customerName = NAME;
      delete sample.matchedRow.halloween; // over since October 2026: agents do not see it any more
    };
    const notes = { relationship: [], action: [] };
    window.postConsoleNote = async (_player, { list, note, type }) => {
      const lines = notes[type === "action" ? "action" : "relationship"];
      if (list) return { ok: true, notes: [...lines] };
      lines.unshift({ note, by: AGENT, at: "" });
      return { ok: true, saved: true };
    };
    selectedAgent = AGENT;
    agentLocked = true;
    window.updateAgentBadge();
    activeChats[0].customerName = NAME;
    delete state[CHAT];
    birthdayPreviewDobSet = false; // the new example player has a birthday today again
    draw();

    const TEXTS = ".note-msg, .birthday-note, .player-name-help, .ticket-inbox-preview-note, .claim-ticket-preview";
    const plain = () => {
      const brand = document.querySelector(".brand-name");
      if (brand && brand.textContent !== "Customer Approaching") brand.textContent = "Customer Approaching";
      for (const line of all(TEXTS)) if (/^(Test mode|Admin preview|Preview only|This preview)/.test(line.textContent.trim())) line.textContent = "Demo: nothing is saved.";
      // This line also holds the Remove button, so only its words change.
      for (const line of all(".birthday-file-name")) if (/^Admin preview/.test(line.firstChild?.data?.trim() || "")) line.firstChild.data = "Demo: nothing is saved. ";
    };
    plain();
    new MutationObserver(() => { plain(); sendStates(); }).observe(document.body, { childList: true, subtree: true });
    document.documentElement.classList.add("demo-ready");
    sendCards();
    tell("ready");
  });
  function draw() {
    window.ensureChatState(activeChats[0]);
    state[CHAT].expanded = true;
    window.renderChats(activeChats);
  }

  // The cards exactly as the widget draws them: the admin page has no list of its own that could get old.
  function sendCards() {
    tell("cards", { cards: cardsNow().map((card) => {
      const key = keyOf(card), text = (selector) => card.querySelector(selector)?.textContent.trim() || "", meta = card.querySelector(".ticket-meta"), parts = [];
      for (const walker = document.createTreeWalker(meta, NodeFilter.SHOW_TEXT); walker.nextNode();) { const part = walker.currentNode; parts.push([part.textContent, part.parentElement === meta ? "" : part.parentElement.className]); }
      return {
        key, name: text(".ticket-name"), mark: text(".ticket-icon"), tone: card.className.match(/bonus-tone-(\w+)/)?.[1] || "", code: meta.classList.contains("code"), value: parts, button: text(".claim-btn"),
        kind: configuredBonusPrograms.some((item) => item.key === key) ? "added" : FREE_BONUS_PROGRAMS.has(key) ? "free" : "reload", inquiry: window.resolveInquiryForProgram(key, meta.textContent.trim()) || "",
      };
    }) });
  }
  // The widget's own preview switches (hidden here) are pressed from the admin page.
  let lastStates = "";
  function sendStates() {
    const groups = all(".hw-preview-switch").map((row) => ({ name: row.querySelector("span")?.textContent || "", options: all("button", row).map((button) => ({ text: button.textContent, on: button.classList.contains("on") })) }));
    if (JSON.stringify(groups) !== lastStates) { lastStates = JSON.stringify(groups); tell("states", { groups }); }
  }
  function jump(key) {
    document.getElementById("retentionTab")?.click();
    const card = cardsNow().find((item) => keyOf(item) === key);
    if (!card) return;
    card.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    card.style.outline = "2px solid var(--text)"; card.style.outlineOffset = "3px";
    setTimeout(() => { card.style.outline = card.style.outlineOffset = ""; }, 1600);
  }
  addEventListener("message", async (event) => {
    // Only our own admin page may speak to the demo: another website could put it in a frame too.
    if (window.parent === window || event.source !== window.parent || event.origin !== location.origin || event.data?.source !== "ca-admin") return;
    const { type, key, group, option, theme } = event.data;
    if (type === "configs") {
      configs = event.data.configs;
      await window.fetchConfiguredBonusPrograms();
      draw();
      sendCards();
    }
    if (type === "states") { lastStates = ""; sendStates(); }
    if (type === "state") all("button", all(".hw-preview-switch")[group]).at(option)?.click();
    if (type === "jump") jump(key);
    if (type === "theme") window.applyTheme(theme === "light" ? "light" : "dark");
  });
})();
