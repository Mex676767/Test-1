// PG maintenance banner, Tier V glow and the quick PG ticket: the parts agents see. The widget (app.js) and the admin
// page's test area (pg-test.html) both use this file, so what is tested there is what agents get. Nothing in here calls a
// server: whoever uses it passes in how to load, look for duplicates and create.
(function (root) {
  "use strict";

  const LOG_AS = "PG Maintenance";
  const GREEN_MS = 10 * 60_000;
  const POLL_MS = 60_000;
  const NUDGE_GAP_MS = 10_000;
  const TYPING_MS = 3_000;
  const OLD_ANSWER_MS = 2 * 60_000;
  const GLOW_PULSE_MS = 4_000;
  const TIER_V_REMARK = "Please prioritise this withdrawal as this is a Tier V player";
  const CANCEL_REMARK = "Please cancel this withdrawal.";
  const CANCEL_REMARK_TIER_V = "Please cancel this withdrawal. Please prioritise as this is a Tier V player.";

  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const slug = (value) => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const two = (number) => String(number).padStart(2, "0");
  // Malaysia time whatever the computer's own time zone is.
  const malaysia = (ms) => new Date(Number(ms) + 8 * 3_600_000);
  const clock = (ms) => { const at = malaysia(ms); return `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}`; };
  const dateTime = (ms) => { const at = malaysia(ms); return `${two(at.getUTCDate())}/${two(at.getUTCMonth() + 1)}/${at.getUTCFullYear()} ${clock(ms)}`; };
  function duration(ms) {
    const minutes = Math.max(0, Math.round(ms / 60_000));
    const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), rest = minutes % 60;
    return [days && `${days}d`, hours && `${hours}h`, (rest || minutes < 60) && `${rest}m`].filter(Boolean).join(" ");
  }

  /* ---- banner ---- */

  const sameBrand = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const isForBrand = (record, brand) => !record.brands?.length || (!!brand && record.brands.some((item) => sameBrand(item, brand)));
  // With no chat open or the brand not known yet, a brand-only maintenance is still shown, with its brand names.
  const isShownFor = (record, brand) => !brand || isForBrand(record, brand);

  function bannerHtml({ active = null, ended = null, brand = "", now, folded = false, failed = false, lastOkAt = 0, adminOnly = false }) {
    const admin = adminOnly ? '<span class="pg-admin-only">Only you see this here: the Banner switch is OFF for agents</span>' : "";
    const stale = failed && lastOkAt ? `<span class="pg-stale">Last checked ${clock(lastOkAt)}</span>` : "";
    if (!active || !isShownFor(active, brand)) {
      if (!ended || now - ended.endedAt >= GREEN_MS || !isShownFor(ended, brand)) return "";
      return `<div class="pg-green"><strong>PG is back to normal</strong>${admin}${stale}</div>`;
    }
    if (folded) return `<button type="button" class="pg-red pg-folded" data-pg="unfold" aria-expanded="false"><strong>PG MAINTENANCE${adminOnly ? " (admin only)" : ""}</strong>${stale}<span aria-hidden="true">▾</span></button>`;
    const facts = [
      `Affects: ${esc(active.affects)}`, `Since: ${dateTime(active.startedAt)}`,
      `Expected end: ${active.expectedEndAt ? dateTime(active.expectedEndAt) : "Not confirmed"}`,
      !brand && active.brands?.length ? `Brands: ${active.brands.map(esc).join(", ")}` : "",
    ].filter(Boolean).map((fact) => `<span>${fact}</span>`).join('<i aria-hidden="true"> | </i>');
    const late = active.expectedEndAt && now > active.expectedEndAt;
    return `<div class="pg-red"><button type="button" class="pg-fold" data-pg="fold" aria-expanded="true" title="Fold to one line" aria-label="Fold to one line">▴</button><div class="pg-item"><strong>PG MAINTENANCE</strong><div class="pg-facts">${facts}</div>${late ? '<div class="pg-late">Expected end has passed</div>' : ""}${active.note ? `<div class="pg-note">${esc(active.note)}</div>` : ""}</div><div class="pg-foot"><span>Log the inquiry as ${LOG_AS} if the chat is about this</span>${stale}</div>${admin}</div>`;
  }

  const OFF = Object.freeze({ banner: false, tierGlow: false, quickTicket: false });
  const switchesOf = (features) => ({ banner: features?.banner === true, tierGlow: features?.tierGlow === true, quickTicket: features?.quickTicket === true });

  // Keeps one banner up to date. `load` answers { now, features, active, ended } or throws; then the last known banner stays.
  // `isTyping` true holds a change back, so the form does not move under the agent's hands; it is applied a moment later.
  function createBanner({ host, load, getBrand = () => "", isTyping = () => false, onChange = () => {}, wrapPaint = (paint) => paint(), now = () => Date.now(), store = null }) {
    let data = null, features = OFF, failed = false, lastOkAt = 0, askedAt = -Infinity, offset = 0, busy = null, painted = "", told = "", generation = 0, rev = 0, revAt = -Infinity;
    // Folding is remembered for this version of the notice only: a new or edited one opens again.
    const version = () => (data?.active ? `${data.active.id}:${data.active.updatedAt || 0}` : "");
    let folded = (() => { try { return store?.getItem("pg-banner-folded") || ""; } catch (_) { return ""; } })();
    const fold = (value) => { folded = value; try { store?.setItem("pg-banner-folded", value); } catch (_) { } };
    const serverNow = () => now() + offset;

    function paint({ force = false } = {}) {
      const html = features.banner && data ? bannerHtml({ ...data, brand: getBrand(), now: serverNow(), folded: folded === version(), failed, lastOkAt: lastOkAt + offset }) : "";
      const state = JSON.stringify([features, data?.active || null]);
      if (html === painted && state === told) return;
      if (!force && isTyping()) return; // the next tick tries again
      const changed = state !== told;
      wrapPaint(() => {
        if (html !== painted) { host.innerHTML = html; host.hidden = !html; painted = html; }
        if (changed) { told = state; onChange(); }
      });
    }

    function take(next) {
      lastOkAt = now();
      failed = false;
      // The server's storage can still answer with an older state for a minute or so after a change: keep the newer one.
      const nextRev = Number(next.rev) || 0;
      if (nextRev < rev && now() - revAt < OLD_ANSWER_MS) return;
      if (nextRev !== rev) { rev = nextRev; revAt = now(); }
      data = { active: next.active || null, ended: next.ended || null, adminOnly: next.adminOnly === true };
      features = switchesOf(next.features);
      offset = Number.isFinite(next.now) ? next.now - lastOkAt : 0;
    }

    function refresh() {
      if (busy) return busy;
      askedAt = now();
      const mine = ++generation;
      busy = (async () => {
        try {
          const next = await load();
          if (mine !== generation) return;
          take(next);
        } catch (_) {
          if (mine === generation) failed = true;
        } finally {
          if (mine === generation) { busy = null; paint(); }
        }
      })();
      return busy;
    }

    function click(event) {
      const what = event.target.closest?.("[data-pg]")?.dataset.pg;
      if (!what) return;
      fold(what === "fold" ? version() : "");
      paint({ force: true });
    }
    host.addEventListener?.("click", click);

    return {
      refresh, paint,
      // The admin page hands over what it just saved.
      show: (next) => { take(next); paint({ force: true }); },
      // Called often: asks the server again once a minute, and moves the texts that depend on the time.
      tick: () => (now() - askedAt >= POLL_MS ? refresh() : paint()),
      chatOpened: () => { paint({ force: true }); return now() - askedAt >= NUDGE_GAP_MS ? refresh() : undefined; },
      features: () => features,
      // Whether a maintenance certainly applies to this brand (a brand-only one does not, while the brand is unknown).
      isOnFor: (brand) => !!(features.banner && data?.active && isForBrand(data.active, brand)),
      reset: () => { generation += 1; busy = null; data = null; features = OFF; failed = false; rev = 0; askedAt = -Infinity; fold(""); paint({ force: true }); },
    };
  }

  // True while the agent is typing in the page (or in one of its own frames, such as Blast).
  function watchTyping(doc, now = () => Date.now()) {
    let last = -Infinity;
    const attached = new WeakSet();
    const attach = (target) => {
      if (!target || attached.has(target)) return;
      attached.add(target);
      for (const type of ["input", "keydown", "compositionupdate"]) target.addEventListener(type, () => { last = now(); }, true);
    };
    attach(doc);
    doc.addEventListener("load", (event) => { if (event.target?.tagName === "IFRAME") { try { attach(event.target.contentDocument); } catch (_) { } } }, true);
    return () => now() - last < TYPING_MS;
  }

  // Runs a change of the header's height while keeping the field the agent is in at the same place on the screen.
  function keepFieldInPlace(doc, header) {
    return (change) => {
      const field = doc.activeElement;
      const inField = field && field !== doc.body && !header.contains(field) && field.getBoundingClientRect;
      const html = doc.documentElement;
      const before = inField ? field.getBoundingClientRect().top : 0;
      html.style.overflowAnchor = "none";
      change();
      html.classList.toggle("pg-banner-on", !!header.querySelector(".pg-banner:not([hidden])"));
      if (inField && doc.contains(field)) {
        const win = doc.defaultView;
        win.scrollBy(0, field.getBoundingClientRect().top - before);
        const hiddenBy = header.getBoundingClientRect().bottom - field.getBoundingClientRect().top;
        if (field.tagName !== "IFRAME" && hiddenBy > 0 && before > 0) win.scrollBy(0, -hiddenBy - 8);
      }
      doc.defaultView.requestAnimationFrame(() => { html.style.overflowAnchor = ""; });
    };
  }

  /* ---- Tier V ---- */

  const isTierV = (tier) => /^(?:tier_?)?v$/.test(slug(tier));
  // Class and style for the tier badge. The badge is redrawn often, so the pulse carries on from when it first showed
  // instead of starting again each time; after that the glow is steady.
  function createGlow(now = () => Date.now()) {
    let shown = { key: "", at: 0 };
    return (key, tier, on) => {
      if (!on || !isTierV(tier)) { if (shown.key === key) shown = { key: "", at: 0 }; return { className: "", style: "" }; }
      if (shown.key !== key) shown = { key, at: now() };
      const age = now() - shown.at;
      return age < GLOW_PULSE_MS ? { className: " tier-v-glow tier-v-pulse", style: ` style="animation-delay:-${age}ms"` } : { className: " tier-v-glow", style: "" };
    };
  }

  /* ---- ticket fields ---- */

  // What /ticket-create is sent, from the values of a ticket form. The New ticket form and the quick ticket both use it.
  // specs: [{ stateKey }]; fieldFor(spec) gives the live field or nothing.
  function buildTicketFields({ specs, fieldFor, values, departments, markets }) {
    const fields = {};
    for (const spec of specs) {
      const field = fieldFor(spec);
      const value = values[spec.stateKey];
      if (!field || value === "" || value === null || value === undefined) continue;
      if (field.type === "NUMBER" || field.type === "CURRENCY") {
        const numericValue = Number(value);
        if (!Number.isFinite(numericValue)) return { error: `${field.label} must be a number.` };
        fields[field.key] = numericValue;
      } else fields[field.key] = value;
    }
    const department = departments.find((item) => String(item.id) === String(values.departmentId));
    if (!department) return { error: "Choose a valid destination department." };
    fields.toDepartment = department.code || department.name;
    if (values.marketId) {
      const market = markets.find((item) => String(item.id) === String(values.marketId));
      if (!market) return { error: "Choose a valid market." };
      fields.market = market.code || market.label;
    }
    return { fields };
  }

  /* ---- quick PG ticket ---- */

  const KINDS = [
    { key: "delay", label: "WD Delay", query: "WD DELAY", maintenance: true },
    { key: "cancel", label: "Cancel Withdrawal", query: "OTHERS (FOR PYM)", gateway: "cancel_withdrawal", maintenance: true },
    { key: "others", label: "Others" },
  ];
  const QUICK_FIELDS = [
    ["transactionId", "Transaction ID"], ["paymentGateway", "Payment Gateway"], ["amount", "Amount"], ["status", "Status"],
    ["queries", "Query type"], ["memberUserId", "Member ID"], ["brand", "Brand"], ["departmentId", "Department"],
    ["marketId", "Market"], ["vipLevel", "Level"], ["remarks", "Remarks"],
  ];
  const NUMBERLIKE = /^\d+(?:\.\d+)?$/;
  const plainAmount = (value) => String(value ?? "").replace(/[,\s]/g, "");
  const activeOptions = (options) => (options || []).filter((option) => option && option.isActive !== false && option.value !== undefined && option.value !== null)
    .map((option) => ({ value: String(option.value), label: String(option.label ?? option.value) }));
  // An option by its own ID; its name only counts when it is exactly the same text.
  const pick = (options, wanted) => options.find((option) => slug(option.value) === slug(wanted)) || options.find((option) => slug(option.label) === slug(wanted));

  // A field's own default. The live form calls it "default"; "defaultValue" is the older name.
  const fieldDefault = (field) => { const own = field?.default ?? field?.defaultValue ?? ""; return String((typeof own === "object" ? own?.value : own) ?? "").trim(); };

  // The form's rules, without any page: what is filled in, what is still missing, and what happens on Create.
  // options: live lists only ({ queries, gateways, statuses, levels, brands, departments, markets }).
  // required: which of "paymentGateway" and "amount" the ticket system itself insists on; otherwise they may stay empty.
  // The status is never asked for: it is PYM PROCESSING. Only if the ticket system no longer has that one, its own default or Open.
  function quickTicketModel({ player, options, required = [], statusDefault = "", defaultMarket = "", amount = "", create, findDuplicate }) {
    const lists = {
      queries: activeOptions(options.queries), paymentGateway: activeOptions(options.gateways), status: activeOptions(options.statuses), vipLevel: activeOptions(options.levels), brand: activeOptions(options.brands),
      departmentId: (options.departments || []).map((item) => ({ value: String(item.id), label: String(item.name || item.code || item.id), code: item.code })),
      marketId: (options.markets || []).map((item) => ({ value: String(item.id), label: String(item.label || item.code || item.id), code: item.code })),
    };
    const problems = {};
    const optional = new Set(["remarks", "status", ...["paymentGateway", "amount"].filter((key) => !required.includes(key))]);
    const shared = { transactionId: "", amount: String(amount ?? ""), remarks: "", memberUserId: String(player.memberId || "") };
    const auto = new Set(["memberUserId", "amount"].filter((key) => shared[key]));
    const fill = (key, option, problem) => {
      shared[key] = option ? option.value : "";
      if (option) auto.add(key); else problems[key] = problem;
    };
    const byCode = (list, code, name) => list.find((item) => slug(item.code) === slug(code)) || (name ? list.find((item) => slug(item.label) === slug(name)) : undefined);
    fill("departmentId", byCode(lists.departmentId, "PYM_MYR", "PAYMENT MYR/PHP/PKR"), "PAYMENT MYR/PHP/PKR was not found in the list. Please pick the department.");
    fill("marketId", byCode(lists.marketId, defaultMarket || "MYR", defaultMarket ? "" : "Malaysia"), "The default market was not found. Please pick the market.");
    fill("vipLevel", pick(lists.vipLevel, "VVIP"), "VVIP was not found in the list. Please pick the level.");
    const usualStatus = pick(lists.status, "PYM PROCESSING") || (statusDefault && pick(lists.status, statusDefault)) || pick(lists.status, "Open");
    fill("status", usualStatus, "");
    fill("brand", player.brand ? pick(lists.brand, player.brand) : undefined, player.brand ? `${player.brand} was not found in the list. Please pick the brand.` : "The brand of this chat is not known. Please pick it.");

    // Query type belongs to the button; the payment gateway is one choice for WD Delay and Others, and its own for Cancel.
    const own = {};
    for (const kind of KINDS) {
      const query = kind.query ? pick(lists.queries, kind.query) : undefined;
      own[`${kind.key}:queries`] = { value: query?.value || "", auto: !!query, problem: kind.query && !query ? `${kind.query} was not found in the list. Please pick the query type.` : "" };
    }
    const cancel = pick(lists.paymentGateway, "cancel_withdrawal");
    own["cancel:paymentGateway"] = { value: cancel?.value || "", auto: !!cancel, problem: cancel ? "" : "CANCEL WITHDRAWAL was not found in the list. Please pick the payment gateway." };
    own["pick:paymentGateway"] = { value: "", auto: false, problem: "" };
    const slot = (key) => (key === "queries" ? own[`${kind}:queries`] : key === "paymentGateway" ? own[kind === "cancel" ? "cancel:paymentGateway" : "pick:paymentGateway"] : null);

    let kind = "", busy = false, done = false, agreedTo = null;
    // The remarks follow the chosen button until the agent changes them; the agent's own words then stay for every button.
    let ownRemarks = false;
    const usualRemarks = () => { const tierV = isTierV(player.tier); return kind === "cancel" ? (tierV ? CANCEL_REMARK_TIER_V : CANCEL_REMARK) : tierV ? TIER_V_REMARK : ""; };
    const get = (key) => (key === "remarks" && !ownRemarks ? usualRemarks() : kind && slot(key) ? slot(key).value : shared[key] ?? "");
    const badAmount = () => { const amount = plainAmount(get("amount")); return !!amount && !(NUMBERLIKE.test(amount) && Number(amount) > 0); };
    const problem = (key) => (key === "amount" && badAmount() ? `Type a number above 0${optional.has(key) ? ", or leave it empty" : ""}.` : get(key) ? "" : (kind && slot(key) ? slot(key).problem : problems[key]) || "");
    const values = () => ({ ...Object.fromEntries(QUICK_FIELDS.map(([key]) => [key, String(get(key)).trim()])), amount: plainAmount(get("amount")), status: get("status") || usualStatus?.value || "" });
    const missing = () => {
      if (!kind) return ["kind"];
      const now = values();
      return QUICK_FIELDS.map(([key]) => key).filter((key) => (now[key] ? key === "amount" && badAmount() : !optional.has(key)));
    };
    return {
      player,
      get kind() { return kind; },
      get busy() { return busy; },
      get done() { return done; },
      choose(next) { if (KINDS.some((item) => item.key === next)) kind = next; },
      get, problem, values, missing,
      isOptional: (key) => optional.has(key),
      isAuto: (key) => (key === "remarks" ? !ownRemarks && !!usualRemarks() : kind && slot(key) ? slot(key).auto : auto.has(key)),
      set(key, value) {
        if (key === "remarks") ownRemarks = true;
        const target = kind && slot(key);
        if (target) { target.value = String(value); target.auto = false; } else { shared[key] = String(value); auto.delete(key); }
      },
      options: (key) => lists[key] || [],
      hasList: (key) => !!lists[key],
      // { ok, ref, ... } | { ok: false, error } | { ask: true, refs | unchecked } | { ignored: true }
      async submit(extra = {}) {
        if (busy || done || missing().length) return { ignored: true };
        busy = true;
        try {
          const now = values();
          if (agreedTo !== now.transactionId) {
            let refs = [], unchecked = false;
            try { refs = await findDuplicate(now.transactionId); } catch (_) { unchecked = true; }
            if (refs.length || unchecked) { agreedTo = now.transactionId; return { ask: true, refs, unchecked }; }
          }
          const result = await create({ values: now, kind, ...extra });
          if (result.ok) done = true;
          return result;
        } catch (error) {
          return { ok: false, error: error.message || "The ticket could not be created." };
        } finally { busy = false; }
      },
    };
  }

  const FILE_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
  const FILE_MAX_BYTES = 1024 * 1024;
  function fileProblem(files, added) {
    if (files.length + added.length > 6) return "You can attach up to 6 files.";
    for (const file of added) {
      const name = file.name || "Attachment";
      if (!file.size) return `${name} is empty.`;
      if (!FILE_TYPES.includes(file.type)) return `${name} must be PNG, JPG, WEBP, or PDF.`;
      if (file.size >= FILE_MAX_BYTES) return `${name} must be under 1MB.`;
    }
    return "";
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) { }
    const box = document.createElement("textarea");
    box.value = text;
    box.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { }
    box.remove();
    return ok;
  }

  // The popup. Only closes on Cancel, Close, or Escape while nothing was typed. Returns { chatChanged(chatId), close() }.
  function openQuickTicket({ chatId, note = "", shrink = async (file) => file, onClose = () => {}, onCreated = () => {}, ...rules }) {
    const model = quickTicketModel(rules);
    const { player } = model;
    const files = [];
    let edited = false, preparing = false;
    document.getElementById("quickTicketOverlay")?.remove();
    const overlay = document.createElement("div");
    overlay.id = "quickTicketOverlay";
    overlay.className = "claim-ticket-backdrop";
    const who = `${esc(player.memberId || "player not looked up")}${player.brand ? ` · ${esc(player.brand)}` : ""}`;
    overlay.innerHTML = `<div class="claim-ticket-card quick-ticket" role="dialog" aria-modal="true" aria-labelledby="quickTicketTitle">
      <div class="claim-ticket-head"><span class="claim-ticket-mark" aria-hidden="true">🎫</span><div><h3 id="quickTicketTitle">Open PG ticket</h3><p class="claim-ticket-intro">For <strong>${who}</strong></p></div></div>
      ${note ? `<div class="claim-ticket-preview">${esc(note)}</div>` : ""}
      <div class="quick-ticket-other" role="alert" hidden>You opened another chat. This ticket is still for <strong>${who}</strong>.</div>
      <div class="quick-ticket-body">
        <div class="quick-ticket-kinds" role="group" aria-label="What is the ticket about?">${KINDS.map((item) => `<button type="button" data-kind="${item.key}" aria-pressed="false">${item.label}</button>`).join("")}</div>
        <div class="quick-ticket-form"></div>
        <div class="quick-ticket-files" hidden>
          <span class="field-label">Attachment (optional)</span>
          <label class="ticket-file-button"><input type="file" accept="${FILE_TYPES.join(",")}" multiple /><span>Choose files or press Ctrl+V</span></label>
          <div class="ticket-attachment-list"></div>
        </div>
        <div class="claim-ticket-email" hidden><input type="text" inputmode="email" autocomplete="email" class="input mono" placeholder="Your ticket account email: name@company.com" aria-label="Your ticket account email" /></div>
        <div class="claim-ticket-status" role="alert"></div>
      </div>
      <div class="claim-ticket-actions"><button type="button" class="secondary-btn" data-quick="cancel">Cancel</button><button type="button" class="submit-btn" data-quick="create" disabled>Create ticket</button></div>
    </div>`;
    document.body.appendChild(overlay);
    const at = (selector) => overlay.querySelector(selector);
    const form = at(".quick-ticket-form"), createButton = at('[data-quick="create"]'), cancelButton = at('[data-quick="cancel"]');
    const statusLine = at(".claim-ticket-status"), emailRow = at(".claim-ticket-email"), emailInput = emailRow.querySelector("input");
    const say = (text) => { statusLine.textContent = text; };

    function control(key, label) {
      const id = `quick-ticket-${key}`;
      const value = model.get(key);
      const option = (item) => `<option value="${esc(item.value)}" ${item.value === value ? "selected" : ""}>${esc(item.label)}</option>`;
      if (model.hasList(key)) {
        return `<select id="${id}" class="input" data-field="${key}"><option value="">${!model.isOptional(key) ? "Please select" : key === "status" ? "Ticket default" : "Not set"}</option>${model.options(key).map(option).join("")}</select>`;
      }
      if (key === "remarks") return `<textarea id="${id}" class="input" data-field="${key}" rows="3" placeholder="Type here">${esc(value)}</textarea>`;
      return `<input id="${id}" class="input mono" data-field="${key}" type="text" autocomplete="off" ${key === "amount" ? 'inputmode="decimal"' : ""} value="${esc(value)}" placeholder="Type here" aria-label="${esc(label)}" />`;
    }
    function drawForm() {
      for (const button of overlay.querySelectorAll("[data-kind]")) button.setAttribute("aria-pressed", String(button.dataset.kind === model.kind));
      at(".quick-ticket-files").hidden = !model.kind;
      form.innerHTML = model.kind ? QUICK_FIELDS.map(([key, label]) => `<div class="quick-ticket-field" data-row="${key}">
        <label class="field-label" for="quick-ticket-${key}">${label}${model.isOptional(key) ? "" : " *"} <span class="auto-tag">Auto</span></label>${control(key, label)}<div class="quick-ticket-problem"></div></div>`).join("") : '<p class="quick-ticket-start">Choose one of the three to start.</p>';
      sync();
    }
    // Labels, red marks and the buttons follow the values; the boxes themselves are never redrawn while being typed in.
    function sync() {
      const missing = model.missing();
      for (const row of form.querySelectorAll("[data-row]")) {
        const key = row.dataset.row;
        const problem = model.problem(key);
        row.querySelector(".auto-tag").hidden = !model.isAuto(key);
        row.querySelector(".quick-ticket-problem").textContent = problem;
        row.classList.toggle("bad", !!problem);
        row.querySelector("[data-field]").setAttribute("aria-invalid", String(!!problem));
      }
      createButton.disabled = model.busy || preparing || missing.length > 0;
      cancelButton.disabled = model.busy;
      createButton.title = missing.length && model.kind ? `Still to fill in: ${QUICK_FIELDS.filter(([key]) => missing.includes(key)).map(([, label]) => label).join(", ")}` : "";
    }
    function drawFiles() {
      at(".ticket-attachment-list").innerHTML = files.map((file, index) => `<div class="ticket-attachment-item"><span title="${esc(file.name)}">${esc(file.name)}</span><small>${Math.max(1, Math.ceil(file.size / 1024))}KB</small><button type="button" data-remove="${index}" aria-label="Remove ${esc(file.name)}">×</button></div>`).join("");
    }
    async function addFiles(incoming) {
      const picked = Array.from(incoming || []).filter(Boolean);
      if (!picked.length || model.busy || preparing) return;
      preparing = true;
      sync();
      try {
        const prepared = await Promise.all(picked.map(shrink));
        const problem = fileProblem(files, prepared);
        say(problem);
        if (!problem) { files.push(...prepared); edited = true; }
      } finally { preparing = false; }
      drawFiles();
      sync();
    }

    const askAgain = () => { createButton.textContent = "Create ticket"; };
    overlay.addEventListener("input", (event) => {
      const key = event.target.dataset?.field;
      if (!key) return;
      edited = true;
      model.set(key, event.target.value);
      if (key === "transactionId") { say(""); askAgain(); }
      sync();
    });
    overlay.addEventListener("change", (event) => {
      if (event.target.type !== "file") return;
      void addFiles(event.target.files);
      event.target.value = "";
    });
    const onPaste = (event) => {
      const pasted = Array.from(event.clipboardData?.items || []).filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
      if (!pasted.length || !model.kind || model.done) return;
      event.preventDefault();
      void addFiles(pasted);
    };
    const onKey = (event) => { if (event.key === "Escape" && !model.busy && (!edited || model.done)) close(); };
    function close() {
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      onClose();
    }
    document.addEventListener("paste", onPaste);
    document.addEventListener("keydown", onKey);

    function showCreated(result) {
      at(".quick-ticket-body").innerHTML = `<div class="quick-ticket-done"><p>Ticket created</p><strong class="mono">${esc(result.ref)}</strong><button type="button" class="secondary-btn" data-quick="copy">Copy ticket number</button>${result.warning ? `<div class="claim-ticket-status">${esc(result.warning)}</div>` : ""}</div>`;
      createButton.remove();
      cancelButton.disabled = false;
      cancelButton.textContent = "Close";
      onCreated(result, at(".quick-ticket-body"));
    }
    async function submit() {
      if (model.busy || createButton.disabled) return;
      if (!emailRow.hidden && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailInput.value.trim())) { say("Enter your ticket account email, like name@company.com."); return; }
      const running = model.submit({ files: [...files], ticketEmail: emailRow.hidden ? "" : emailInput.value.trim() });
      createButton.textContent = "Creating…";
      say("");
      sync();
      const result = await running;
      askAgain();
      if (result.ok) { showCreated(result); return; }
      if (result.ask) {
        say(result.unchecked ? "Could not check if a ticket with this Transaction ID already exists. Check the Tickets tab, or press again to create it anyway."
          : `Ticket ${result.refs.join(", ")} already has this Transaction ID. Press again only if you really need another one.`);
        createButton.textContent = "Create anyway";
      } else if (!result.ignored) {
        say(`${result.error || "The ticket could not be created."}${result.duplicateOf ? ` Existing ticket: ${result.duplicateOf}.` : ""}`);
        if (result.needTicketEmail) { emailRow.hidden = false; emailInput.focus(); }
      }
      sync();
    }
    overlay.addEventListener("click", async (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.kind && !model.busy) { model.choose(button.dataset.kind); askAgain(); say(""); drawForm(); return; }
      if (button.dataset.remove !== undefined && !model.busy) { files.splice(Number(button.dataset.remove), 1); drawFiles(); return; }
      if (button.dataset.quick === "cancel") close();
      if (button.dataset.quick === "create") await submit();
      if (button.dataset.quick === "copy") button.textContent = (await copyText(at(".quick-ticket-done strong").textContent)) ? "Copied" : "Could not copy";
    });
    drawForm();
    at("[data-kind]").focus();
    return { close, chatChanged: (openChatId) => { at(".quick-ticket-other").hidden = openChatId === chatId; } };
  }

  // Shown when the inquiry is PG Maintenance, or a banner is ON for the chat's brand.
  const wantsQuickTicket = ({ on, inquiries = [], maintenance = false }) => !!on && (maintenance || inquiries.some((item) => slug(item) === slug(LOG_AS)));
  // A WD Delay or Cancel Withdrawal ticket makes its case PG Maintenance, Unsolved (owner decision, 28 December 2026).
  // Only what is still empty is filled in: an inquiry or status the agent or a bonus claim has set stays.
  function caseAfterTicket({ kind, inquiry = [], status = "" }) {
    const topics = inquiry.filter((item) => slug(item) !== "feedback");
    const fits = KINDS.some((item) => item.key === kind && item.maintenance) && topics.every((item) => slug(item) === slug(LOG_AS));
    if (!fits || (topics.length && status)) return { inquiry, status, changed: false };
    return { inquiry: topics.length ? inquiry : [...inquiry, LOG_AS], status: status || "Unsolved", changed: true };
  }
  const quickTicketButton = (chatId) => `<button type="button" class="quick-ticket-open" data-action="openQuickTicket" data-chat="${esc(chatId)}">Open PG ticket</button>`;

  root.PgFeatures = { esc, slug, dateTime, clock, duration, bannerHtml, createBanner, watchTyping, keepFieldInPlace, isTierV, createGlow, buildTicketFields, fieldDefault, quickTicketModel, fileProblem, openQuickTicket, wantsQuickTicket, caseAfterTicket, quickTicketButton, TIER_V_REMARK, CANCEL_REMARK, CANCEL_REMARK_TIER_V, GREEN_MS };
})(globalThis);
