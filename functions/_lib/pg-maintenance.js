// The PG maintenance notice, the three feature switches, and where they are kept (KV binding UNKNOWN_TICKS):
//   pgm:state                    -> JSON { rev, switches, active: record or null, ended: the last one, for the green message }, no expiry
//   pgm:ended:<13 digits>:<id>   -> one ended record for the history, kept 90 days (newest first when listed)
//   pgm:log:<13 digits>:<8>      -> one ON, OFF, edit or switch change for the toggle log, kept 90 days (newest first when listed)
// A maintenance is general: it is only turned ON when all payment gateways are down (owner decision, 27 December 2026),
// so there is at most one at a time and it names no payment gateway.
// One key holds everything the agents' widgets ask for, so a poll costs one KV read. No player data is stored here.
import { putRetained } from "./retained-kv.js";

export const STATE_KEY = "pgm:state";
export const ENDED_PREFIX = "pgm:ended:";
export const LOG_PREFIX = "pgm:log:";
export const GREEN_MS = 10 * 60_000;
export const NOTE_MAX = 120;
export const AFFECTS = ["Deposit", "Withdrawal", "Both"];
export const FEATURES = ["banner", "tierGlow", "quickTicket"];
const METADATA_MAX = 900; // KV allows 1024 bytes; putRetained adds its own time

export class MaintenanceInputError extends Error {
  constructor(message, extra = {}) { super(message); this.extra = extra; }
}

const clean = (value) => String(value ?? "").trim().replace(/\s+/g, " ");

function readSwitches(stored) {
  // Anything that is not exactly "on" is OFF.
  return Object.fromEntries(FEATURES.map((name) => {
    const entry = stored?.[name];
    return [name, { on: entry?.on === true, by: clean(entry?.by), at: Number(entry?.at) || 0 }];
  }));
}

// Throws when KV cannot be read: the caller must not mistake that for "nothing is under maintenance".
export async function readState(kv) {
  const text = await kv.get(STATE_KEY);
  const stored = text ? JSON.parse(text) : {};
  return {
    rev: Number(stored.rev) || 0,
    switches: readSwitches(stored.switches),
    active: stored.active || null,
    ended: stored.ended || null,
  };
}

export async function writeState(kv, state) {
  const next = { ...state, rev: state.rev + 1 };
  await kv.put(STATE_KEY, JSON.stringify(next));
  return next;
}

// KV can keep answering with the old value for about a minute after a save, so a second change right after the first would
// look like somebody else's. The admin page therefore gets the state it saw in signed form and sends it back; while it is
// newer than what KV answers, it is used. The signature means only a state this server wrote is believed.
const KNOWN_MS = 5 * 60_000;
async function signature(env, text) {
  const secret = env?.LARK_APP_SECRET || env?.LIVECHAT_PAT;
  if (!secret) return "";
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", bytes.encode(`pg-maintenance:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
export async function signState(env, state, now) {
  const text = JSON.stringify({ state, at: now });
  const sig = await signature(env, text);
  return sig ? { text, sig } : null;
}
// The newest of what KV answered and what the page last got: { state, known }.
export async function newestState(env, stored, known, now) {
  try {
    if (typeof known?.text === "string" && known.sig && known.sig === await signature(env, known.text)) {
      const { state, at } = JSON.parse(known.text);
      if (state.rev > stored.rev && now - at < KNOWN_MS) return { state, known };
    }
  } catch (_) { }
  return { state: stored, known: await signState(env, stored, now) };
}

// Where the maintenance comes from. The banner, the quick ticket and the admin page all go through here, so the VVIP
// Console's Escalation tab can be added later as another source. "console" is reserved: it falls back to manual.
let warned = false;
export function resetSourceWarning() { warned = false; }
export function maintenanceSource(env, log = console.warn) {
  const wanted = clean(env?.MAINTENANCE_SOURCE).toLowerCase() || "manual";
  if (wanted === "manual" || warned) return "manual";
  warned = true; // once per server instance: widgets ask every minute
  log(`MAINTENANCE_SOURCE "${wanted}" is not available yet; using manual.`);
  return "manual";
}
export function getActiveMaintenance(env, state, log) {
  maintenanceSource(env, log);
  return state.active;
}

function time(value, what) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) throw new MaintenanceInputError(`${what} is not a valid time.`);
  return Math.floor(ms);
}

// The fields an admin may set, checked. Everything else in a record is set by the server.
export function checkInput(input, now) {
  const affects = AFFECTS.find((item) => item === clean(input?.affects));
  if (!affects) throw new MaintenanceInputError("Choose what is affected: Deposit, Withdrawal or Both.");
  const brands = [...new Set((Array.isArray(input?.brands) ? input.brands : []).map(clean).filter(Boolean))];
  if (brands.length > 100 || brands.some((brand) => brand.length > 40)) throw new MaintenanceInputError("The brand list is not valid.");
  if (input?.allBrands === false && !brands.length) throw new MaintenanceInputError("Choose at least one brand, or All brands.");
  const note = clean(input?.note);
  if (note.length > NOTE_MAX) throw new MaintenanceInputError(`The note can have at most ${NOTE_MAX} characters.`);
  const startedAt = input?.startedAt ? time(input.startedAt, "Start") : now;
  const expectedEndAt = input?.expectedEndAt ? time(input.expectedEndAt, "Expected end") : null;
  if (expectedEndAt && expectedEndAt <= startedAt) throw new MaintenanceInputError("The expected end must be after the start.");
  return { affects, brands: input?.allBrands === true ? [] : brands, note, startedAt, expectedEndAt };
}

export function turnOn(state, input, who, now, id) {
  if (state.active) throw new MaintenanceInputError("PG maintenance is already ON. Edit the existing record.", { existingId: state.active.id });
  const record = {
    id, source: "manual", externalId: "", ...checkInput(input, now), status: "ON",
    createdBy: who, createdAt: now, updatedBy: who, updatedAt: now, endedBy: "", endedAt: null,
  };
  // Back ON within ten minutes: the green "back to normal" must go.
  return { ...state, active: record, ended: null };
}

function find(state, id) {
  if (!state.active || state.active.id !== clean(id)) throw new MaintenanceInputError("That maintenance is not ON any more. The page was reloaded.", { gone: true });
  return state.active;
}

export function edit(state, input, who, now) {
  const record = find(state, input?.id);
  // An empty start keeps the start it has; only a new record starts "now".
  const next = { ...record, ...checkInput({ ...input, startedAt: input?.startedAt || record.startedAt }, now), updatedBy: who, updatedAt: now };
  return { ...state, active: next };
}

export function turnOff(state, id, who, now) {
  const record = find(state, id);
  const ended = { ...record, status: "OFF", endedBy: who, endedAt: now, updatedBy: who, updatedAt: now };
  return { ended, state: { ...state, active: null, ended: { id: ended.id, brands: ended.brands, endedAt: now } } };
}

export function setSwitch(state, name, on, who, now) {
  if (!FEATURES.includes(name)) throw new MaintenanceInputError("Unknown feature.");
  if (typeof on !== "boolean") throw new MaintenanceInputError("Say ON or OFF.");
  return { ...state, switches: { ...state.switches, [name]: { on, by: who, at: now } } };
}

const endedKey = (record) => `${ENDED_PREFIX}${String(9999999999999 - record.endedAt).padStart(13, "0")}:${record.id}`;
const byteLength = (text) => new TextEncoder().encode(text).length;

export async function saveEnded(kv, record) {
  const small = byteLength(JSON.stringify({ record })) <= METADATA_MAX;
  await putRetained(kv, endedKey(record), JSON.stringify(record), small ? { record } : {}, record.endedAt);
}

// The toggle log: who changed what, and when. A line is only added after the change itself was saved.
const FEATURE_NAMES = { banner: "Banner", tierGlow: "Tier V glow", quickTicket: "Quick PG ticket" };
export function logLine(action, input, before, after, who, now) {
  const record = action === "off" ? before.active : after.active;
  const time = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
  const about = () => [`Affects: ${record.affects}`, `Brands: ${record.brands.length ? record.brands.join(", ") : "All"}`, `Start: ${time(record.startedAt)}`, `Expected end: ${record.expectedEndAt ? time(record.expectedEndAt) : "Not confirmed"}`, record.note && `Note: ${record.note}`].filter(Boolean).join(" · ");
  const what = { on: "PG maintenance ON", off: "PG maintenance OFF", edit: "PG maintenance edited", switch: `${FEATURE_NAMES[input.feature]} switch ${input.on ? "ON" : "OFF"}` }[action];
  const detail = action === "switch" ? "" : about();
  return { id: `${String(9999999999999 - now).padStart(13, "0")}:${String(99999999 - after.rev).padStart(8, "0")}`, at: now, who, what, detail: detail.length > 400 ? `${detail.slice(0, 399)}…` : detail };
}
export async function saveLog(kv, line) {
  // The line itself is the key's metadata, so the whole log is read with one list call.
  const small = byteLength(JSON.stringify({ line })) <= METADATA_MAX;
  await putRetained(kv, `${LOG_PREFIX}${line.id}`, JSON.stringify(line), { line: small ? line : { ...line, detail: "" } }, line.at);
}
export async function readLog(kv, cursor = "") {
  const page = await kv.list({ prefix: LOG_PREFIX, limit: 50, ...(cursor ? { cursor } : {}) });
  return { log: page.keys.map((key) => key.metadata?.line).filter(Boolean), next: page.list_complete ? "" : page.cursor };
}

// Ended records that were running at some time in [fromMs, toMs), newest first.
export async function readHistory(kv, fromMs, toMs, cursor = "") {
  const page = await kv.list({ prefix: ENDED_PREFIX, limit: 200, ...(cursor ? { cursor } : {}) });
  const records = await Promise.all(page.keys.map(async (key) => {
    if (key.metadata?.record) return key.metadata.record;
    try { return JSON.parse((await kv.get(key.name)) || "null"); } catch (_) { return null; }
  }));
  return {
    history: records.filter((record) => record && record.startedAt < toMs && record.endedAt >= fromMs),
    next: page.list_complete ? "" : page.cursor,
  };
}

// What agents' widgets get: no names, and nothing about a feature that is OFF. The admin page (`preview`) also gets the
// banner while its switch is OFF, marked adminOnly.
export function publicState(env, state, now, { preview = false, log } = {}) {
  const features = Object.fromEntries(FEATURES.map((name) => [name, state.switches[name].on]));
  const adminOnly = preview && !features.banner;
  if (preview) features.banner = true;
  const active = features.banner ? getActiveMaintenance(env, state, log) : null;
  const show = ({ id, affects, brands, startedAt, expectedEndAt, note, updatedAt }) => ({ id, affects, brands, startedAt, expectedEndAt, note, updatedAt });
  return {
    rev: state.rev,
    features,
    ...(adminOnly ? { adminOnly } : {}),
    active: active ? show(active) : null,
    ended: features.banner && state.ended && now - state.ended.endedAt < GREEN_MS ? state.ended : null,
  };
}
