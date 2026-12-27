// The admin page's test preview. It draws a stand-in for the widget with fake players and uses the same banner, glow and
// ticket popup as the widget (pg-features.js). Every request it makes carries the test header, and the server refuses
// anything with that header except /feature-test (functions/_lib/adapt.js).
(() => {
  const { esc } = PgFeatures;
  const PLAYERS = {
    v: { memberId: "TESTPLAYER01", name: "Test Player One", tier: "Tier V", brand: "TEST96" },
    3: { memberId: "TESTPLAYER02", name: "Test Player Two", tier: "Tier 3", brand: "DEMO88" },
    unknown: { memberId: "TESTPLAYER03", name: "Test Player Three", tier: "", brand: "TEST96" },
  };
  const HOUR = 3_600_000;
  const SPECS = [["memberUserId", "member_id"], ["brand", "member_platform"], ["queries", "query_type"], ["status", "status"], ["transactionId", "transaction_id"], ["paymentGateway", "payment_gateway"], ["amount", "amount"], ["remarks", "remarks"], ["vipLevel", "member_level"]].map(([stateKey, key]) => ({ stateKey, key }));
  const card = document.getElementById("card");
  let settings = { player: "v", inquiry: "", banner: "0", theme: "dark" };
  let login = null, tab = "Retention", popup = null, created = 0, draft = "", catalog = null, startedAt = Date.now(), changedAt = Date.now(), ended = null;
  const usedIds = new Map(); // fake tickets of this test, so the "already exists" question can be tried

  async function call(body) {
    const res = await fetch("/feature-test", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-Mode": "1" }, body: JSON.stringify({ ...login, ...body }) });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "The test request failed.");
    return data;
  }

  const player = () => PLAYERS[settings.player];
  const glow = PgFeatures.createGlow();
  const banner = PgFeatures.createBanner({
    host: document.getElementById("pgBanner"),
    load: async () => {
      if (settings.error) throw new Error("Test: the status cannot be loaded");
      const now = Date.now();
      return {
        now, features: { banner: true, tierGlow: true, quickTicket: true }, ended,
        active: settings.banner === "1" ? { id: "test-maintenance", affects: "Both", note: settings.note ? "Test note: the provider is checking" : "", brands: [], startedAt: startedAt - 2 * HOUR, expectedEndAt: settings.late ? now - HOUR / 2 : null, updatedAt: changedAt } : null,
      };
    },
    getBrand: () => (settings.noChat ? "" : player().brand),
    isTyping: PgFeatures.watchTyping(document),
    wrapPaint: PgFeatures.keepFieldInPlace(document, document.querySelector(".topbar")),
    onChange: () => showButton(),
  });
  const buttonHtml = () => (PgFeatures.wantsQuickTicket({ on: banner.features().quickTicket, inquiries: [settings.inquiry], maintenance: banner.isOnFor(player().brand) }) ? PgFeatures.quickTicketButton("test-chat") : "");
  function showButton() { const slot = card.querySelector(".quick-ticket-slot"); if (slot && slot.innerHTML !== buttonHtml()) slot.innerHTML = buttonHtml(); }

  function draw() {
    if (tab !== "Retention") { card.innerHTML = `<div class="empty-state">${esc(tab)} tab (empty in the test). The banner stays above.</div>`; return; }
    if (settings.noChat) { card.innerHTML = '<div class="empty-state">No chat currently open — select a conversation in LiveChat to see it here.</div>'; return; }
    const { memberId, name, tier } = player();
    const look = glow(memberId, tier, true);
    card.innerHTML = `<div class="chat-card">
      <section class="ca-section ca-customer-section"><div class="ca-section-head"><div><strong>Customer</strong></div></div>
        <label class="field-label">Username or user ID</label><div class="username-row"><input class="input mono" value="${esc(memberId)}" readonly /></div>
        <div class="quick-ticket-slot">${buttonHtml()}</div>
        <div class="player-info-slot"><div class="player-info"><div class="pi-field"><span class="pi-label">Last username</span><span class="pi-value">${esc(memberId)}</span></div><div class="pi-field pi-name"><span class="pi-label">Name</span><span class="pi-value">${esc(name)}</span></div>
        <div class="pi-field pi-tier"><span class="pi-label">Tier</span><span class="pi-value">${tier ? `<span class="tier-pill${look.className}"${look.style}>${esc(tier)}</span>` : '<span class="pi-muted">—</span>'}</span></div></div></div></section>
      <section class="ca-section ca-case-section"><div class="ca-section-head"><div><strong>Case details</strong></div></div>
        <label class="field-label">Inquiry</label><div class="inquiry-select"><div class="inquiry-box"><div class="inquiry-chips">${settings.inquiry ? `<span class="inquiry-chip">${esc(settings.inquiry)}</span>` : '<span class="pi-muted">Choose it with the controls</span>'}</div></div></div>
        <label class="field-label" for="testNote">Type here while the banner changes</label><textarea id="testNote" class="input" rows="3">${esc(draft)}</textarea></section></div>`;
  }

  async function openTicket() {
    if (popup) return;
    catalog = catalog || await call({ action: "options" });
    const list = (key) => catalog.fields.find((field) => field.key === key)?.options || [];
    const departments = catalog.departments.filter((item) => !settings.noDepartment || item.code !== "PYM_MYR");
    popup = PgFeatures.openQuickTicket({
      chatId: settings.player, player: player(), note: "TEST MODE, nothing is saved or sent",
      options: { queries: list("query_type"), gateways: list("payment_gateway"), statuses: list("status"), levels: list("member_level").filter((option) => !settings.noLevel || option.value !== "VVIP"), brands: list("member_platform"), departments, markets: catalog.markets },
      statusDefault: settings.noStatus ? "" : catalog.fields.find((field) => field.key === "status").defaultValue,
      // Test files never leave the page, so a big picture only needs a small stand-in with its name.
      shrink: async (file) => (/^image\//.test(file.type) ? new File(["test"], file.name, { type: file.type }) : file),
      findDuplicate: async (id) => (usedIds.has(id.toLowerCase()) ? [usedIds.get(id.toLowerCase())] : []),
      create: async ({ values, files }) => {
        const built = PgFeatures.buildTicketFields({ specs: SPECS, fieldFor: (spec) => catalog.fields.find((field) => field.key === spec.key), values, departments, markets: catalog.markets });
        if (built.error) return { ok: false, error: built.error };
        const result = await call({ action: "create", fields: built.fields, number: created + 1 });
        created += 1;
        usedIds.set(values.transactionId.toLowerCase(), result.ref);
        return { ...result, wouldSend: { ...result.wouldSend, ...(files.length ? { attachments: files.map((file) => file.name) } : {}) } };
      },
      onCreated: (result, place) => { const sent = document.createElement("pre"); sent.className = "input mono"; sent.style.cssText = "white-space:pre-wrap;font-size:11px;margin:12px 0 0"; sent.textContent = `Would send:\n${JSON.stringify(result.wouldSend, null, 2)}`; place.append(sent); },
      onClose: () => { popup = null; },
    });
  }

  document.addEventListener("input", (event) => { if (event.target.id === "testNote") draft = event.target.value; });
  document.addEventListener("click", (event) => {
    const next = event.target.closest?.("[data-tab]")?.dataset.tab;
    if (next) { tab = next; for (const button of document.querySelectorAll("[data-tab]")) button.classList.toggle("active", button.dataset.tab === tab); draw(); }
    if (event.target.closest?.('[data-action="openQuickTicket"]')) openTicket().catch((error) => { card.querySelector(".quick-ticket-slot").append(Object.assign(document.createElement("div"), { className: "quick-ticket-problem", textContent: error.message })); });
  });
  window.addEventListener("message", async (event) => {
    if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== "pg-test") return;
    const before = settings;
    settings = event.data.settings;
    login = event.data.login;
    if (event.data.reset) { popup?.close(); banner.reset(); usedIds.clear(); created = 0; draft = ""; ended = null; tab = "Retention"; startedAt = changedAt = Date.now(); for (const button of document.querySelectorAll("[data-tab]")) button.classList.toggle("active", button.dataset.tab === tab); }
    else {
      if (settings.banner !== before.banner) ended = settings.banner === "0" ? { id: "test-maintenance", brands: [], endedAt: Date.now() } : null;
      if (["banner", "late", "note"].some((name) => settings[name] !== before[name])) changedAt = Date.now();
    }
    document.documentElement.dataset.theme = settings.theme;
    popup?.chatChanged(settings.noChat ? "" : settings.player);
    const only = (key) => Object.keys(settings).every((name) => name === key || settings[name] === before[name]);
    if (event.data.reset || !["banner", "late", "note", "error", "theme"].some(only) || !card.children.length) draw();
    await banner.refresh();
    banner.paint();
  });
  draw();
  setInterval(banner.tick, 5_000);
})();
