// Admin page: the "Inquiry report" section. Uses the page's LiveChat sign-in; the server checks every request, the Excel
// download included, so hiding things here is only for show.
(() => {
  const el = (id) => document.getElementById(id);
  const { esc } = PgFeatures;
  const LEVELS = { day: "Day", week: "Week", month: "Month", brand: "Brand", inquiry: "Inquiry", name: "Inquiry (each bonus by name)", player: "Player" };
  const TIME = ["day", "week", "month"];
  const FILTERS = [["irFrom", "from"], ["irTo", "to"], ["irGroup", "group"], ["irBrand", "brand"], ["irTier", "tier"], ["irInquiry", "inquiry"], ["irUsername", "username"]];
  const number = (value) => Number(value).toLocaleString("en-US");
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const query = { from: `${today.slice(0, 8)}01`, to: today, group: "", brand: "", tier: "", inquiry: "", username: "", by: ["day"] };
  let report = null, open = null, asked = 0, typing = 0, lastLogin = "";

  const say = (text, kind = "") => { el("irStatus").textContent = text; el("irStatus").className = `bonus-admin-status ${kind}`; };
  const signedIn = () => Object.keys(GROUP_LICENSES).map((accountKey) => ({ accountKey, agentToken: savedLiveChatToken(accountKey) })).filter((login) => login.agentToken).sort((a, b) => (b.accountKey === lastLogin) - (a.accountKey === lastLogin));
  async function send(action, extra = {}) {
    const logins = signedIn();
    if (!logins.length) throw new Error("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
    let answer;
    for (const login of logins) {
      const response = await fetch("/inquiry-report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...login, action, query, ...extra }), signal: AbortSignal.timeout(45_000) })
        .catch(() => { throw new Error("The server did not answer. Press Refresh."); });
      answer = await response.json();
      if (!answer.notAdmin && !answer.loginRequired) { lastLogin = login.accountKey; break; }
    }
    if (!answer.ok) throw new Error(answer.error || "The request failed.");
    return answer;
  }
  async function load() {
    const turn = ++asked;
    open = null; say("Loading…");
    try {
      const answer = await send("report");
      if (turn !== asked) return;
      report = answer.report; fillLists(answer.options); say("");
    } catch (error) { if (turn !== asked) return; report = null; say(error.message, "error"); }
    draw();
  }
  function fillLists({ brand, inquiry, bonus, tier }) {
    const fill = (id, name, values) => { el(id).innerHTML = `<option value="">All</option>${[...new Set([...values, ...(query[name] ? [query[name]] : [])])].map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join("")}`; el(id).value = query[name]; };
    fill("irBrand", "brand", brand.filter((item) => !query.group || item.group === query.group).map((item) => item.code));
    fill("irTier", "tier", tier); fill("irInquiry", "inquiry", [...inquiry, ...bonus]);
  }

  const DAY_MS = 86_400_000, NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const short = (key) => (key.length === 7 ? `${NAMES[key.slice(5) - 1]} ${key.slice(0, 4)}` : `${Number(key.slice(8))} ${NAMES[key.slice(5, 7) - 1]}`);
  const label = (level, key) => (level === "week" ? `${key} to ${new Date(Date.parse(key) + 6 * DAY_MS).toISOString().slice(0, 10)}` : level === "month" ? short(key) : key || "(empty)");
  // A day without inquiries is a 0 in the line, not a gap.
  function filled(points, level) {
    if (points.length < 2) return points;
    const known = new Map(points.map((point) => [point.k, point])), all = [], end = points.at(-1).k;
    for (let key = points[0].k; key <= end && all.length < 1_500;) {
      all.push(known.get(key) || { k: key, n: 0, players: 0 });
      key = level === "month" ? new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5)), 1)).toISOString().slice(0, 7) : new Date(Date.parse(key) + (level === "week" ? 7 : 1) * DAY_MS).toISOString().slice(0, 10);
    }
    return all;
  }
  const round = (max) => { const size = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(max, 1))) - 1); return [1, 2, 2.5, 5, 10, 20, 25, 50].map((n) => n * size).find((n) => n * 5 >= max && Number.isInteger(n)); };
  const tick = (value, max) => (max < 10_000 || value === 0 ? number(value) : `${value / 1_000}K`);
  let points = [], place = null;
  function drawChart() {
    const box = el("irChart"), level = report.by[0];
    place = null;
    if (!report.chart.length) { box.innerHTML = ""; return; }
    const title = `<p class="ir-title">Number of inquiries by ${LEVELS[level].toLowerCase()}${!TIME.includes(level) && report.chart.length === 20 ? ", the 20 largest" : ""}</p>`;
    if (!TIME.includes(level)) {
      const most = Math.max(...report.chart.map((point) => point.n));
      box.innerHTML = `${title}<div class="ir-bars">${report.chart.map((point) => `<div class="ir-bar" tabindex="0" title="${esc(label(level, point.k))}: ${number(point.n)} inquiries, ${number(point.players)} players"><span class="ir-name">${esc(label(level, point.k))}</span><span class="ir-track"><i style="width:${Math.max(0.4, point.n / most * 100)}%"></i><b>${number(point.n)}</b></span></div>`).join("")}</div>`;
      return;
    }
    points = filled(report.chart, level);
    const width = Math.max(320, box.clientWidth || 800), height = 230, left = 46, right = 22, top = 16, bottom = 28;
    const step = round(Math.max(...points.map((point) => point.n))), rows = Math.max(1, Math.ceil(Math.max(...points.map((point) => point.n)) / step)), most = step * rows;
    const x = (i) => (points.length === 1 ? (left + width - right) / 2 : left + i * (width - left - right) / (points.length - 1)), y = (n) => height - bottom - n / most * (height - top - bottom);
    const every = Math.max(1, Math.ceil(points.length / Math.floor((width - left) / 76)));
    const grid = Array.from({ length: rows + 1 }, (_, i) => `<line x1="${left}" x2="${width - right}" y1="${y(i * step)}" y2="${y(i * step)}"/><text x="${left - 8}" y="${y(i * step) + 4}" text-anchor="end">${tick(i * step, most)}</text>`).join("");
    const days = points.map((point, i) => (i % every === 0 ? `<text x="${x(i)}" y="${height - 8}" text-anchor="${i === 0 && points.length > 1 ? "start" : "middle"}">${short(point.k)}</text>` : "")).join("");
    box.innerHTML = `${title}<div class="ir-plot"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" tabindex="0" aria-label="Line chart, the same numbers are in the table below"><g class="ir-grid">${grid}${days}</g>
      <polyline class="ir-line" points="${points.map((point, i) => `${x(i)},${y(point.n)}`).join(" ")}"/>${points.length <= 45 ? points.map((point, i) => `<circle class="ir-dot" cx="${x(i)}" cy="${y(point.n)}" r="4"/>`).join("") : ""}
      <g id="irMark" visibility="hidden"><line class="ir-cross" y1="${top}" y2="${height - bottom}"/><circle class="ir-dot" r="5"/></g></svg><div id="irTip" class="ir-tip" hidden></div></div>`;
    place = { x, y, left, right, width, level, at: points.length - 1 };
  }
  function mark(i) {
    if (!place) return;
    const at = Math.min(points.length - 1, Math.max(0, i)), point = points[at], [line, dot] = el("irMark").children, tip = el("irTip"), px = place.x(at);
    place.at = at;
    el("irMark").setAttribute("visibility", "visible"); line.setAttribute("x1", px); line.setAttribute("x2", px); dot.setAttribute("cx", px); dot.setAttribute("cy", place.y(point.n));
    tip.innerHTML = `<strong>${number(point.n)}</strong> inquiries<br>${number(point.players)} players<br><span>${esc(label(place.level, point.k))}</span>`;
    tip.hidden = false; tip.style.left = `${Math.min(place.width - tip.offsetWidth - 4, px + 12 + tip.offsetWidth > place.width ? px - tip.offsetWidth - 12 : px + 12)}px`;
  }
  function unmark() { if (place) { el("irMark").setAttribute("visibility", "hidden"); el("irTip").hidden = true; } }
  el("irChart").addEventListener("pointermove", (event) => {
    const box = place && event.target.closest("svg")?.getBoundingClientRect();
    if (box) mark(Math.round((((event.clientX - box.left) / box.width) * place.width - place.left) / ((place.width - place.left - place.right) / Math.max(1, points.length - 1))));
  });
  el("irChart").addEventListener("pointerleave", unmark);
  el("irChart").addEventListener("focusout", unmark);
  el("irChart").addEventListener("keydown", (event) => { const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key]; if (move && place) { event.preventDefault(); mark(el("irTip").hidden ? place.at : place.at + move); } });

  function draw() {
    el("irBody").hidden = !report;
    if (!report) return;
    el("irTiles").innerHTML = [["Inquiries", report.total], ["Different players", report.players], ["Groups", report.groups]].map(([name, value]) => `<div><span>${name}</span><strong>${number(value)}</strong></div>`).join("");
    const notes = [];
    if (report.old) notes.push(`The old inquiries (before 29/12/2026) are still coming in: ${number(report.old.have)} of ${number(report.old.all)}. Until all are there, numbers of those months are too low. New inquiries are complete.`);
    if (report.leftOut) notes.push(`${number(report.leftOut)} old inquiries only have a month, no day. They are ${report.by.some((level) => ["day", "week"].includes(level)) ? "left out of day and week groups" : "left out because this period has only a part of their month"}.`);
    if (report.monthOnly) notes.push(`${number(report.monthOnly)} of these are old inquiries that only have a month, no day.`);
    el("irNote").hidden = !notes.length; el("irNote").textContent = notes.join(" ");
    drawChart(); drawRows();
  }
  function drawRows() {
    const { by, rows, groups } = report;
    el("irShown").textContent = rows.length ? `${groups > rows.length ? `The first ${number(rows.length)} of ${number(groups)} groups. Use the filters to see the others.` : `${number(groups)} groups.`} Click a group to see its inquiries.` : "";
    el("irDownload").disabled = !rows.length;
    el("irRows").innerHTML = rows.length ? `<table class="tc-table pp-table"><thead><tr>${by.map((level) => `<th>${LEVELS[level]}</th>`).join("")}<th class="num">Inquiries</th><th class="num">Players</th></tr></thead><tbody>${rows.map((row, i) => `<tr data-ir-open="${i}"${open?.index === i ? ' class="pp-opened"' : ""}>
      <td><button type="button" class="pp-link" aria-expanded="${open?.index === i}">${esc(label(by[0], row.k1))}</button></td>${by[1] ? `<td>${esc(label(by[1], row.k2))}</td>` : ""}<td class="num">${number(row.n)}</td><td class="num">${number(row.players)}</td></tr>${open?.index === i ? detail(by.length + 2) : ""}`).join("")}</tbody></table>` : '<p class="bonus-admin-help">No inquiries found for these filters.</p>';
  }
  const DETAIL = ["Date", "Time", "Brand", "Username", "Inquiry", "Group", "Count", "Case ID"];
  const detailCells = (row) => [row.day.replaceAll("-", "/"), row.month_only ? "month only" : new Date(row.at + 8 * 3_600_000).toISOString().slice(11, 16), row.brand, row.username, row.inquiry, row.col, row.count, row.case_id];
  function detail(columns) {
    const page = open.detail;
    return `<tr class="pp-detail"><td colspan="${columns}">${!page ? esc(open.error || "Loading…") : `<table class="tc-table"><thead><tr>${DETAIL.map((name) => `<th${name === "Count" ? ' class="num"' : ""}>${name}</th>`).join("")}</tr></thead><tbody>${page.rows.map((row) => `<tr>${detailCells(row).map((cell, i) => `<td${i === 6 ? ' class="num"' : i === 7 ? ' class="mono"' : ""}>${esc(String(cell || (i === 6 ? 0 : "—")))}</td>`).join("")}</tr>`).join("")}</tbody></table>
      <div class="pp-pages"><span>${number(page.count)} rows · page ${page.page} of ${page.pages}</span><button type="button" class="secondary-btn" data-ir-page="${page.page - 1}"${page.page <= 1 ? " disabled" : ""}>Previous</button><button type="button" class="secondary-btn" data-ir-page="${page.page + 1}"${page.page >= page.pages ? " disabled" : ""}>Next</button></div>`}</td></tr>`;
  }
  const groupOf = (row) => [row.g1, ...(report.by[1] ? [row.g2] : [])];
  async function openGroup(index, page = 1) {
    const mine = open?.index === index ? open : (open = { index, detail: null, error: "" });
    drawRows();
    try { mine.detail = (await send("detail", { group: groupOf(report.rows[index]), page })).detail; } catch (error) { mine.detail = null; mine.error = error.message; }
    if (open === mine) drawRows();
  }
  el("irRows").addEventListener("click", (event) => {
    const page = event.target.closest("[data-ir-page]")?.dataset.irPage;
    if (page) { void openGroup(open.index, Number(page)); return; }
    const row = event.target.closest("[data-ir-open]");
    if (!row) return;
    if (open?.index === Number(row.dataset.irOpen)) { open = null; drawRows(); } else void openGroup(Number(row.dataset.irOpen));
  });
  // The file has what is on the screen: the groups, and the open group's page. The server writes down who took it.
  el("irDownload").addEventListener("click", async () => {
    el("irDownload").disabled = true; say("Making the Excel file…");
    try {
      const { report: got, detail: page } = await send("download", open?.detail ? { group: groupOf(report.rows[open.index]), page: open.detail.page } : {});
      const words = FILTERS.filter(([, name]) => query[name]).map(([id, name]) => [el(id).closest("label").firstChild.textContent, query[name]]);
      const sheets = [
        { name: "Report", head: [...got.by.map((level) => LEVELS[level]), "Inquiries", "Players"], rows: got.rows.map((row) => [label(got.by[0], row.k1), ...(got.by[1] ? [label(got.by[1], row.k2)] : []), String(row.n), String(row.players)]) },
        ...(page ? [{ name: "Inquiries", head: DETAIL, rows: page.rows.map((row) => detailCells(row).map(String)) }] : []),
        { name: "Filters", head: ["Filter", "Value"], rows: [...words, ["Inquiries", String(got.total)], ["Different players", String(got.players)], ...(got.leftOut ? [["Left out (month only)", String(got.leftOut)]] : [])] },
      ];
      const url = URL.createObjectURL(await globalThis.TranscriptFiles.xlsx(sheets)), link = Object.assign(document.createElement("a"), { href: url, download: `inquiry-report-${query.from || "start"}-to-${query.to || today}.xlsx` });
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
      say("Downloaded.", "success");
    } catch (error) { say(error.message, "error"); }
    el("irDownload").disabled = false;
  });

  for (const [id, others] of [["irBy1", ""], ["irBy2", '<option value="">Nothing</option>']]) el(id).innerHTML = others + Object.entries(LEVELS).map(([level, name]) => `<option value="${level}">${name}</option>`).join("");
  el("irBy1").value = "day"; el("irBy2").value = "";
  for (const [id, name] of FILTERS) {
    el(id).value = query[name];
    el(id).addEventListener("change", () => { if (query[name] === el(id).value) return; query[name] = el(id).value; if (name === "group") query.brand = ""; void load(); });
  }
  el("irUsername").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => { if (query.username !== el("irUsername").value.trim()) { query.username = el("irUsername").value.trim(); void load(); } }, 400); });
  for (const id of ["irBy1", "irBy2"]) el(id).addEventListener("change", () => { query.by = [...new Set([el("irBy1").value, el("irBy2").value])].filter(Boolean); void load(); });
  el("irFilters").addEventListener("submit", (event) => event.preventDefault());
  el("irReload").addEventListener("click", () => void load());
  let resized = 0;
  addEventListener("resize", () => { clearTimeout(resized); resized = setTimeout(() => { if (report) drawChart(); }, 150); });
  if (signedIn().length) void load(); else say("Not signed in. Use the LiveChat sign-in at the top of this page, then press Refresh.");
})();
