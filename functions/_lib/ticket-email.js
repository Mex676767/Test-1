import { listRecords, toDisplay, updateRecord, TABLE_AGENT_LOGINS } from "./lark.js";

const F = { account: "LiveChat Account", login: "LiveChat Login", name: "Agent Name", ticketEmail: "Ticket Email" };
const clean = (value) => String(value ?? "").trim();
export const looksLikeEmail = (value) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean(value));

export function parseTicketEmailRows(items) {
  return (items || []).map((item) => {
    const f = item.fields || {};
    return {
      recordId: item.record_id || item.id || "",
      account: clean(toDisplay(f[F.account])).toLowerCase(),
      login: clean(toDisplay(f[F.login])),
      name: clean(toDisplay(f[F.name])).toLowerCase(),
      ticketEmail: clean(toDisplay(f[F.ticketEmail])).toLowerCase(),
    };
  }).filter((row) => row.account && row.login);
}

function setEmailOf(rows, accountKey, login) {
  const own = rows.find((row) => row.account === accountKey && row.login === login);
  if (own && looksLikeEmail(own.ticketEmail)) return { own, email: own.ticketEmail, via: "ticket-email" };
  const sibling = own?.name ? rows.find((row) => row.name === own.name && looksLikeEmail(row.ticketEmail)) : null;
  if (sibling) return { own, email: sibling.ticketEmail, via: "same-agent" };
  return { own, email: "", via: "" };
}

export function pickTicketEmail(rows, accountKey, login, liveChatEmail = "") {
  const set = setEmailOf(rows, accountKey, login);
  return set.email ? { email: set.email, via: set.via } : { email: clean(liveChatEmail).toLowerCase(), via: "livechat" };
}

export async function ticketEmailFor(accountKey, login, liveChatEmail = "") {
  if (!TABLE_AGENT_LOGINS) return pickTicketEmail([], accountKey, login, liveChatEmail);
  try {
    return pickTicketEmail(parseTicketEmailRows(await listRecords(TABLE_AGENT_LOGINS, 500, { sharedCacheMs: 60_000 })), accountKey, login, liveChatEmail);
  } catch (_) {
    return pickTicketEmail([], accountKey, login, liveChatEmail);
  }
}

// The email an agent typed in, kept on the server for their LiveChat login. It is what the agent is not asked for
// again in another browser when the Agent Logins table could not take it (no row for the login, no Ticket Email column).
const savedKey = (accountKey, login) => `ticket-email:${accountKey}:${clean(login).toLowerCase()}`;

export async function savedTicketEmail(env, accountKey, login) {
  try {
    const value = clean(await env?.UNKNOWN_TICKS?.get(savedKey(accountKey, login))).toLowerCase();
    return looksLikeEmail(value) ? value : "";
  } catch (_) {
    return "";
  }
}

export async function rememberTicketEmail(accountKey, login, email, env) {
  const value = clean(email).toLowerCase();
  if (!looksLikeEmail(value)) return false;
  let kept = false;
  try {
    if (env?.UNKNOWN_TICKS && accountKey && clean(login)) { await env.UNKNOWN_TICKS.put(savedKey(accountKey, login), value); kept = true; }
  } catch (_) { }
  if (!TABLE_AGENT_LOGINS) return kept;
  try {
    const rows = parseTicketEmailRows(await listRecords(TABLE_AGENT_LOGINS, 500, { force: true }));
    const set = setEmailOf(rows, accountKey, login);
    if (set.email || !set.own?.recordId) return kept;
    await updateRecord(TABLE_AGENT_LOGINS, set.own.recordId, { [F.ticketEmail]: value });
    return true;
  } catch (_) {
    return kept;
  }
}
