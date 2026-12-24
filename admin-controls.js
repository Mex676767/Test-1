// Admin page: draws every <select> and date box in the page's own style instead of the browser's. The real field stays
// in the page, hidden, and keeps the value: code that reads or sets field.value, or listens for "change", is unaffected.
// Must be loaded before the scripts that fill the fields in.
globalThis.AdminControls = (() => {
  const DAY_MS = 86_400_000;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || "");
  const toMs = (day) => Date.parse(`${day}T00:00:00Z`);
  const toDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const klToday = (now = Date.now()) => toDay(now + 8 * 3_600_000);

  const displayDate = (value) => (isDay(value) ? value.split("-").reverse().join("/") : "");
  // The six weeks shown for a month ("2026-12"), starting on Sunday.
  function monthDays(month) {
    const first = toMs(`${month}-01`);
    const start = first - new Date(first).getUTCDay() * DAY_MS;
    return Array.from({ length: 42 }, (_, index) => toDay(start + index * DAY_MS));
  }
  function shiftMonth(month, by) {
    const [year, number] = month.split("-").map(Number);
    return toDay(Date.UTC(year, number - 1 + by, 1)).slice(0, 7);
  }
  // The same day in another month, or that month's last day (31 January + 1 = 28 February).
  function shiftDayByMonth(day, by) {
    const month = shiftMonth(day.slice(0, 7), by);
    const last = toDay(toMs(`${shiftMonth(month, 1)}-01`) - DAY_MS);
    const same = `${month}${day.slice(7)}`;
    return same > last ? last : same;
  }

  let close = () => {}; // closes the one open menu

  function enhance(field) {
    const isDate = field.type === "date";
    const label = field.closest("label");
    const name = field.getAttribute("aria-label") || (label ? [...label.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join(" ").trim() : "") || "Choose";
    const wrap = document.createElement("span");
    wrap.className = "ac";
    const button = document.createElement("button");
    button.type = "button";
    button.id = `${field.id}_button`;
    button.className = "input ac-button";
    button.setAttribute("aria-haspopup", isDate ? "dialog" : "listbox");
    button.setAttribute("aria-expanded", "false");
    const text = document.createElement("span");
    text.className = "ac-text";
    const mark = document.createElement("span");
    mark.className = "ac-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = "▾";
    button.append(text, mark);
    const menu = document.createElement("div");
    menu.className = `ac-menu ${isDate ? "ac-calendar" : "ac-list"} hidden`;
    menu.setAttribute("role", isDate ? "dialog" : "listbox");
    menu.setAttribute("aria-label", name);
    field.before(wrap);
    wrap.append(field, button, menu);
    field.classList.add("ac-native");
    field.tabIndex = -1;
    field.setAttribute("aria-hidden", "true");
    if (label) label.htmlFor = button.id;

    function refresh() {
      const shown = isDate ? displayDate(field.value) : field.selectedOptions[0]?.textContent.trim() || "";
      text.textContent = shown || field.dataset.empty || (isDate ? "Choose a day" : "Choose");
      text.classList.toggle("ac-empty", !shown);
      button.setAttribute("aria-label", `${name}: ${text.textContent}`);
    }
    // field.value = "…" from other code gives no event, so the shown text follows the value itself.
    const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value");
    Object.defineProperty(field, "value", { configurable: true, get() { return native.get.call(field); }, set(value) { native.set.call(field, value); refresh(); } });
    field.form?.addEventListener("reset", () => setTimeout(refresh));

    function shut(focus) {
      menu.classList.add("hidden");
      button.setAttribute("aria-expanded", "false");
      close = () => {};
      if (focus) button.focus();
    }
    function choose(value) {
      const changed = field.value !== value;
      field.value = value;
      shut(true);
      if (changed) { field.dispatchEvent(new Event("input", { bubbles: true })); field.dispatchEvent(new Event("change", { bubbles: true })); }
    }
    // Below and to the right, unless that leaves the window.
    function place() {
      menu.classList.remove("ac-up", "ac-right");
      const box = menu.getBoundingClientRect();
      const at = button.getBoundingClientRect();
      if (box.right > document.documentElement.clientWidth - 4 && at.right - box.width >= 0) menu.classList.add("ac-right");
      if (box.bottom > window.innerHeight - 4 && at.top - box.height >= 0) menu.classList.add("ac-up");
    }
    const make = (className, content, action, extra = {}) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = className;
      item.textContent = content;
      for (const [key, value] of Object.entries(extra)) item.setAttribute(key, value);
      item.addEventListener("click", action);
      return item;
    };

    function drawList() {
      menu.replaceChildren(...[...field.options].map((option) => {
        const selected = option.value === field.value;
        return make(`ac-option${selected ? " selected" : ""}`, option.textContent.trim(), () => choose(option.value), { role: "option", "aria-selected": String(selected), tabindex: "-1" });
      }));
      (menu.querySelector(".selected") || menu.firstElementChild)?.focus();
    }

    function drawCalendar(month, focusDay) {
      const today = klToday();
      const head = document.createElement("div");
      head.className = "ac-cal-head";
      const title = document.createElement("strong");
      title.textContent = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
      title.setAttribute("aria-live", "polite");
      const nav = (sign, by, what) => make("dob-cal-nav", sign, () => { drawCalendar(shiftMonth(month, by)); menu.querySelector(`[data-by="${by}"]`).focus(); }, { "aria-label": what, "data-by": by });
      head.append(nav("«", -12, "Previous year"), nav("‹", -1, "Previous month"), title, nav("›", 1, "Next month"), nav("»", 12, "Next year"));
      const week = document.createElement("div");
      week.className = "dob-cal-weekdays";
      week.append(...WEEKDAYS.map((day) => Object.assign(document.createElement("span"), { textContent: day })));
      const grid = document.createElement("div");
      grid.className = "dob-cal-grid";
      const days = monthDays(month);
      const stop = focusDay || (days.includes(field.value) ? field.value : `${month}-01`);
      grid.append(...days.map((day) => {
        const marks = [day.slice(0, 7) !== month && "other-month", day === today && "today", day === field.value && "selected"].filter(Boolean).join(" ");
        return make(`dob-cal-day ${marks}`, String(Number(day.slice(8))), () => choose(day), { "data-day": day, "aria-label": displayDate(day), "aria-pressed": String(day === field.value), tabindex: day === stop ? "0" : "-1" });
      }));
      const foot = document.createElement("div");
      foot.className = "dob-cal-footer";
      if (field.dataset.empty) foot.append(make("dob-cal-link", "Clear", () => choose("")));
      foot.append(make("dob-cal-link ac-today", "Today", () => choose(today)));
      menu.replaceChildren(head, week, grid, foot);
      if (focusDay) grid.querySelector(`[data-day="${focusDay}"]`).focus();
    }

    function open() {
      if (field.disabled) return;
      close();
      menu.classList.remove("hidden");
      button.setAttribute("aria-expanded", "true");
      close = shut;
      if (isDate) { const day = isDay(field.value) ? field.value : klToday(); drawCalendar(day.slice(0, 7), day); } else drawList();
      place();
    }

    button.addEventListener("click", () => (menu.classList.contains("hidden") ? open() : shut(true)));
    button.addEventListener("keydown", (event) => { if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); open(); } });
    // The menu sits inside the field's <label>: a click between its buttons must not press the field's own button.
    menu.addEventListener("click", (event) => event.preventDefault());
    menu.addEventListener("keydown", (event) => {
      const on = document.activeElement;
      if (isDate) {
        const day = on?.dataset?.day;
        const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
        const next = day && (by ? toDay(toMs(day) + by * DAY_MS) : event.key === "PageUp" ? shiftDayByMonth(day, -1) : event.key === "PageDown" ? shiftDayByMonth(day, 1) : "");
        if (!next) return;
        event.preventDefault();
        drawCalendar(next.slice(0, 7), next);
        return;
      }
      const items = [...menu.children];
      const index = { ArrowDown: Math.min(items.indexOf(on) + 1, items.length - 1), ArrowUp: Math.max(items.indexOf(on) - 1, 0), Home: 0, End: items.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      items[index].focus();
    });
    wrap.addEventListener("keydown", (event) => { if (event.key === "Escape" && !menu.classList.contains("hidden")) { event.preventDefault(); event.stopPropagation(); shut(true); } });
    wrap.addEventListener("focusout", (event) => { if (event.relatedTarget && !wrap.contains(event.relatedTarget)) shut(false); });
    refresh();
  }

  if (typeof document !== "undefined") {
    document.querySelectorAll('select, input[type="date"]').forEach(enhance);
    document.addEventListener("pointerdown", (event) => { if (!event.target.closest?.(".ac")) close(false); });
  }
  return { displayDate, monthDays, shiftMonth, shiftDayByMonth, klToday };
})();
