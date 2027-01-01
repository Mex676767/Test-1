// The maintenance tracking table (LARK_TABLE_MAINTENANCE_TRACKING, same base as Customer Approaching): one row for each
// ticket raised for a case whose inquiry contains "maintenance" (owner decision, 27 December 2026). The Customer
// Approaching row is written as always, so such a ticket is in both tables. Follow-ups on ANY ticket are added to
// "Follow Up Detail" of its Customer Approaching row, and to its tracking row when it has one.
//   KV mtrack:<ticket ref> -> record id of the ticket's tracking row, 90 days
// Everything here runs beside the agent's own request (see beside()), and a problem never fails that request.
import { createRecord, getRecord, listFields, searchPage, updateRecord, TABLE_CUSTOMER_APPROACHING, TABLE_MAINTENANCE_TRACKING } from "./lark.js";
import { RETENTION_SECONDS, text } from "./case-context.js";
import { inBatches, searchAny } from "./case-chats.js";
import { linkUrl, parseChatLink } from "./ca-row.js";
import { stableToken } from "./idempotency.js";

const POINTER = "mtrack:";
export const retryDelay = { ms: 1_500 }; // the tests set it to 0
const slug = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const COLUMNS = {
  username: ["Username/UID", "Username", "UID"], brand: ["Brand"], tier: ["Tier"], agent: ["Agent Name", "Agent"], queryType: ["Query Type"],
  ref: ["Ticket ID"], chatLink: ["Chat Link", "Link"], followUp: ["Follow Up Detail", "Follow Up Details"],
};
// Lowercase like in Customer Approaching, and without spaces or invisible characters, so Lark's lookup columns find the player.
const cleanUsername = (value) => String(value ?? "").replace(/[\s\u200B-\u200F\u2060\uFEFF]/g, "").toLowerCase();
// Lookup and formula columns: Lark fills them in itself and refuses a value.
const filledByLark = (field) => [19, 20].includes(field.type);
const refsIn = (value) => [...new Set(String(value ?? "").match(/TK\d{10}/g) || [])];

export const isMaintenance = (inquiry) => /maintenance/i.test((Array.isArray(inquiry) ? inquiry : [inquiry]).map(text).join(" "));

// Runs a job next to the agent's request instead of making them wait for it; one more try after a failure.
export async function beside(event, what, job) {
  const run = (async () => {
    try { return await job(); } catch (_) { }
    await new Promise((resolve) => setTimeout(resolve, retryDelay.ms));
    try { return await job(); } catch (error) { console.warn(`${what} not saved`, String(error?.message || error).slice(0, 200)); }
  })();
  if (event?.waitUntil) event.waitUntil(run); else await run;
}

function columnIn(catalog, name) {
  for (const wanted of COLUMNS[name]) {
    const field = catalog.find((item) => slug(item.field_name) === slug(wanted));
    if (field) return field;
  }
  return null;
}

// The value as the column's type wants it; undefined for a type that cannot be written.
function cell(field, value) {
  const words = String(value ?? "").trim();
  if (!words) return undefined;
  const option = () => (field.property?.options || []).find((item) => slug(item.name) === slug(words))?.name || words;
  switch (field.type ?? 1) {
    case 1: return words;
    case 3: return option();
    case 4: return [option()];
    case 15: return /^https?:\/\//.test(words) ? { link: words, text: words } : undefined;
    default: return undefined;
  }
}

// Creates the ticket's row once and answers its record id. Asking again for the same ticket makes no second row: the
// pointer in KV says it exists, and while KV is behind, Lark answers a repeated client_token with the first row.
export async function trackTicket(env, { ref, ...row }) {
  const table = TABLE_MAINTENANCE_TRACKING;
  if (!table || !refsIn(ref).length) return "";
  const kept = await pointer(env, ref);
  if (kept) return kept;
  const catalog = await listFields(table);
  const fields = {};
  for (const [name, value] of Object.entries({ ...row, username: cleanUsername(row.username), ref })) {
    const field = COLUMNS[name] && columnIn(catalog, name);
    const written = field ? cell(field, value) : undefined;
    if (written !== undefined) fields[field.field_name] = written;
  }
  if (!Object.keys(fields).length) throw new Error("none of the table's columns could be matched");
  const record = await createRecord(table, fields, undefined, { clientToken: await stableToken(["maintenance-ticket", table, ref]) });
  try { await env?.UNKNOWN_TICKS?.put(`${POINTER}${ref}`, record.record_id, { expirationTtl: RETENTION_SECONDS }); } catch (_) { }
  return record.record_id;
}
async function pointer(env, ref) {
  try { return (await env?.UNKNOWN_TICKS?.get(`${POINTER}${ref}`)) || ""; } catch (_) { return ""; }
}

// "wd_delay" as the ticket form shows it, for when the widget did not send the label.
export const queryLabel = (value) => String(value ?? "").trim().replace(/_+/g, " ").toUpperCase();

// The case is saved as maintenance after its tickets were raised (the agent picked the inquiry later): `row` is the
// Customer Approaching row as it was read for this save, so nothing is read again.
export async function trackCaseTickets(env, { recordId, accountKey, row = {}, username, brand, agent, chatLink }) {
  if (!TABLE_MAINTENANCE_TRACKING) return;
  const refs = refsIn(text(row["Ticket ID"]));
  const waiting = (await Promise.all(refs.map(async (ref) => ((await pointer(env, ref)) ? "" : ref)))).filter(Boolean);
  if (!waiting.length) return;
  const queries = await queryTypes(env, accountKey, recordId);
  await Promise.all(waiting.map((ref) => trackTicket(env, { ref, username, brand, agent, chatLink, tier: text(row["Player Tier at Lookup"]), queryType: queries.get(ref) })));
}
// From the receipts /ticket-create keeps for each ticket of a case.
async function queryTypes(env, accountKey, recordId) {
  const found = new Map();
  try {
    const page = await env.UNKNOWN_TICKS.list({ prefix: `qa-ticket-link:${accountKey}:${recordId}:`, limit: 20 });
    await Promise.all(page.keys.map(async (key) => {
      const receipt = JSON.parse((await env.UNKNOWN_TICKS.get(key.name)) || "{}");
      for (const ref of refsIn(receipt.ticketLine)) found.set(ref, receipt.queryType || "");
    }));
  } catch (_) { }
  return found;
}

// The ticket's Customer Approaching row: named on the ticket itself, else found by its ticket number or its chat.
async function caseRow(ref, ticketText) {
  const id = /CA record: (rec[A-Za-z0-9]+)/.exec(ticketText)?.[1];
  if (id) {
    try { return await getRecord(TABLE_CUSTOMER_APPROACHING, id); }
    catch (error) { if (Number(error?.code) !== 1254043 && !/RecordIdNotFound/i.test(String(error?.message))) throw error; }
  }
  const thread = parseChatLink(/Chat: (https:\/\/my\.livechatinc\.com\/\S+)/.exec(ticketText)?.[1]).threadId;
  const page = await searchPage(TABLE_CUSTOMER_APPROACHING, [
    { field_name: "Ticket ID", operator: "contains", value: [ref] },
    ...(thread ? [{ field_name: "Thread ID", operator: "is", value: [thread] }] : []),
  ], { conjunction: "or", pageSize: 20 });
  // Several cases can share a chat: without the ticket number on one of them, none is guessed. Also not when the ticket names
  // its case and that row is gone (cleaned up): the one that is left is another case.
  return page.items.find((item) => refsIn(text(item.fields?.["Ticket ID"])).includes(ref)) || (!id && page.items.length === 1 ? page.items[0] : null);
}

async function addLine(table, recordId, line, known) {
  const [catalog, fields] = await Promise.all([listFields(table), known || getRecord(table, recordId).then((record) => record.fields || {})]);
  const field = columnIn(catalog, "followUp");
  if (!field) throw new Error(`table ${table} has no Follow Up Detail column`);
  const before = text(fields[field.field_name]);
  if (before.split("\n").includes(line)) return;
  await updateRecord(table, recordId, { [field.field_name]: [before, line].filter(Boolean).join("\n") });
}

const two = (number) => String(number).padStart(2, "0");
function malaysiaTime(ms) {
  const at = new Date(ms + 8 * 3_600_000);
  return `${two(at.getUTCDate())}/${two(at.getUTCMonth() + 1)}/${at.getUTCFullYear()} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}`;
}

// A finished "Follow up with customer", in both tables. The two rows are looked up together and written together.
export async function recordFollowUpDetail(env, { ref, ticket, agent, remark, at }) {
  if (!TABLE_CUSTOMER_APPROACHING) return;
  const ticketText = Object.values(ticket?.fields || {}).filter((value) => typeof value === "string").join("\n");
  const line = `${malaysiaTime(at)} | ${ref} | ${agent ? `${agent}: ` : ""}${String(remark || "").replace(/\s+/g, " ").trim()}`;
  const [found, kept] = await Promise.all([caseRow(ref, ticketText), pointer(env, ref)]);
  const row = found?.fields || {};
  let tracked = kept;
  if (!tracked && isMaintenance(row.Inquiry)) {
    tracked = await trackTicket(env, {
      ref, username: text(row.Username), brand: text(row.Brand), tier: text(row["Player Tier at Lookup"]), agent: text(row["Agent Name"]),
      queryType: queryLabel(ticket?.fields?.query_type), chatLink: linkUrl(row.link),
    });
  }
  const results = await Promise.allSettled([
    found ? addLine(TABLE_CUSTOMER_APPROACHING, found.record_id, line, row) : console.warn(`Follow-up on ${ref}: no Customer Approaching row to add it to`),
    tracked && TABLE_MAINTENANCE_TRACKING ? addLine(TABLE_MAINTENANCE_TRACKING, tracked, line) : null,
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason; // tried once more; a line already written is not written twice
}

// Tracking rows with a ticket number and an empty Agent Name: the ones made before that column was there.
export async function rowsWithoutAgent() {
  if (!TABLE_MAINTENANCE_TRACKING) return { rows: [] };
  const catalog = await listFields(TABLE_MAINTENANCE_TRACKING);
  const column = columnIn(catalog, "agent"), ticket = columnIn(catalog, "ref");
  if (!column || !ticket || cell(column, "x") === undefined) return { rows: [] };
  const found = await searchAny(TABLE_MAINTENANCE_TRACKING, [{ field_name: column.field_name, operator: "isEmpty", value: [] }], [ticket.field_name, column.field_name]);
  const rows = found.filter((row) => !text(row.fields?.[column.field_name]))
    .map((row) => ({ recordId: row.record_id, ref: refsIn(text(row.fields?.[ticket.field_name]))[0] })).filter((row) => row.ref);
  return { column, rows };
}

// Fills those in with the Agent Name of the Customer Approaching row that has the ticket's number. Names already there
// are never changed, and a ticket that is on no case, or on cases of different agents, is left for a person.
const FILL_AT_ONCE = 5;
export async function fillAgents() {
  const { column, rows } = await rowsWithoutAgent();
  const agents = new Map();
  for (const batch of inBatches([...new Set(rows.map((row) => row.ref))])) {
    for (const found of await searchAny(TABLE_CUSTOMER_APPROACHING, batch.map((ref) => ({ field_name: "Ticket ID", operator: "contains", value: [ref] })), ["Ticket ID", "Agent Name"])) {
      const agent = text(found.fields?.["Agent Name"]);
      for (const ref of agent ? refsIn(text(found.fields?.["Ticket ID"])) : []) agents.set(ref, (agents.get(ref) || new Set()).add(agent));
    }
  }
  const left = [];
  let filled = 0;
  for (const batch of inBatches(rows, FILL_AT_ONCE)) {
    await Promise.all(batch.map(async ({ recordId, ref }) => {
      const names = [...(agents.get(ref) || [])];
      try {
        if (names.length !== 1) throw new Error("no single agent");
        await updateRecord(TABLE_MAINTENANCE_TRACKING, recordId, { [column.field_name]: cell(column, names[0]) });
        filled += 1;
      } catch (_) { left.push(ref); }
    }));
  }
  return { filled, left: left.sort() };
}

// For the admin page: are the table and the columns there?
export async function trackingSetup() {
  const columns = async (table, names) => {
    const catalog = await listFields(table);
    const missing = [], byLark = [];
    for (const name of names) {
      const field = columnIn(catalog, name);
      if (field && filledByLark(field) && ["brand", "tier", "agent", "queryType"].includes(name)) byLark.push(COLUMNS[name][0]);
      else if (!field || cell(field, name === "chatLink" ? "https://x" : "x") === undefined) missing.push(COLUMNS[name][0]);
    }
    return { missing, byLark };
  };
  const check = async (table, names) => {
    if (!table) return { set: false, missing: [], byLark: [] };
    try { return { set: true, ...(await columns(table, names)) }; } catch (_) { return { set: true, missing: [], byLark: [], unreadable: true }; }
  };
  const [tracking, cases] = await Promise.all([check(TABLE_MAINTENANCE_TRACKING, Object.keys(COLUMNS)), check(TABLE_CUSTOMER_APPROACHING, ["followUp"])]);
  return { tracking, cases };
}
