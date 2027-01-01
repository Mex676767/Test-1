import { listFields, searchPage, runAsBackgroundCall, TABLE_CUSTOMER_APPROACHING } from './lark.js';
import { parseChatLink } from './ca-row.js';
import { text } from './case-context.js';
import { deletedCases } from './cleanup-server.js';
import { isTrainingTicket } from './followups.js';
import { isTrainingRecord } from './training.js';
import { TICKET_CATALOG } from './ticket-catalog.js';
import { ticketAllowance, ticketRequest, ticketSettings, withOnBehalf } from './tickets.js';

// The ticket part of /qa-export: who raised a ticket, when its status changed and who commented when.
// Read-only (GET) and an allowlist: never comment text, remarks, files, player names or tokens.
// Order: tickets on the range's cases first, then tickets the Retention department raised that are on no case.
export const TICKETS_PER_PAGE = 20;
const AT_ONCE = 4;
const CALL_TIMEOUT_MS = 8_000;
const PAGE_BUDGET_MS = 25_000;
const FALLBACK_CALLS_PER_MINUTE = 60; // when the ticket system does not say how many calls are left
const RESERVED_SHARE = 0.5; // of the key's minute, kept for agents
const TICKET_TTL_MS = 5 * 60_000;
const LIST_TTL_MS = 60_000;
const CATALOG_TTL_MS = 10 * 60_000;
const CASE_PAGES = 5;
const HISTORY_PAGES = 4;
const LIST_SIZE = 100;
const MAX_FAILURES = 4;
const REF = /TK\d{10}/;

const cache = new Map();
let minute = { id: 0, calls: 0 };
export function resetTicketTimeline() { cache.clear(); minute = { id: 0, calls: 0 }; }
async function remember(key, ttl, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await load();
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

const clean = (value) => String(value ?? '').trim();
const nullable = (value) => clean(value) || null;
// The ticket system answers in UTC; SentryAI gets Malaysia time.
export function mytIso(value) {
  const at = typeof value === 'number' ? value : Date.parse(value || '');
  return Number.isFinite(at) ? `${new Date(at + 8 * 3600_000).toISOString().slice(0, 19)}+08:00` : null;
}
// The ticket list's from/to are Bangkok days (GMT+7), like the date in a ticket number.
const bangkokDay = (at) => new Date(at + 7 * 3600_000).toISOString().slice(0, 10);

export function decodeTicketsCursor(value) {
  try {
    const c = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    const ok = (c?.s === 'cases' || c?.s === 'raised') && (c.after === '' || /^TK\d{10}$/.test(c.after))
      && (c.s === 'cases' || (Number.isInteger(c.page) && c.page >= 1 && c.page <= 10_000 && Number.isFinite(c.t)));
    return ok ? c : null;
  } catch (_) { return null; }
}
const encode = (cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');

const secondsToNextMinute = () => Math.max(1, 60 - Math.floor((Date.now() % 60_000) / 1000));
function pauseError(seconds) { const error = new Error('paused'); error.pause = Math.max(1, Math.ceil(seconds)); return error; }
// The key's limit is shared with every agent: stop for the rest of the minute once half of it is gone.
async function call(env, path) {
  const full = withOnBehalf(path, clean(env.TICKETS_EXPORT_AS));
  const id = Math.floor(Date.now() / 60_000);
  if (minute.id !== id) minute = { id, calls: 0 };
  const allowance = ticketAllowance(env, full);
  if (allowance ? allowance.remaining <= allowance.limit * RESERVED_SHARE : minute.calls >= FALLBACK_CALLS_PER_MINUTE) throw pauseError(secondsToNextMinute());
  minute.calls += 1;
  try { return await ticketRequest(env, full, { reads: true, timeoutMs: CALL_TIMEOUT_MS }); }
  catch (error) { if (Number(error.statusCode) === 429) throw pauseError(error.retryAfter || 20); throw error; }
}
// Wrong key, nobody named, or no right to see tickets: every other ticket would answer the same.
const refusedForAll = (error) => [400, 401, 403].includes(Number(error?.statusCode));

async function choiceLabels(env) {
  return remember('choices', CATALOG_TTL_MS, async () => {
    const maps = new Map();
    const add = (key, choices) => {
      const map = maps.get(key) || new Map();
      for (const { value, label } of choices || []) if (value != null && !map.has(String(value).toLowerCase())) map.set(String(value).toLowerCase(), String(label ?? value));
      maps.set(key, map);
    };
    try { for (const field of (await call(env, '/fields/choices')).fields || []) add(field.key, field.choices); }
    catch (error) { if (error.pause || refusedForAll(error)) throw error; }
    for (const key of ['status', 'query_type', 'member_platform']) add(key, TICKET_CATALOG[key]);
    return maps;
  });
}
const labelOf = (labels, key, value) => (nullable(value) === null ? null : labels.get(key)?.get(clean(value).toLowerCase()) || clean(value));

async function retentionDepartment(env) {
  const code = clean(env.TICKETS_EXPORT_DEPARTMENT || 'RTN').toLowerCase();
  return remember(`department:${code}`, CATALOG_TTL_MS, async () => {
    const found = ((await call(env, '/departments')).departments || []).find((item) => clean(item.code).toLowerCase() === code);
    if (!found) throw new Error('Retention department not found');
    return { id: Number(found.id), code: clean(found.code) };
  });
}
// Comments carry only the author's id and name. Whoever raised one of Retention's newest tickets is one of its agents.
async function retentionPeople(env, department) {
  return remember(`people:${department.id}`, CATALOG_TTL_MS, async () => {
    const query = new URLSearchParams({ pageSize: '250', sort: 'createdAt:desc', c: `raisedDept|is|${department.id}` });
    return new Set(((await call(env, `/tickets?${query}`)).tickets || []).map((ticket) => ticket.raisedBy?.id).filter((id) => id != null).map(String));
  });
}

// Every case in the range with a ticket on it, for both accounts: a ticket on the other account's case is not "without a chat".
async function caseLinks(env, q, floor) {
  return remember(`links:${env.LARK_BASE_APP_TOKEN}:${TABLE_CUSTOMER_APPROACHING}:${q.from}:${q.to}`, LIST_TTL_MS, async () => {
    const dateField = env.QA_EXPORT_CREATED_TIME_FIELD;
    if (!dateField || !TABLE_CUSTOMER_APPROACHING) throw new Error('Export table/date field is not configured');
    const names = new Set((await runAsBackgroundCall(() => listFields(TABLE_CUSTOMER_APPROACHING))).map((field) => field.field_name));
    if (!names.has('Ticket ID')) throw new Error('Ticket ID field is missing');
    const links = new Map();
    let pageToken = '', unreadable = 0, pages = 0;
    const add = (ticket, { chatId, threadId, account, caRecordId }) => {
      for (const line of text(ticket).split('\n').map(clean).filter(Boolean)) {
        const ref = REF.exec(line)?.[0];
        if (!ref) { unreadable += 1; continue; }
        if (!links.has(ref)) links.set(ref, { id: /\|\s*(\d+)\s*$/.exec(line)?.[1] || null, chatId: nullable(chatId), threadId: nullable(threadId), account: nullable(account), caRecordId });
      }
    };
    do {
      const page = await runAsBackgroundCall(() => searchPage(TABLE_CUSTOMER_APPROACHING, [
        { field_name: dateField, operator: 'isGreater', value: ['ExactDate', String(floor - 86_400_000)] },
        { field_name: dateField, operator: 'isLess', value: ['ExactDate', String(q.to)] },
        { field_name: 'Ticket ID', operator: 'isNotEmpty', value: [] },
      ], { pageSize: 500, pageToken, automaticFields: true, fieldNames: ['Ticket ID', 'Chat ID', 'Thread ID', 'LiveChat Account'].filter((name) => names.has(name)) }));
      for (const record of page.items) {
        const created = Number(record.created_time);
        if (!(created >= floor && created < q.to) || isTrainingRecord(record.record_id)) continue;
        const f = record.fields || {};
        add(f['Ticket ID'], { chatId: text(f['Chat ID']), threadId: text(f['Thread ID']), account: text(f['LiveChat Account']), caRecordId: record.record_id });
      }
      pageToken = page.next;
    } while (pageToken && ++pages < CASE_PAGES);
    for (const row of await deletedCases(env, { from: floor, to: q.to, tickets: true })) if (!isTrainingRecord(row.record_id)) add(row.ticket, { chatId: row.chat, threadId: row.thread, account: row.account, caRecordId: row.record_id });
    return { links, unreadable, cut: Boolean(pageToken) };
  });
}

async function readHistory(env, ref) {
  const entries = [];
  let cursor = '';
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const data = await call(env, `/tickets/${encodeURIComponent(ref)}/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!Array.isArray(data.entries)) throw new Error('No history in the answer');
    entries.push(...data.entries);
    if (data.nextCursor == null || data.nextCursor === '') return { entries, whole: true };
    cursor = String(data.nextCursor);
  }
  return { entries, whole: false };
}

// Oldest first, starting with the status the ticket was raised in.
function statusHistory(ticket, entries, whole, labels) {
  const item = (code, at, by) => ({ status: labelOf(labels, 'status', code), status_code: nullable(code), at: mytIso(at), by: nullable(by) });
  const changes = entries.filter((entry) => entry.type === 'field' && entry.field === 'status')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const created = entries.find((entry) => entry.type === 'created');
  const first = created?.toStatus ?? (changes.length ? changes[0].before : ticket.fields?.status);
  return [
    ...(whole && nullable(first) ? [item(first, ticket.createdAt, ticket.raisedBy?.name)] : []),
    ...changes.map((entry) => item(entry.after, entry.at, entry.actor?.name)),
  ];
}
function solvedAt(ticket, history) {
  if (ticket.delay?.firstSolvedAt) return mytIso(ticket.delay.firstSolvedAt);
  return history?.find((step) => /(^|_)SOLVED$/i.test(step.status_code || ''))?.at || null;
}
// A department's own Solved: PYM_SOLVED, COMP_TEAM_SOLVED or any later "<DEPT> SOLVED". Plain SOLVED is "CS TEAM SOLVED".
const isDeptSolved = (code) => /^[A-Z]+_(TEAM_)?SOLVED$/i.test(code || '');
const isStatus = (step, code) => (step?.status_code || '').toUpperCase() === code;
// The moments SentryAI's ticket rules need, read from status_history alone (oldest first). All null when it is unreadable.
export function ticketMoments(history, currentStatus) {
  if (!history) return { dept_solved_at: null, cs_solved_at: null, cs_to_follow_up_at: null, void_at: null, closed_reason: null };
  const dept = history.findIndex((step) => isDeptSolved(step.status_code));
  const voidAt = history.findLast((step) => isStatus(step, 'X_VOID_TICKET'))?.at || null;
  const current = clean(currentStatus).toUpperCase();
  return {
    // First time a department solved it: CS then has 2 hours to set CS TEAM SOLVED.
    dept_solved_at: history[dept]?.at || null,
    // First CS TEAM SOLVED after that; the first one at all when no department solved it.
    cs_solved_at: history.slice(dept + 1).find((step) => isStatus(step, 'SOLVED'))?.at || null,
    // Every change to CS TO FOLLOW UP: each one starts a 2-hour clock for CS to answer the department.
    cs_to_follow_up_at: history.filter((step, i) => isStatus(step, 'CS_TO_FOLLOW_UP') && !isStatus(history[i - 1], 'CS_TO_FOLLOW_UP')).map((step) => step.at),
    // When it was voided (the latest time, if it was reopened and voided again).
    void_at: voidAt,
    // Why it is closed now; null while it is open.
    closed_reason: current === 'X_VOID_TICKET' && voidAt ? 'void' : current === 'SOLVED' ? 'cs_solved' : null,
  };
}
function commentTimes(ticket, people) {
  const raisedInRetention = ticket.raisedBy?.id != null && String(ticket.raisedBy.id);
  const type = (author) => {
    if (author?.id == null || /\b(system|automation|bot)\b/i.test(author.name || '')) return 'system';
    return people.ids.has(String(author.id)) || (people.isRetention(ticket) && String(author.id) === raisedInRetention) ? 'rtn_agent' : 'department';
  };
  const internal = (comment) => (typeof comment.isInternal === 'boolean' ? comment.isInternal : null);
  return ticket.comments.flatMap((comment) => [comment, ...(Array.isArray(comment.replies) ? comment.replies : [])])
    .filter((comment) => !comment.deleted && comment.createdAt)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((comment) => ({ at: mytIso(comment.createdAt), author: nullable(comment.author?.name), author_type: type(comment.author), is_internal: internal(comment) }));
}
function hasFile(ticket, env) {
  const fields = ticket.fields || {};
  if (Object.values(fields).some((value) => Array.isArray(value) && value.some((file) => file && typeof file === 'object' && (file.path || file.originalName)))) return true;
  // /ticket-create puts pictures stored in R2 as links under "Images:" in the remarks.
  return /(^|\n)Images:\s*\nhttps?:\/\//.test(clean(fields[env.TICKETS_IMAGE_LINKS_FIELD || 'remarks']));
}
// /ticket-create notes the chat and case in the remarks; used when the case itself is outside the range.
function linkFromRemarks(ticket, env) {
  const note = /(?:^|\n)Chat: (\S+)\nCA record: (rec[A-Za-z0-9]+)(?=\s|$)/.exec(clean(ticket.fields?.[env.TICKETS_IMAGE_LINKS_FIELD || 'remarks']));
  if (!note) return null;
  const { chatId, threadId } = parseChatLink(note[1]);
  return { chatId: nullable(chatId), threadId: nullable(threadId), account: null, caRecordId: note[2] };
}

export function ticketItem(ref, { ticket = null, history = null, link = null, labels = new Map(), people = { ids: new Set(), isRetention: () => false }, env = {}, complete = true }) {
  const t = ticket || {}, f = t.fields || {};
  const where = link || (ticket && linkFromRemarks(ticket, env)) || {};
  const steps = history && nullable(f.status) ? statusHistory(t, history.entries, history.whole, labels) : null;
  const comments = Array.isArray(t.comments) ? commentTimes(t, people) : null;
  return {
    ref, id: nullable(t.id ?? link?.id),
    created_at: mytIso(t.createdAt), created_by: nullable(t.raisedBy?.name),
    raised_by_department: nullable(t.raisedByDepartment?.code), department: nullable(t.currentDepartment?.code),
    category: labelOf(labels, 'query_type', f.query_type), status: labelOf(labels, 'status', f.status), status_code: nullable(f.status),
    status_history: steps, comments, solved_at: solvedAt(t, steps), ...ticketMoments(steps, f.status),
    chatId: where.chatId || null, threadId: where.threadId || null, account: where.account || null, caRecordId: where.caRecordId || null,
    username: nullable(f.member_id), brand: labelOf(labels, 'member_platform', f.member_platform),
    amount: f.amount == null || f.amount === '' || !Number.isFinite(Number(f.amount)) ? null : Number(f.amount),
    has_screenshot: ticket ? hasFile(t, env) : null,
    complete: Boolean(complete && ticket && steps && comments && history.whole),
  };
}

// Only whole reads are kept; a ticket that could not be read is tried again next time.
async function readTicket(env, ref) {
  try {
    return await remember(`ticket:${ref}`, TICKET_TTL_MS, async () => {
      const [ticket, history] = await Promise.allSettled([call(env, `/tickets/${encodeURIComponent(ref)}`), readHistory(env, ref)]);
      for (const result of [ticket, history]) if (result.status === 'rejected' && (result.reason.pause || refusedForAll(result.reason))) throw result.reason;
      const record = ticket.status === 'fulfilled' ? ticket.value.ticket || null : null;
      if (record && history.status === 'fulfilled') return { ticket: record, history: history.value };
      const error = new Error('Ticket could not be read in full');
      error.partial = { ticket: record, history: history.value || null, failed: true, outage: [ticket, history].some((result) => result.status === 'rejected' && Number(result.reason.statusCode) !== 404) };
      throw error;
    });
  } catch (error) { if (error.partial) return error.partial; throw error; }
}

const answer = (tickets, next, incomplete, warnings, retryAfter) => ({ tickets, ticketsNext: next, ticketsIncomplete: incomplete, ticketsRetryAfter: retryAfter || null, warnings });

export async function listTickets(env, q, floor) {
  const refuse = (why) => answer(null, null, true, [`${why} Treat the ticket list as incomplete.`]);
  if (!ticketSettings(env).configured) return refuse('The ticket system is not configured.');
  if (floor >= q.to) return answer([], null, false, []);
  const started = Date.now();
  // A case without an account, like a ticket without a chat, is given for every account.
  const ours = (link) => q.account === 'all' || !link.account || link.account === q.account;
  const size = Math.min(q.size, TICKETS_PER_PAGE);
  let at = q.ticketsCursor ? decodeTicketsCursor(q.ticketsCursor) : { s: 'cases', after: '' };
  const items = [], warnings = [];
  let incomplete = false, failures = 0;
  const flag = (warning) => { incomplete = true; if (!warnings.includes(warning)) warnings.push(warning); };

  let cases;
  try { cases = await caseLinks(env, q, floor); } catch (_) { return refuse('Cases with tickets could not be read.'); }
  if (cases.cut) flag('Too many cases with tickets for one answer; ask for a shorter date range.');
  if (cases.unreadable) flag(`${cases.unreadable} ticket line(s) on cases have no ticket number.`);

  try {
    const labels = await choiceLabels(env);
    let department = null;
    const ids = { ids: new Set(), isRetention: (ticket) => Boolean(department) && Number(ticket.raisedByDepartment?.id) === department.id };
    try { department = await retentionDepartment(env); ids.ids = await retentionPeople(env, department); }
    catch (error) { if (error.pause || refusedForAll(error)) throw error; flag('Retention\'s people could not be read; author_type may be wrong.'); }

    // Reads the tickets in order; the cursor only moves past a ticket once it is in the answer.
    const take = async (wanted) => {
      for (let i = 0; i < wanted.length; i += AT_ONCE) {
        if (items.length && Date.now() - started > PAGE_BUDGET_MS) throw pauseError(1);
        if (failures >= MAX_FAILURES) throw pauseError(30);
        const batch = wanted.slice(i, i + AT_ONCE);
        const reads = await Promise.allSettled(batch.map(({ ref }) => readTicket(env, ref)));
        for (let n = 0; n < batch.length; n += 1) {
          if (reads[n].status === 'rejected') throw reads[n].reason;
          const { ticket, history, failed = false, outage = false } = reads[n].value;
          const { ref, link, listed } = batch[n];
          const known = ticket || listed || null;
          if (outage) failures += 1;
          if (!isTrainingTicket(known)) {
            const item = ticketItem(ref, { ticket: known, history, link, labels, people: ids, env, complete: !failed });
            if (!item.complete) flag('Some tickets could not be read in full (complete: false).');
            items.push(item);
          }
          at = { ...at, after: ref };
        }
      }
    };

    if (at.s === 'cases') {
      const refs = [...cases.links.keys()].sort().filter((ref) => ref > at.after && ours(cases.links.get(ref)));
      await take(refs.slice(0, size).map((ref) => ({ ref, link: cases.links.get(ref) })));
      if (refs.length > size) return answer(items, encode(at), incomplete, warnings);
      at = { s: 'raised', after: '', page: 1, t: started };
    }
    if (!department) { flag('Tickets raised without a chat could not be listed.'); return answer(items, null, true, warnings); }
    while (items.length < size) {
      const query = new URLSearchParams({ pageSize: String(LIST_SIZE), page: String(at.page), sort: 'ref:asc', from: bangkokDay(floor), to: bangkokDay(q.to - 1), c: `raisedDept|is|${department.id}` });
      const list = await remember(`list:${query}`, LIST_TTL_MS, () => call(env, `/tickets?${query}`));
      if (!Array.isArray(list.tickets)) throw new Error('No tickets in the answer');
      const wanted = list.tickets.map((ticket) => ({ ref: clean(ticket.ref), listed: ticket, created: Date.parse(ticket.createdAt) }))
        .filter(({ ref, created }) => ref > at.after && created >= floor && created < q.to)
        // On a case: already given above, unless it was raised after that part was finished.
        .filter(({ ref, created }) => !cases.links.has(ref) || (created >= at.t && ours(cases.links.get(ref))))
        .map(({ ref, listed }) => ({ ref, listed, link: cases.links.get(ref) || null }));
      const room = size - items.length;
      await take(wanted.slice(0, room));
      if (wanted.length > room) return answer(items, encode(at), incomplete, warnings);
      const pages = Number(list.pageCount) || Math.ceil(Number(list.total || 0) / LIST_SIZE);
      if (at.page >= pages) return answer(items, null, incomplete, warnings);
      at = { ...at, page: at.page + 1 };
    }
    return answer(items, encode(at), incomplete, warnings);
  } catch (error) {
    // Out of calls or time: nothing is lost, the next page starts at the first ticket not given yet.
    if (error.pause) return answer(items, encode(at), incomplete, warnings, error.pause);
    const why = refusedForAll(error)
      ? (clean(env.TICKETS_EXPORT_AS) ? 'The ticket system refused the read; check TICKETS_EXPORT_AS.' : 'The ticket system refused the read; set TICKETS_EXPORT_AS to the email of a ticket account that can see Retention\'s tickets.')
      : 'The ticket system could not be read.';
    return items.length ? answer(items, null, true, [...warnings, `${why} Treat the ticket list as incomplete.`]) : refuse(why);
  }
}
