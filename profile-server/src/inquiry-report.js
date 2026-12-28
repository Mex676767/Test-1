// The numbers behind the admin page's "Inquiry report". Only reads this server's database; Lark is not asked.
import { INQUIRY_COLUMNS, INTERNAL } from "../../functions/_lib/inquiry-groups.js";

const PAGE_ROWS = 50, GROUPS_SHOWN = 500, BARS = 20;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = ["day", "week"];
// "name" is the inquiry as it is shown: for an internal bonus the name of the bonus.
const KEYS = { day: "i.day", week: "i.week", month: "SUBSTR(i.day, 1, 7)", brand: "i.brand", inquiry: "i.col", name: "i.inquiry", player: "i.brand || ' ' || i.username" };
const GROUPED = { ...KEYS, player: "i.player" };
const text = (value, length = 100) => String(value ?? "").trim().slice(0, length);
const firstOfMonth = "DATE(i.day, 'start of month')", lastOfMonth = "DATE(i.day, 'start of month', '+1 month', '-1 day')";

function filters(query) {
  const where = ["i.count > 0"], values = [], add = (sql, ...more) => { where.push(sql); values.push(...more); };
  const from = DAY.test(query.from || "") ? query.from : "", to = DAY.test(query.to || "") ? query.to : "";
  // A "month only" row belongs to the range when the whole month does.
  if (from) add(`i.day >= ? AND (i.month_only = 0 OR ${firstOfMonth} >= ?)`, from, from);
  if (to) add(`CASE WHEN i.month_only = 1 THEN ${lastOfMonth} ELSE i.day END <= ?`, to);
  if (["TC", "ZYRA"].includes(query.group)) add("i.grp = ?", query.group);
  if (text(query.brand)) add("i.brand = ?", text(query.brand));
  if (text(query.tier)) add("i.player IN (SELECT player FROM rows WHERE gone_at = 0 AND tier = ?)", query.tier === "(empty)" ? "" : text(query.tier)); // the tier of today
  if (text(query.inquiry)) add("(i.col = ? OR i.inquiry = ?)", text(query.inquiry), text(query.inquiry));
  if (text(query.username)) add("INSTR(LOWER(i.username), ?) > 0", text(query.username).toLowerCase());
  return { where, values, from, to };
}
const levels = (by) => [...new Set([].concat(by || []).filter((key) => Object.hasOwn(KEYS, key)))].slice(0, 2);

export function inquiryReport(all, query = {}) {
  const by = levels(query.by).length ? levels(query.by) : ["month"];
  const { where, values, from, to } = filters(query);
  const sql = where.join(" AND "), byTime = by.some((key) => TIME.includes(key));
  // Rows that only know their month cannot be put on a day or in a week.
  const used = byTime ? `${sql} AND i.month_only = 0` : sql;
  const names = by.map((key, i) => `MIN(${KEYS[key]}) AS k${i + 1}, ${GROUPED[key]} AS g${i + 1}`).join(", "), groupBy = by.map((_, i) => `g${i + 1}`).join(", ");
  const timed = ["day", "week", "month"].includes(by[0]);
  const count = "SUM(i.count) AS n, COUNT(DISTINCT i.player) AS players";
  const [{ n: total, players }] = all(`SELECT ${count} FROM inquiries i WHERE ${used}`, ...values);
  const [{ n: groups }] = all(`SELECT COUNT(*) AS n FROM (SELECT ${by.map((key, i) => `${GROUPED[key]} AS g${i + 1}`).join(", ")} FROM inquiries i WHERE ${used} GROUP BY ${groupBy})`, ...values);
  const rows = all(`SELECT ${names}, ${count} FROM inquiries i WHERE ${used} GROUP BY ${groupBy} ORDER BY ${timed ? "g1, n DESC" : by.length > 1 ? `SUM(SUM(i.count)) OVER (PARTITION BY ${GROUPED[by[0]]}) DESC, g1, n DESC` : "n DESC, g1"} LIMIT ${GROUPS_SHOWN}`, ...values);
  // The chart shows the first level: every day, week or month, or the 20 largest groups.
  const chart = all(`SELECT MIN(${KEYS[by[0]]}) AS k, ${GROUPED[by[0]]} AS g, ${count} FROM inquiries i WHERE ${used} GROUP BY g ORDER BY ${timed ? "g DESC" : "n DESC, g"} LIMIT ${timed ? 800 : BARS}`, ...values).map(({ k, n, players: people }) => ({ k, n, players: people }));
  if (timed) chart.reverse();
  // Left out: month-only rows of a day or week report, and those of a month the range only partly has.
  const { where: wide, values: wideValues } = filters({ ...query, from: "", to: "" });
  const inRange = [...(from ? [`${lastOfMonth} >= ?`] : []), ...(to ? [`${firstOfMonth} <= ?`] : [])];
  const [{ n: near }] = all(`SELECT COALESCE(SUM(i.count), 0) AS n FROM inquiries i WHERE ${[...wide, "i.month_only = 1", ...inRange].join(" AND ")}`, ...wideValues, ...[from, to].filter(Boolean));
  const [{ n: monthOnly }] = byTime ? [{ n: 0 }] : all(`SELECT COALESCE(SUM(i.count), 0) AS n FROM inquiries i WHERE ${sql} AND i.month_only = 1`, ...values);
  return { by, chart, total: total || 0, players, groups, leftOut: near - monthOnly, monthOnly, rows: rows.map(({ k1, k2, g1, g2, n, players: people }) => ({ k1, ...(by[1] ? { k2 } : {}), g1, ...(by[1] ? { g2 } : {}), n, players: people })) };
}

// The single inquiries behind one group.
export function inquiryDetail(all, query = {}, { group = [], page = 1 } = {}) {
  const by = levels(query.by), { where, values } = filters(query);
  if (by.some((key) => TIME.includes(key))) where.push("i.month_only = 0");
  by.forEach((key, i) => { if (group[i] !== undefined) { where.push(`${GROUPED[key]} = ?`); values.push(String(group[i])); } });
  const sql = where.join(" AND "), [{ n, total }] = all(`SELECT COUNT(*) AS n, COALESCE(SUM(i.count), 0) AS total FROM inquiries i WHERE ${sql}`, ...values);
  const pages = Math.max(1, Math.ceil(n / PAGE_ROWS)), at = Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages);
  const rows = all(`SELECT i.at, i.day, i.month_only, i.brand, i.username, i.inquiry, i.col, i.count, i.case_id FROM inquiries i WHERE ${sql} ORDER BY i.at DESC, i.id DESC LIMIT ${PAGE_ROWS} OFFSET ${(at - 1) * PAGE_ROWS}`, ...values);
  return { rows, count: n, total, page: at, pages };
}

export function inquiryOptions(all) {
  const kinds = all("SELECT grp, brand FROM inquiries GROUP BY grp, brand ORDER BY brand");
  const bonuses = all("SELECT inquiry FROM inquiries WHERE col = ? GROUP BY inquiry ORDER BY inquiry", INTERNAL).map((row) => row.inquiry).filter((name) => name !== INTERNAL);
  const tiers = all("SELECT tier FROM rows WHERE gone_at = 0 GROUP BY tier ORDER BY tier").map((row) => row.tier || "(empty)");
  const [{ first, last }] = all("SELECT MIN(day) AS first, MAX(day) AS last FROM inquiries");
  return { brand: kinds.filter((kind) => kind.brand).map((kind) => ({ group: kind.grp, code: kind.brand })), inquiry: INQUIRY_COLUMNS, bonus: bonuses, tier: tiers, first: first || "", last: last || "" };
}

