// Small things that the counting (inquiries.js) and the old rows (old-inquiries.js) both need: dates, cells and lists.
import { INQUIRY_COLUMNS } from "../../functions/_lib/inquiry-groups.js";
import { toDisplay } from "../../functions/_lib/lark.js";
import { IF } from "./lark-inquiry.js";

const DAY_MS = 86_400_000, GMT8 = 8 * 3_600_000;
export const MONTH_ONLY = "month only";
export const FIRST_NEW = 1_000_000; // the ids of the app's own rows begin here; an old row's id is its line in the sheet
export const refused = (message) => Object.assign(new Error(message), { status: 400 });
const two = (n) => String(n).padStart(2, "0");
export const dayOf = (ms) => new Date(ms + GMT8).toISOString().slice(0, 10);
export const clockOf = (ms) => new Date(ms + GMT8).toISOString().slice(11, 16);
export const weekOf = (day) => { const at = Date.parse(`${day}T00:00:00Z`); return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10); };
export const minuteOf = (ms) => Math.floor(ms / 60_000);
export const serialOf = (day) => Date.parse(`${day}T00:00:00Z`) / DAY_MS + 25_569; // a sheet counts days from 30/12/1899
export const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const cell = (value) => (Array.isArray(value) ? value.map(cell).join("") : value && typeof value === "object" ? String(value.text ?? "") : String(value ?? "")).trim();
export const marks = (list) => list.map(() => "?").join(", ");
export const parts = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// A sheet's date cell: a day number, or a text such as 2026/09/01.
export function dayIn(value) {
  if (typeof value === "number" && value > 40_000 && value < 80_000) return new Date((Math.floor(value) - 25_569) * DAY_MS).toISOString().slice(0, 10);
  const found = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(cell(value));
  return found ? `${found[1]}-${two(found[2])}-${two(found[3])}` : "";
}
export function clockIn(value) {
  if (typeof value === "number" && value >= 0 && value < 1) { const minutes = Math.round(value * 1440); return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`; }
  const found = /^(\d{1,2}):(\d{2})(:\d{2})?$/.exec(cell(value));
  return found && Number(found[1]) < 24 && Number(found[2]) < 60 ? `${two(found[1])}:${found[2]}` : "";
}
export const isEmpty = (row) => row.every((value) => cell(value) === "");
export const caseText = JSON.stringify;
export const sumOf = (counts) => Object.values(counts || {}).reduce((sum, n) => sum + n, 0);
// What a row of the Lark table says: { c: { column: count }, last, lastAt }.
export function valuesOf(fields) {
  const number = (value) => Number(cell(toDisplay(value)) || 0) || 0;
  return { c: Object.fromEntries(INQUIRY_COLUMNS.map((column) => [column, number(fields[column])]).filter(([, n]) => n)), last: cell(toDisplay(fields[IF.last])), lastAt: number(fields[IF.lastAt]) };
}
