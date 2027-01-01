import test from 'node:test';
import assert from 'node:assert/strict';
import { initEnv } from './_lib/lark.js';
import { resetTicketRateLimit, resetTicketReadCache } from './_lib/tickets.js';
import { mytIso, ticketMoments } from './_lib/ticket-timeline.js';
import { handler as exportHandler, resetExportCache } from './qa-export.js';

// Fakes only: Lark and the ticket system are one fake fetch that refuses anything but the expected reads.
const DAY = 86_400_000;
const myt = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const NOW = Date.now();
const iso = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const ref = (n) => `TK261212${String(n).padStart(4, '0')}`;
const RTN = { id: 9, code: 'RTN' }, PYM = { id: 5, code: 'PYM_MYR' };
const ALICE = { id: 12, name: '96 Alice', email: 'alice@example.com' }, SORIN = { id: 40, name: 'Sorin' };
const ticket = (n, extra = {}) => ({
  id: 1000 + n, ref: ref(n), raisedByDepartment: RTN, currentDepartment: PYM, raisedBy: ALICE, createdAt: iso(600 - n), updatedAt: iso(1),
  delay: { state: 'solved', firstSolvedAt: iso(300), minutes: 5 }, commentCount: 0, attachmentCount: 0, comments: [], ...extra,
  fields: { status: 'SOLVED', query_type: 'dp_not_credited', member_id: 'player1', member_platform: 'PP96', amount: 50, ...extra.fields },
});
const change = (minutesAgo, before, after, actor = SORIN) => ({ type: 'field', at: iso(minutesAgo), actor, field: 'status', label: 'Status', before, after });
const HISTORY = [change(300, 'IN_PROGRESS', 'SOLVED'), { type: 'field', at: iso(350), actor: SORIN, field: 'assignee', before: null, after: SORIN }, change(400, 'OPEN', 'IN_PROGRESS'),
  { type: 'created', at: iso(599), actor: ALICE, fromStatus: null, toStatus: null }];
const row = (n, ids, extra = {}) => ({ record_id: `rec${n}`, created_time: NOW - 3_600_000, fields: { 'Ticket ID': ids, 'Chat ID': `CHAT${n}`, 'Thread ID': `THREAD${n}`, 'LiveChat Account': 'lc1', ...extra } });

let serial = 0;
function world(t, { tickets = [], cases = [], histories = {}, fail = () => null, headers = () => ({}), env: extra = {} } = {}) {
  const env = { LARK_APP_ID: `tt${++serial}`, LARK_APP_SECRET: 'fake', LARK_BASE_APP_TOKEN: `tt-base${serial}`, LARK_TABLE_CUSTOMER_APPROACHING: 'cases', QA_EXPORT_KEY: 'fake-export', QA_EXPORT_CREATED_TIME_FIELD: 'Created Time', TICKETS_API_KEY: 'fake-key', TICKETS_EXPORT_AS: 'qa@example.com', ...extra };
  initEnv(env); resetExportCache(); resetTicketRateLimit(); resetTicketReadCache();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetExportCache(); resetTicketRateLimit(); resetTicketReadCache(); });
  const calls = [];
  const state = { tickets, cases, fail, headers };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input)), path = url.pathname;
    if (url.hostname !== 'tickets.96ghq.com') {
      const ok = (data) => new Response(JSON.stringify({ code: 0, ...data }));
      if (path.includes('tenant_access_token')) return ok({ tenant_access_token: 'fake', expire: 3600 });
      if (path.endsWith('/fields')) return ok({ data: { items: ['Username', 'Ticket ID', 'Chat ID', 'Thread ID', 'LiveChat Account', 'Created Time'].map((name) => ({ field_name: name, type: name === 'Created Time' ? 1001 : 1 })) } });
      if (path.endsWith('/records/search')) return ok({ data: { items: state.cases, has_more: false } });
      throw Error(`unexpected ${path}`);
    }
    const method = options.method || 'GET', api = path.replace('/api/v1', '');
    assert.equal(method, 'GET', 'the export only reads');
    if (env.TICKETS_EXPORT_AS) assert.equal(url.searchParams.get('onBehalfOf'), 'qa@example.com');
    calls.push(api);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: state.headers(calls.length) });
    const refusal = state.fail(api, calls.length);
    if (refusal) return reply(refusal, { ok: false, error: 'no' });
    if (api === '/fields/choices') return reply(200, { ok: true, fields: [{ key: 'status', choices: [{ value: 'OPEN', label: 'Open' }, { value: 'IN_PROGRESS', label: 'PYM PROCESSING' }, { value: 'SOLVED', label: 'CS TEAM SOLVED' }] }] });
    if (api === '/departments') return reply(200, { ok: true, departments: [PYM, { ...RTN, name: 'Retention' }] });
    if (api === '/tickets') {
      assert.equal(url.searchParams.get('c'), 'raisedDept|is|9');
      const sorted = [...state.tickets].filter((item) => item.raisedByDepartment.id === 9).sort((a, b) => a.ref.localeCompare(b.ref));
      const size = Number(url.searchParams.get('pageSize')), page = Number(url.searchParams.get('page') || 1);
      return reply(200, { ok: true, total: sorted.length, pageCount: Math.max(1, Math.ceil(sorted.length / size)), tickets: sorted.slice((page - 1) * size, page * size) });
    }
    const [, , id, tail] = api.split('/');
    const found = state.tickets.find((item) => item.ref === id);
    if (!found) return reply(404, { ok: false, error: 'not found' });
    if (tail === 'history') {
      const pages = histories[id] || [HISTORY], n = Number(url.searchParams.get('cursor') || 0);
      return reply(200, { ok: true, ref: id, entries: pages[n], nextCursor: n + 1 < pages.length ? String(n + 1) : null });
    }
    return reply(200, { ok: true, ticket: found });
  };
  const read = async (query = {}) => {
    const res = await exportHandler({ httpMethod: 'GET', headers: { 'x-export-key': 'fake-export' }, env, queryStringParameters: { from: myt(NOW - DAY), to: myt(NOW + DAY), account: 'all', part: 'tickets', ...query } });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const all = async (query = {}) => {
    const items = []; let ticketsCursor = '', pages = 0, body;
    do { ({ body } = await read({ ...query, ...(ticketsCursor ? { ticketsCursor } : {}) })); items.push(...body.tickets); ticketsCursor = body.ticketsNext; } while (ticketsCursor && ++pages < 30);
    return { items, body, pages };
  };
  return { env, calls, state, read, all };
}

test('a ticket on a case that the clean-up deleted keeps its case; without an answer the list says it is incomplete', async (t) => {
  const w = world(t, { tickets: [ticket(1), ticket(2)], cases: [row(1, `${ref(1)} | 1001`)], env: { CLAIM_LOG_URL: 'https://claims.test', CLAIM_LOG_SECRET: 'fake-claim-secret' } });
  const lark = globalThis.fetch; let down = false, asked = [];
  globalThis.fetch = async (input, options) => {
    if (!String(input).startsWith('https://claims.test/cleanupcases')) return lark(input, options);
    asked.push(JSON.parse(options.body));
    return down ? new Response('{}', { status: 502 }) : new Response(JSON.stringify({ ok: true, rows: [{ record_id: 'recGone', created: NOW - 7_200_000, agent: 'Alice', chat: 'CHAT2', thread: 'THREAD2', account: 'lc1', ticket: `${ref(2)} | 1002` }], next: '' }));
  };
  const { items } = await w.all();
  assert.deepEqual(items.map((item) => [item.ref, item.caRecordId, item.chatId, item.threadId, item.account]), [[ref(1), 'rec1', 'CHAT1', 'THREAD1', 'lc1'], [ref(2), 'recGone', 'CHAT2', 'THREAD2', 'lc1']]);
  assert.deepEqual([asked[0].slim, asked[0].tickets], [true, true]);
  resetExportCache(); down = true; const { body } = await w.read(); assert.deepEqual([body.tickets, body.ticketsIncomplete], [null, true]);
});

test('a ticket on a case carries its times, status history, comment times and the case it belongs to', async (t) => {
  const comments = [
    { id: 1, author: { id: 40, name: 'Sorin' }, body: 'secret words', createdAt: iso(380), deleted: false, replies: [{ id: 2, author: { id: 12, name: '96 Alice' }, body: 'secret reply', createdAt: iso(370), deleted: false }] },
    { id: 3, author: null, body: 'auto', createdAt: iso(390), deleted: false }, { id: 4, author: { id: 40, name: 'Sorin' }, body: null, createdAt: iso(100), deleted: true },
  ];
  const w = world(t, { tickets: [ticket(1, { comments, fields: { attachment: [{ path: 'p/secret.png', originalName: 'slip.png' }] } })], cases: [row(1, `${ref(1)} | 1001`)] });
  const { body } = await w.read();
  assert.equal(body.ticketsIncomplete, false); assert.equal(body.ticketsNext, null); assert.equal(body.ticketsRetryAfter, null);
  assert.deepEqual(body.tickets, [{
    ref: ref(1), id: '1001', created_at: mytIso(iso(599)), created_by: '96 Alice', raised_by_department: 'RTN', department: 'PYM_MYR', category: 'DP NOT CREDITED', status: 'CS TEAM SOLVED', status_code: 'SOLVED',
    status_history: [
      { status: 'Open', status_code: 'OPEN', at: mytIso(iso(599)), by: '96 Alice' },
      { status: 'PYM PROCESSING', status_code: 'IN_PROGRESS', at: mytIso(iso(400)), by: 'Sorin' },
      { status: 'CS TEAM SOLVED', status_code: 'SOLVED', at: mytIso(iso(300)), by: 'Sorin' },
    ],
    comments: [
      { at: mytIso(iso(390)), author: null, author_type: 'system', is_internal: null },
      { at: mytIso(iso(380)), author: 'Sorin', author_type: 'department', is_internal: null },
      { at: mytIso(iso(370)), author: '96 Alice', author_type: 'rtn_agent', is_internal: null },
    ],
    solved_at: mytIso(iso(300)), dept_solved_at: null, cs_solved_at: mytIso(iso(300)), cs_to_follow_up_at: [], void_at: null, closed_reason: 'cs_solved', chatId: 'CHAT1', threadId: 'THREAD1', account: 'lc1', caRecordId: 'rec1',
    username: 'player1', brand: 'PP96', amount: 50, has_screenshot: true, complete: true,
  }], 'and nothing else');
});

// Each step is [status code, hour]; the last one is the current status.
const moments = (...steps) => ticketMoments(steps.map(([status_code, hour]) => ({ status_code, at: `h${hour}` })), steps.at(-1)[0]);
test('a department Solved and CS TEAM SOLVED are separate moments', () => {
  const none = { dept_solved_at: null, cs_solved_at: null, cs_to_follow_up_at: [], void_at: null, closed_reason: null };
  assert.deepEqual(moments(['OPEN', 0], ['IN_PROGRESS', 1], ['PYM_SOLVED', 2], ['SOLVED', 3]), { ...none, dept_solved_at: 'h2', cs_solved_at: 'h3', closed_reason: 'cs_solved' });
  assert.deepEqual(moments(['OPEN', 0], ['COMP_TEAM_SOLVED', 2]), { ...none, dept_solved_at: 'h2' }, 'still waiting for CS');
  assert.equal(moments(['OPEN', 0], ['RISK_SOLVED', 2]).dept_solved_at, 'h2', 'a future department');
  assert.deepEqual(moments(['OPEN', 0], ['SOLVED', 3]), { ...none, cs_solved_at: 'h3', closed_reason: 'cs_solved' }, 'CS closed it without a department Solved');
  assert.equal(moments(['OPEN', 0], ['SOLVED', 1], ['PYM_SOLVED', 2]).cs_solved_at, null, 'a CS Solved before the department does not count');
});

test('a ticket solved again keeps the first department Solved and the first CS Solved after it', () => {
  const twice = moments(['OPEN', 0], ['PYM_SOLVED', 1], ['IN_PROGRESS', 2], ['PYM_SOLVED', 3], ['SOLVED', 4], ['IN_PROGRESS', 5], ['SOLVED', 6]);
  assert.deepEqual([twice.dept_solved_at, twice.cs_solved_at, twice.closed_reason], ['h1', 'h4', 'cs_solved']);
  assert.equal(moments(['PYM_SOLVED', 1], ['SOLVED', 2], ['IN_PROGRESS', 3]).closed_reason, null, 'reopened');
});

test('each change to CS TO FOLLOW UP is listed; PYM TO FOLLOW UP is not', () => {
  assert.deepEqual(moments(['OPEN', 0], ['CS_TO_FOLLOW_UP', 1], ['CS_TO_FOLLOW_UP', 2], ['IN_PROGRESS', 3], ['PYM_TO_FOLLOW_UP', 4], ['CS_TO_FOLLOW_UP', 5]).cs_to_follow_up_at, ['h1', 'h5']);
});

test('a void ticket says when and why it closed; a reopened one is not closed', () => {
  const voided = moments(['OPEN', 0], ['X_VOID_TICKET', 2]);
  assert.deepEqual([voided.void_at, voided.closed_reason, voided.dept_solved_at, voided.cs_solved_at], ['h2', 'void', null, null]);
  const reopened = moments(['OPEN', 0], ['X_VOID_TICKET', 2], ['IN_PROGRESS', 3]);
  assert.deepEqual([reopened.void_at, reopened.closed_reason], ['h2', null]);
  assert.equal(moments(['X_VOID_TICKET', 2], ['OPEN', 3], ['X_VOID_TICKET', 4]).void_at, 'h4');
});

test('the export gives a department Solved its own time and leaves solved_at as it was', async (t) => {
  const history = [change(50, 'PYM_SOLVED', 'SOLVED'), change(300, 'IN_PROGRESS', 'PYM_SOLVED'), change(400, 'OPEN', 'IN_PROGRESS')];
  const w = world(t, { tickets: [ticket(1)], cases: [row(1, ref(1))], histories: { [ref(1)]: [history] } });
  const [item] = (await w.read()).body.tickets;
  assert.deepEqual([item.solved_at, item.dept_solved_at, item.cs_solved_at], [mytIso(iso(300)), mytIso(iso(300)), mytIso(iso(50))]);
  const unread = world(t, { tickets: [ticket(1)], cases: [row(1, ref(1))], fail: (api) => (api.endsWith('/history') ? 500 : null) });
  const [broken] = (await unread.read()).body.tickets;
  assert.deepEqual([broken.complete, broken.status_history, broken.dept_solved_at, broken.cs_to_follow_up_at, broken.closed_reason], [false, null, null, null, null], 'unreadable is null, not "none"');
});

test('times are Malaysia time with +08:00, whatever the ticket system sends', () => {
  assert.equal(mytIso('2026-12-11T17:30:00.000Z'), '2026-12-12T01:30:00+08:00');
  assert.equal(mytIso('nonsense'), null);
});

test('several tickets on one case are separate entries; a ticket without a chat is listed once, without a case', async (t) => {
  const w = world(t, { tickets: [ticket(1), ticket(2), ticket(3), ticket(4, { raisedByDepartment: PYM })], cases: [row(1, `${ref(1)} | 1001\n${ref(2)} | 1002`)] });
  const { items, body } = await w.all();
  assert.deepEqual(items.map((item) => [item.ref, item.caRecordId, item.chatId]), [[ref(1), 'rec1', 'CHAT1'], [ref(2), 'rec1', 'CHAT1'], [ref(3), null, null]]);
  assert.equal(items[2].has_screenshot, false);
  assert.equal(body.ticketsIncomplete, false);
});

test('a history of several pages is read to the end, oldest first', async (t) => {
  const w = world(t, { tickets: [ticket(1)], cases: [row(1, ref(1))], histories: { [ref(1)]: [[change(10, 'X_VOID_TICKET', 'SOLVED')], [change(20, 'SOLVED', 'X_VOID_TICKET'), change(30, 'OPEN', 'SOLVED')]] } });
  const [item] = (await w.read()).body.tickets;
  assert.deepEqual(item.status_history.map((step) => step.status_code), ['OPEN', 'SOLVED', 'X_VOID_TICKET', 'SOLVED']);
  assert.deepEqual(item.status_history.map((step) => step.at), [...item.status_history.map((step) => step.at)].sort());
  const endless = world(t, { tickets: [ticket(1)], cases: [row(1, ref(1))], histories: { [ref(1)]: Array.from({ length: 9 }, (_, n) => [change(10 + n, 'OPEN', 'SOLVED')]) } });
  const { body } = await endless.read();
  assert.equal(body.ticketsIncomplete, true); assert.equal(body.tickets[0].complete, false);
});

test('paging returns every ticket once, across cases and tickets without a chat', async (t) => {
  const w = world(t, { tickets: Array.from({ length: 12 }, (_, n) => ticket(n + 1)), cases: [row(1, ref(3)), row(2, ref(7)), row(3, ref(9))] });
  const { items, pages } = await w.all({ limit: '5' });
  assert.deepEqual(items.map((item) => item.ref), [3, 7, 9, 1, 2, 4, 5, 6, 8, 10, 11, 12].map(ref));
  assert.ok(pages >= 2);
  assert.equal((await w.read({ ticketsCursor: 'nonsense' })).status, 400);
});

test('the account filter keeps the other account\'s tickets out, and never shows them as having no chat', async (t) => {
  const w = world(t, { tickets: [ticket(1), ticket(2), ticket(3)], cases: [row(1, ref(1)), row(2, ref(2), { 'LiveChat Account': 'lc2' })] });
  assert.deepEqual((await w.all({ account: 'lc1' })).items.map((item) => [item.ref, item.account]), [[ref(1), 'lc1'], [ref(3), null]]);
  assert.deepEqual((await w.all({ account: 'lc2' })).items.map((item) => [item.ref, item.account]), [[ref(2), 'lc2'], [ref(3), null]]);
});

test('a ticket whose case is outside the range still says which chat and case it came from', async (t) => {
  const w = world(t, { tickets: [ticket(1, { fields: { remarks: 'hello\n\nChat: https://my.livechatinc.com/chats/OLD/THR\nCA record: recOLD\n\nImages:\nhttps://x.test/i.png' } })] });
  const [item] = (await w.read()).body.tickets;
  assert.deepEqual([item.chatId, item.threadId, item.account, item.caRecordId, item.has_screenshot], ['OLD', 'THR', null, 'recOLD', true]);
});

test('a ticket that cannot be read stays in the list and raises the incomplete flag', async (t) => {
  const w = world(t, { tickets: [ticket(1), ticket(2)], cases: [row(1, `${ref(1)} | 1001`), row(2, `${ref(8)} | 1008`)], fail: (api) => (api === `/tickets/${ref(1)}/history` ? 500 : null) });
  const { items, body } = await w.all();
  assert.deepEqual(items.map((item) => [item.ref, item.id, item.complete, item.status_history === null]), [[ref(1), '1001', false, true], [ref(8), '1008', false, true], [ref(2), '1002', true, false]]);
  assert.ok(items[0].created_at && items[0].created_by, 'what could be read is kept');
  assert.equal(body.ticketsIncomplete, true);
  w.state.fail = () => null;
  assert.equal((await w.read()).body.tickets[0].complete, true, 'a failed read is not remembered');
});

test('never a silent empty list: not configured, refused, cases unreadable or list down', async (t) => {
  for (const [options, says] of [
    [{ env: { TICKETS_API_KEY: '' } }, /not configured/], [{ fail: () => 400, env: { TICKETS_EXPORT_AS: '' } }, /set TICKETS_EXPORT_AS/], [{ fail: () => 403 }, /check TICKETS_EXPORT_AS/],
    [{ fail: (api) => (api === '/tickets' ? 500 : null) }, /./], [{ env: { QA_EXPORT_CREATED_TIME_FIELD: '' } }, /Cases/],
  ]) {
    const { body } = await world(t, { tickets: [ticket(1)], ...options }).read();
    assert.equal(body.tickets, null); assert.equal(body.ticketsIncomplete, true); assert.match(body.warnings.join(' '), says);
    assert.ok(!JSON.stringify(body).includes('@'), 'no email in the answer');
  }
  const noDepartment = (await world(t, { tickets: [ticket(1)], cases: [row(1, ref(1))], fail: (api) => (api === '/departments' ? 500 : null) }).read()).body;
  assert.equal(noDepartment.tickets.length, 1); assert.equal(noDepartment.ticketsIncomplete, true);
});

test('busy ticket system: the page stops, says how long to wait, and the next one carries on without a gap', async (t) => {
  const w = world(t, { tickets: Array.from({ length: 10 }, (_, n) => ticket(n + 1)), cases: [row(1, Array.from({ length: 10 }, (_, n) => ref(n + 1)).join('\n'))], fail: (api) => (api === `/tickets/${ref(6)}` ? 429 : null), headers: () => ({ 'Retry-After': '7' }) });
  const first = (await w.read()).body;
  assert.deepEqual(first.tickets.map((item) => item.ref), [1, 2, 3, 4, 5].map(ref));
  assert.equal(first.ticketsIncomplete, false); assert.equal(first.ticketsRetryAfter, 7); assert.ok(first.ticketsNext);
  const before = w.calls.length;
  const waiting = (await w.read({ ticketsCursor: first.ticketsNext })).body;
  assert.deepEqual([waiting.tickets, waiting.ticketsNext], [[], first.ticketsNext]); assert.ok(waiting.ticketsRetryAfter > 0);
  assert.equal(w.calls.length, before, 'no call while the ticket system asked for a pause');
  w.state.fail = () => null; resetTicketRateLimit();
  const rest = (await w.read({ ticketsCursor: first.ticketsNext })).body;
  assert.deepEqual(rest.tickets.map((item) => item.ref), [6, 7, 8, 9, 10].map(ref));
});

test('agents keep half of the shared limit', async (t) => {
  const w = world(t, { tickets: Array.from({ length: 30 }, (_, n) => ticket(n + 1)), headers: (n) => ({ 'X-Rate-Limit': '100', 'X-Rate-Limit-Remaining': String(100 - n * 4) }) });
  const { body } = await w.read();
  assert.ok(w.calls.length <= 20, `${w.calls.length} calls`);
  assert.ok(body.ticketsRetryAfter > 0 && body.ticketsNext && body.tickets.length < 20);
  const quiet = world(t, { tickets: Array.from({ length: 30 }, (_, n) => ticket(n + 1)) });
  await quiet.read(); await quiet.read();
  assert.ok(quiet.calls.length <= 60, 'at most 20 tickets a page, and at most 60 calls a minute without those headers');
});

test('a ticket is read once while the export pages', async (t) => {
  const w = world(t, { tickets: [ticket(1), ticket(2)], cases: [row(1, ref(1))] });
  await w.read({ limit: '1' }); await w.read({ limit: '2' }); await w.read({ limit: '3' });
  assert.equal(w.calls.filter((api) => api === `/tickets/${ref(1)}`).length, 1);
});

test('no comment text, file, remark, date of birth, player name, email or token leaves the export', async (t) => {
  const secret = ticket(1, { fields: { remarks: 'SECRET-remark', dob: 'SECRET-dob', player_name: 'SECRET-name', notes: 'SECRET-notes', agentToken: 'SECRET-token', attachment: [{ path: 'SECRET-path', originalName: 'SECRET.png' }] }, comments: [{ id: 1, author: { ...ALICE }, body: 'SECRET-body', createdAt: iso(50), attachments: [{ path: 'SECRET-img' }], mentions: [{ name: 'SECRET-mention' }] }] });
  const w = world(t, { tickets: [secret], cases: [row(1, ref(1), { Username: 'SECRET-user', 'DOB': 'SECRET-dob2' })], histories: { [ref(1)]: [[{ type: 'field', at: iso(5), actor: ALICE, field: 'remarks', before: 'SECRET-old', after: 'SECRET-new' }, { type: 'created', at: iso(9), actor: ALICE, note: 'SECRET-note' }]] } });
  for (const part of ['tickets', 'all']) {
    const { body } = await w.read({ part });
    assert.equal(body.tickets.length, 1);
    assert.ok(!/SECRET|@|fake-key/.test(JSON.stringify(body.tickets)));
  }
});

test('training tickets stay out; the cases still come when the ticket system is down', async (t) => {
  const w = world(t, { tickets: [ticket(1, { fields: { member_id: 'EdwinTest' } }), ticket(2)], cases: [{ ...row(1, ref(2)), record_id: 'rectrainingcase1' }] });
  const { items } = await w.all();
  assert.deepEqual(items.map((item) => [item.ref, item.caRecordId]), [[ref(2), null]]);
  const down = world(t, { cases: [row(1, ref(1))], fail: () => 500 });
  const { status, body } = await down.read({ part: 'all' });
  assert.equal(status, 200); assert.equal(body.rows.length, 1); assert.equal(body.ticketsIncomplete, true);
});
