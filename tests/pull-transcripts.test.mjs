import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { basicValue, createLiveChat, csvLine, daysBetween, klTime, messageRows, pullDay, run } from '../scripts/pull-transcripts.mjs';

const users = [{ id: 'cust-1', name: 'Abang Zimito', type: 'customer', email: 'z@example.com' }, { id: 'alice@x.com', name: '96 Alice', type: 'agent' }];
const msg = (author, text, at, extra = {}) => ({ type: 'message', author_id: author, text, created_at: at, visibility: 'all', ...extra });
const archived = (id, events) => ({ id: 'CHAT-' + id, users, thread: { id, created_at: '2026-12-18T16:30:00.000000Z', access: { group_ids: [7] }, tags: ['vip'], events } });

// A fake LiveChat: no network. `pages` answers list_archives, `chats` answers get_chat.
function fakeLiveChat({ pages, chats = {}, fail = [] }) {
  const calls = [];
  const fetcher = async (url, options) => {
    const name = String(url).split('/').pop();
    const body = JSON.parse(options.body);
    calls.push({ name, body, auth: options.headers.Authorization });
    const failure = fail.shift();
    if (failure) return { ok: false, status: failure, headers: { get: () => null }, json: async () => ({ error: { message: 'slow down' } }) };
    if (name === 'list_archives') return { ok: true, status: 200, json: async () => pages(body) };
    if (name === 'get_chat') return chats[body.thread_id] ? { ok: true, status: 200, json: async () => chats[body.thread_id] } : { ok: false, status: 404, json: async () => ({ error: { message: 'Chat not found' } }) };
    throw new Error('unexpected ' + url);
  };
  return { calls, fetcher };
}
const noSleep = async () => {};

test('days are Kuala Lumpur days with the last one included; times are shown in Kuala Lumpur time', () => {
  assert.deepEqual(daysBetween('2026-12-30', '2027-01-01'), ['2026-12-30', '2026-12-31', '2027-01-01']);
  assert.equal(klTime(Date.parse('2026-12-18T16:30:00Z')), '2026-12-19 00:30:00');
});

test('the key is sent as LiveChat wants it: an accountId:token pair is encoded, an encoded key is left alone', () => {
  assert.equal(basicValue('acc:tok'), Buffer.from('acc:tok').toString('base64'));
  assert.equal(basicValue(' YWNjOnRvaw== '), 'YWNjOnRvaw==');
});

test('a day is read page by page for exactly that Kuala Lumpur day; a chat listed without messages is read on its own', async () => {
  const bare = { id: 'CHAT-T3', users, thread: { id: 'T3', created_at: '2026-12-19T01:00:00.000000Z', active: false } };
  const lc = fakeLiveChat({
    pages: (body) => (body.page_id ? { chats: [archived('T2', [msg('cust-1', 'second', '2026-12-19T02:00:00Z')]), bare, archived('T1', [])] } : { chats: [archived('T1', [msg('cust-1', 'hi', '2026-12-18T16:30:05Z')])], next_page_id: 'P2' }),
    chats: { T3: { id: 'CHAT-T3', users, thread: { id: 'T3', created_at: '2026-12-19T01:00:00.000000Z', events: [msg('alice@x.com', 'from get_chat', '2026-12-19T01:00:01Z')] } } },
  });
  const action = createLiveChat({ key: 'acc:tok', fetcher: lc.fetcher, sleep: noSleep });
  const { threads, refetched, missing } = await pullDay({ action, license: 'lc1', day: '2026-12-19' });
  assert.deepEqual(lc.calls.map((c) => c.name), ['list_archives', 'list_archives', 'get_chat']);
  assert.deepEqual(lc.calls[0].body, { filters: { from: '2026-12-18T16:00:00.000000+00:00', to: '2026-12-19T15:59:59.999000+00:00' }, limit: 100, sort_order: 'asc' });
  assert.deepEqual(lc.calls[1].body, { page_id: 'P2' });
  assert.ok(lc.calls.every((c) => c.auth === 'Basic ' + Buffer.from('acc:tok').toString('base64')));
  assert.deepEqual(threads.map((t) => [t.threadId, t.events.map((e) => e.text).join()]), [['T1', 'hi'], ['T2', 'second'], ['T3', 'from get_chat']], 'T1 is kept once');
  assert.deepEqual([refetched, missing], [1, 0]);
  assert.deepEqual([threads[0].license, threads[0].chatId, threads[0].groupIds, threads[0].tags], ['lc1', 'CHAT-T1', [7], ['vip']]);
});

test('a chat whose messages cannot be read is kept and counted as missing; a refused key stops the run', async () => {
  const bare = { id: 'CHAT-T9', users, thread: { id: 'T9', created_at: '2026-12-19T01:00:00.000000Z' } };
  const lc = fakeLiveChat({ pages: () => ({ chats: [bare] }) });
  const lines = [];
  const result = await pullDay({ action: createLiveChat({ key: 'k', fetcher: lc.fetcher, sleep: noSleep }), license: 'lc2', day: '2026-12-19', log: (line) => lines.push(line) });
  assert.deepEqual([result.threads.length, result.threads[0].events.length, result.missing], [1, 0, 1]);
  assert.match(lines[0], /CHAT-T9/);
  const refused = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Invalid access token' } }) });
  await assert.rejects(pullDay({ action: createLiveChat({ key: 'k', fetcher: refused, sleep: noSleep }), license: 'lc1', day: '2026-12-19' }), /Invalid access token/);
});

test('a busy LiveChat (429 or 5xx) is asked again after a wait; a bad request is not', async () => {
  const waits = [];
  const lc = fakeLiveChat({ pages: () => ({ chats: [] }), fail: [429, 503] });
  const action = createLiveChat({ key: 'k', fetcher: lc.fetcher, sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(await action('list_archives', {}), { chats: [] });
  assert.deepEqual([lc.calls.length, waits], [3, [2000, 5000]]);
  const bad = fakeLiveChat({ pages: () => ({}), fail: [400] });
  await assert.rejects(createLiveChat({ key: 'k', fetcher: bad.fetcher, sleep: noSleep })('list_archives', {}), /slow down/);
  assert.equal(bad.calls.length, 1);
});

test('rows: one per event with who wrote it; files, forms and system lines are readable; formula-like text is defused', () => {
  const record = { license: 'lc1', chatId: 'C1', threadId: 'T1', createdAt: '2026-12-18T16:30:00Z', users, events: [
    msg('cust-1', '=HYPERLINK("http://x")', '2026-12-18T16:30:05Z'),
    msg('alice@x.com', 'internal, "note"\nline two', '2026-12-18T16:31:00Z', { visibility: 'agents' }),
    { type: 'file', author_id: 'cust-1', name: 'slip.png', url: 'https://cdn.example/slip.png', created_at: '2026-12-18T16:32:00Z' },
    { type: 'system_message', text: 'Chat archived', system_message_type: 'archived', created_at: '2026-12-18T16:40:00Z' },
    { type: 'filled_form', author_id: 'cust-1', fields: [{ label: 'Name', answer: 'Zimito' }, { label: 'Brand', answer: { label: 'PP' } }], created_at: '2026-12-18T16:29:00Z' },
  ] };
  const rows = messageRows(record);
  assert.deepEqual(rows[0], ['lc1', 'C1', 'T1', '2026-12-19 00:30:00', '2026-12-19 00:30:05', 'customer', 'Abang Zimito', 'cust-1', 'message', 'all', '=HYPERLINK("http://x")']);
  assert.deepEqual(rows.map((row) => [row[5], row[9], row[10]]).slice(1), [
    ['agent', 'agents', 'internal, "note"\nline two'], ['customer', '', '[file] slip.png https://cdn.example/slip.png'], ['system', '', 'Chat archived'], ['customer', '', 'Name: Zimito | Brand: PP'],
  ]);
  assert.equal(csvLine(['a', rows[0][10], rows[1][10], '-1+1']), 'a,"\'=HYPERLINK(""http://x"")","internal, ""note""\nline two",\'-1+1\r\n');
});

test('a run writes one file per day and license plus one CSV per license; a second run reads only the days that are missing', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'pull-transcripts-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const dayOf = (body) => body.filters.from.slice(0, 10);
  const lc = fakeLiveChat({ pages: (body) => ({ chats: [archived(`T-${dayOf(body)}`, [msg('cust-1', 'hello', '2026-12-19T02:00:00Z'), msg('alice@x.com', 'hi', '2026-12-19T02:00:09Z')]), archived('T-BOTH', [msg('cust-1', 'listed on both days', '2026-12-19T03:00:00Z')])] }) });
  const lines = [];
  const options = { accounts: ['lc1', 'lc2'], keys: { lc1: 'a:1', lc2: 'b:2' }, outDir, fetcher: lc.fetcher, sleep: noSleep, log: (line) => lines.push(line) };
  const first = await run({ ...options, from: '2026-12-19', to: '2026-12-20' });
  assert.equal(lc.calls.length, 4, 'two days for each license');
  assert.deepEqual([...new Set(lc.calls.map((c) => c.auth))], ['Basic ' + Buffer.from('a:1').toString('base64'), 'Basic ' + Buffer.from('b:2').toString('base64')]);
  assert.deepEqual((await readdir(join(outDir, 'lc1'))).sort(), ['2026-12-19.jsonl', '2026-12-20.jsonl']);
  assert.deepEqual([first.lc1.chats, first.lc1.messages, first.lc2.chats], [3, 5, 3], 'the chat listed on both days is written once');
  const csv = await readFile(first.lc1.csvPath, 'utf8');
  assert.ok(csv.startsWith('\ufefflicense,chat_id,thread_id,chat_started_kl,time_kl,author_type,author_name,author_id,event_type,visibility,text\r\n'));
  assert.equal(csv.trim().split('\r\n').length, 6);
  assert.ok(!lines.join('\n').includes('a:1') && !lines.join('\n').includes(Buffer.from('a:1').toString('base64')), 'the key is never printed');

  const second = await run({ ...options, from: '2026-12-19', to: '2026-12-21' });
  assert.equal(lc.calls.length, 6, 'only 21 December is read, once per license');
  assert.deepEqual([second.lc1.keptDays, second.lc1.pulledDays, second.lc1.chats], [2, 1, 4]);
});

test('a run refuses a missing key, an unknown license and a backwards date range before reading anything', async () => {
  const lc = fakeLiveChat({ pages: () => ({ chats: [] }) });
  const base = { outDir: join(tmpdir(), 'pull-transcripts-unused'), fetcher: lc.fetcher, sleep: noSleep, log: () => {} };
  await assert.rejects(run({ ...base, from: '2026-12-19', to: '2026-12-19', accounts: ['lc2'], keys: { lc1: 'a:1' } }), /LIVECHAT_PAT_2/);
  await assert.rejects(run({ ...base, from: '2026-12-19', to: '2026-12-19', accounts: ['lc3'], keys: {} }), /lc1 or lc2/);
  await assert.rejects(run({ ...base, from: '2026-12-20', to: '2026-12-19', keys: { lc1: 'a:1', lc2: 'b:2' } }), /not earlier/);
  assert.equal(lc.calls.length, 0);
});
