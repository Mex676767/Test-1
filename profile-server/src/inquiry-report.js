// The numbers behind the admin page's "Inquiry report". Only reads this server's database; Lark is not asked.
import { INQUIRY_COLUMNS, INTERNAL } from "../../functions/_lib/inquiry-groups.js";
import { FIRST_NEW } from "./inquiry-cells.js";

const PAGE_ROWS = 50, GROUPS_SHOWN = 500, BARS = 20;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = ["day", "week"];
// "name" is the inquiry as it is shown: for an internal bonus the name of the bonus.
const KEYS = { day: "i.day", week: "i.week", month: "SUBSTR(i.day, 1, 7)", brand: "i.brand", inquiry: "i.col", name: "i.inquiry", player: "i.brand || ' ' || i.username" };
const GROUPED = { ...KEYS, player: "i.player" };
const text = (value, length = 100) => String(value ?? "").trim().slice(0, length);
const firstOfMonth = "DATE(i.day, 'start of month')", lastOfMonth = "DATE(i.day, 'start of month', '+1 month', '-1 day')";

// The old rows (id below FIRST_NEW) all have a day before COUNTED_UNTIL, so a report of later days does not read them.
const NEW = `i.id >= ${FIRST_NEW}`, FIRST_NEW_DAY = "2026-12-29";
function filters(query) {
  const where = ["i.count > 0"], values = [], add = (sql, ...more) => { where.push(sql); values.push(...more); };
  const from = DAY.test(query.from || "") ? query.from : "", to = DAY.test(query.to || "") ? query.to : "";
  if (["TC", "ZYRA"].includes(query.group)) add("i.grp = ?", query.group);
  if (text(query.brand)) add("i.brand = ?", text(query.brand));
  if (text(query.tier)) add("i.player IN (SELECT player FROM rows WHERE gone_at = 0 AND tier = ?)", query.tier === "(empty)" ? "" : text(query.tier)); // the tier of today
  if (text(query.inquiry)) add("(i.col = ? OR i.inquiry = ?)", text(query.inquiry), text(query.inquiry));
  if (text(query.username)) add("INSTR(LOWER(i.username), ?) > 0", text(query.username).toLowerCase());
  const late = from >= FIRST_NEW_DAY;
  if (late) add(NEW);
  // A "month only" row belongs to the range when the whole month does. fits: 0 = its month is only partly in the range.
  if (from) add(late ? "i.day >= ?" : `(CASE WHEN i.month_only = 1 THEN ${lastOfMonth} ELSE i.day END) >= ?`, from);
  if (to) add(late ? "i.day <= ?" : `(CASE WHEN i.month_only = 1 THEN ${firstOfMonth} ELSE i.day END) <= ?`, to);
  const fits = `(i.month_only = 0 OR (${from ? `${firstOfMonth} >= '${from}'` : "1"} AND ${to ? `${lastOfMonth} <= '${to}'` : "1"}))`;
  return { where, values, fits };
}
const levels = (by) => [...new Set([].concat(by || []).filter((key) => Object.hasOwn(KEYS, key)))].slice(0, 2);

export function inquiryReport(all, query = {}) {
  const by = levels(query.by).length ? levels(query.by) : ["month"];
  const { where, values, fits } = filters(query), byTime = by.some((key) => TIME.includes(key)), timed = ["day", "week", "month"].includes(by[0]);
  // Everything comes from one reading of the rows (the free plan counts every row that is read), one line per group and player.
  const lines = all(`SELECT ${by.map((key, i) => `MIN(${KEYS[key]}) AS k${i + 1}, ${GROUPED[key]} AS g${i + 1}`).join(", ")}, i.player AS player, i.month_only AS month, ${fits} AS fits, SUM(i.count) AS n
    FROM inquiries i WHERE ${where.join(" AND ")} GROUP BY ${by.map((_, i) => `g${i + 1}`).join(", ")}, i.player, i.month_only, fits`, ...values);
  const players = new Set(), groups = new Map(), bars = new Map();
  let total = 0, leftOut = 0, monthOnly = 0;
  const into = (map, key, line) => {
    const one = map.get(key) || { ...line, n: 0, people: new Set() };
    for (const k of ["k1", "k2"]) if (line[k] < one[k]) one[k] = line[k];
    one.n += line.n; one.people.add(line.player); map.set(key, one);
  };
  for (const line of lines) {
    // Rows that only know their month cannot be put on a day or in a week, nor in a part of a month.
    if (!line.fits || (line.month && byTime)) { leftOut += line.n; continue; }
    if (line.month) monthOnly += line.n;
    total += line.n; players.add(line.player);
    into(groups, JSON.stringify([line.g1, line.g2]), line); into(bars, line.g1, line);
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0), whole = (one) => bars.get(one.g1).n;
  const rows = [...groups.values()].sort(timed ? (a, b) => order(a.g1, b.g1) || b.n - a.n || order(a.g2, b.g2) : (a, b) => whole(b) - whole(a) || order(a.g1, b.g1) || b.n - a.n || order(a.g2, b.g2)).slice(0, GROUPS_SHOWN);
  // The chart shows the first level: every day, week or month, or the 20 largest groups.
  const chart = [...bars.values()].sort(timed ? (a, b) => order(a.g1, b.g1) : (a, b) => b.n - a.n || order(a.g1, b.g1)).slice(timed ? -800 : 0, timed ? undefined : BARS).map(({ k1, n, people }) => ({ k: k1, n, players: people.size }));
  return { by, chart, total, players: players.size, groups: groups.size, leftOut, monthOnly, rows: rows.map(({ k1, k2, g1, g2, n, people }) => ({ k1, ...(by[1] ? { k2 } : {}), g1, ...(by[1] ? { g2 } : {}), n, players: people.size })) };
}

// The single inquiries behind one group.
export function inquiryDetail(all, query = {}, { group = [], page = 1 } = {}) {
  const by = levels(query.by), { where, values, fits } = filters(query);
  where.push(fits);
  if (by.some((key) => TIME.includes(key))) where.push("i.month_only = 0");
  by.forEach((key, i) => { if (group[i] !== undefined) { where.push(`${GROUPED[key]} = ?`); values.push(String(group[i])); } });
  const sql = where.join(" AND "), [{ n, total }] = all(`SELECT COUNT(*) AS n, COALESCE(SUM(i.count), 0) AS total FROM inquiries i WHERE ${sql}`, ...values);
  const pages = Math.max(1, Math.ceil(n / PAGE_ROWS)), at = Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages);
  const rows = all(`SELECT i.at, i.day, i.month_only, i.brand, i.username, i.inquiry, i.col, i.count, i.case_id FROM inquiries i WHERE ${sql} ORDER BY i.at DESC, i.id DESC LIMIT ${PAGE_ROWS} OFFSET ${(at - 1) * PAGE_ROWS}`, ...values);
  return { rows, count: n, total, page: at, pages };
}

// kinds: the groups of the copy of the profile tables. The brands and inquiries are kept in their own small table.
export function inquiryOptions(all, kinds) {
  const names = all("SELECT kind, a, b FROM names WHERE kind IN ('brand', 'inquiry') ORDER BY a, b"), order = (a, b) => (a < b ? -1 : 1);
  const tiers = [...new Set(kinds.map((kind) => kind.tier))].sort(order).map((tier) => tier || "(empty)");
  return { brand: names.filter((name) => name.kind === "brand").map((name) => ({ group: name.a, code: name.b })).sort((x, y) => order(x.code, y.code)), inquiry: INQUIRY_COLUMNS, bonus: names.filter((name) => name.kind === "inquiry" && name.a === INTERNAL && name.b !== INTERNAL).map((name) => name.b).sort(order), tier: tiers };
}

