// Blast with 20,000 rows. Fakes only: no LiveChat, no server, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { fakeIndexedDB, FakeKeyRange } from './helpers/fake-indexeddb.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const adapter = read('../blast/web-adapter.js');
const popup = read('../blast/popup.js');
const QUEUE = 'ca-livechat-engagement:queue:lc2';
const CHROME_LIMIT = 5_239_000; // characters, measured in Chrome 159

function tabStorage() {
  const m = new Map();
  let used = 0;
  const size = (k) => (m.has(k) ? k.length + m.get(k).length : 0);
  return {
    getItem: (k) => m.get(k) ?? null,
    removeItem: (k) => { used -= size(k); m.delete(k); },
    setItem(k, value) {
      const v = String(value);
      const next = used - size(k) + k.length + v.length;
      if (next > CHROME_LIMIT) throw Object.assign(new Error('exceeded the quota'), { name: 'QuotaExceededError' });
      used = next; m.set(k, v);
    },
  };
}

// One LiveChat and one browser. page() opens the widget in it; page() again after close() is a reload.
function world({ answer = () => undefined } = {}) {
  const session = tabStorage(), local = tabStorage(), db = fakeIndexedDB();
  const chats = new Map();
  const w = { session, local, db, chats, sent: 0, unsaved: 0, statusCalls: 0, historyCalls: 0, history: [], texts: new Map(), token: 'login-1' };
  w.login = (token, ms = 9e9) => { session.setItem('ca-livechat-agent-token:lc2', token); session.setItem('ca-livechat-agent-token-expiry:lc2', String(Date.now() + ms)); };
  w.login('login-1');
  session.setItem('ca-livechat-agent-account-id:lc2', 'agent');
  w.open = () => [...chats.values()].filter((chat) => chat.active).length;
  w.twice = () => [...w.texts.values()].filter((n) => n > 1).length;
  w.page = () => {
    const events = {}, messages = [], waiting = [];
    let clock = Date.now(), closed = false;
    const browser = {
      location: { origin: 'https://widget.test', pathname: '/blast/', search: '?account=lc2' }, sessionStorage: session, localStorage: local,
      document: { getElementById: () => null }, addEventListener: (name, fn) => { events[name] = fn; }, indexedDB: db, IDBKeyRange: FakeKeyRange,
      URL, URLSearchParams, Response, FormData, File, AbortSignal, atob, crypto: webcrypto,
      Date: class extends Date { static now() { clock += 350; return clock; } }, setTimeout: (fn) => setImmediate(fn), clearTimeout() {},
      async fetch(url, init = {}) {
        if (closed) return new Promise(() => {});
        if (url === '/livechat-oauth-config') return Response.json({});
        const body = JSON.parse(init.body || '{}');
        const name = String(url).split('/').pop();
        if (url === '/blast-audit') { w.historyCalls += 1; const reply = answer(name, body, w, page); if (reply) return reply; w.history.push(...body.lines); return Response.json({ ok: true }); }
        const id = body.realChatId || body.chat_id || body.chat?.id || body.id;
        const chat = chats.get(id) || { active: false, events: [] };
        chats.set(id, chat);
        if (url === '/livechat-chat-status') { w.statusCalls += 1; return answer(name, body, w, page) || Response.json({ ok: true, chatId: id, isActive: chat.active, accountKey: 'lc2', raw: { users: [{ id: 'agent' }] } }); }
        if (name === 'send_event') {
          // The rule: whatever goes out has already been stored as "on its way".
          const [run] = db.rows('runs').slice(-1);
          const row = db.stores.get('rows').get(JSON.stringify([run?.[0], Number(id.slice(1))]))?.[1];
          if (!Object.values(row?.events || {}).some((entry) => entry.id === body.event.custom_id && entry.dispatched)) w.unsaved += 1;
        }
        const reply = answer(name, body, w, page);
        if (reply) return reply;
        if (name === 'resume_chat') chat.active = true;
        if (name === 'deactivate_chat') chat.active = false;
        if (name === 'send_event') { w.deliver(id, body.event); }
        return Response.json(name === 'get_chat' ? { thread: { active: chat.active, events: chat.events } } : {});
      },
    };
    browser.window = browser; browser.parent = browser;
    vm.runInContext(adapter, vm.createContext(browser));
    browser.chrome.runtime.onMessage.addListener((event) => {
      messages.push(event);
      waiting.filter(({ type }) => type === event.type).forEach((item) => { waiting.splice(waiting.indexOf(item), 1); item.resolve(event); });
    });
    const page = {
      messages, send: (message) => browser.chrome.runtime.sendMessage(message), restore: () => browser.__blastRestoreQueue(),
      until: (type) => new Promise((resolve) => waiting.push({ type, resolve })),
      close() { events.pagehide(); closed = true; },
    };
    return page;
  };
  w.deliver = (id, event) => { w.sent += 1; chats.get(id).events.push(event); const key = `${id}|${event.text}`; w.texts.set(key, (w.texts.get(key) || 0) + 1); };
  return w;
}
const jobs = (count, texts = 1) => Array.from({ length: count }, (_, i) => ({
  queueIndex: i, url: `https://my.livechatinc.com/chats/C${i}/T${i}`, imageUrl: '', imageDataUrl: null, imageFileName: 'image.png',
  messages: Array.from({ length: texts }, (_, j) => `Row ${i} message ${j} `.padEnd(150, 'x')),
}));
const start = (page, list, concurrency = 5) => page.send({ type: 'START', concurrency, delay: 0, jobs: list });
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const failures = (w) => JSON.parse(w.local.getItem('ca-livechat-engagement:local') || '{}').failureLog || [];
function assertAllOnce(w, count, texts = 1) {
  assert.equal(w.twice(), 0, 'nothing twice');
  assert.equal(w.unsaved, 0, 'every message was stored as "on its way" before it went out');
  assert.equal(w.sent, count * texts, 'every message arrived');
  assert.equal(w.open(), 0, 'every chat is closed again');
}

test('20,000 rows with three messages each, the widget reloaded in the middle: every message arrives once, within the storage of Chrome', async () => {
  const ROWS = 20_000;
  let first;
  const w = world({ answer: (name) => { if (name === 'send_event' && w.sent === 30_000 && first) { const page = first; first = null; page.close(); w.closedNow(); return new Promise(() => {}); } } });
  const closed = new Promise((resolve) => { w.closedNow = resolve; });
  const page = first = w.page();
  start(page, jobs(ROWS, 3));
  await closed;
  assert.ok(w.session.getItem(QUEUE).length < 300, 'the tab only remembers which queue is its own');
  const next = w.page();
  const done = next.until('DONE');
  next.restore();
  const { stopped, counts } = await done;
  assert.equal(stopped, false);
  assert.equal(w.twice(), 0, 'nothing twice');
  assert.equal(w.unsaved, 0);
  assert.equal(w.open(), 0, 'every chat is closed again');
  // The one message that was on its way when the page closed was never answered: it is reported, not sent again.
  assert.equal(failures(w).length, 1);
  assert.match(failures(w)[0].reason, /could not be confirmed/);
  assert.deepEqual({ ...counts }, { sent: ROWS - 1, skipped: 0, failed: 1 });
  assert.ok(w.sent >= ROWS * 3 - 3 && w.sent < ROWS * 3);
  assert.equal(w.session.getItem(QUEUE), null);
  await settle();
  assert.deepEqual(['runs', 'rows', 'history'].map((name) => w.db.rows(name).length), [0, 0, 0], 'nothing is left in the browser');
  // 200,000 lines, 1,000 in a save. The clock of this test runs fast, so the 10-minute limit adds some saves.
  assert.ok(w.historyCalls >= 200 && w.historyCalls <= 400, `${w.historyCalls} history saves for the whole run (Cloudflare's free plan: 1,000 a day)`);
  assert.equal(new Set(w.history.map((line) => line.chatId)).size, ROWS, 'every chat is in the history');
});

test('storage full in the middle: the run pauses, closes its chats, sends nothing it could not store, and Resume finishes it', async () => {
  const w = world();
  const page = w.page();
  const paused = page.until('PAUSED');
  w.db.failWrites = (names) => w.sent >= 100 && names.includes('rows');
  start(page, jobs(300, 3));
  assert.match((await paused).text, /could not save the progress, so nothing more is sent/);
  await settle();
  const atPause = w.sent;
  assert.ok(atPause < 110);
  assert.equal(w.open(), 0, 'no customer chat stays open');
  await settle();
  assert.equal(w.sent, atPause, 'really paused');
  assert.equal(failures(w).length, 0, 'and no chat is written off');
  w.db.failWrites = () => false;
  const done = page.until('DONE');
  page.send({ type: 'RESUME' });
  assert.equal((await done).counts.sent, 300);
  assertAllOnce(w, 300, 3);
});

test('storage full, then the widget is reloaded: still nothing twice', async () => {
  const w = world();
  const page = w.page();
  const paused = page.until('PAUSED');
  w.db.failWrites = (names) => w.sent >= 100 && names.includes('rows');
  start(page, jobs(200, 2));
  await paused; await settle();
  page.close();
  w.db.failWrites = () => false;
  const next = w.page();
  const done = next.until('DONE');
  next.restore(); next.send({ type: 'RESUME' });
  const { counts } = await done;
  assert.equal(w.twice(), 0);
  assert.equal(w.open(), 0);
  assert.equal(counts.sent + counts.failed, 200);
  assert.ok(counts.failed <= 5, 'only what was on its way at that moment is reported for a check by hand');
});

test('the list itself cannot be stored: nothing is sent', async () => {
  const w = world();
  w.db.failWrites = () => true;
  const page = w.page();
  const done = page.until('DONE');
  start(page, jobs(50));
  assert.equal((await done).stopped, true);
  assert.equal(w.sent + w.statusCalls, 0);
  assert.equal(w.session.getItem(QUEUE), null);
  assert.ok(page.messages.some((event) => event.type === 'ERROR' && /Nothing was sent/.test(event.text)));
});

for (const how of ['its time is over', 'LiveChat refuses it']) {
  test(`the login ends in the middle (${how}): the run waits, no row is lost, and it goes on after a new login`, async () => {
    const w = world({ answer: (name, body) => {
      if (w.sent < 100 || w.back) return undefined;
      if (how === 'its time is over') { w.login('login-1', -1000); return undefined; }
      return ['livechat-chat-status', 'blast-audit'].includes(name) ? undefined : Response.json({ error: { type: 'authentication', message: 'Invalid access token' } }, { status: 401 });
    } });
    const page = w.page();
    const paused = page.until('PAUSED');
    start(page, jobs(300, 2));
    assert.match((await paused).text, /login has ended/);
    await settle();
    assert.ok(w.open() <= 5, 'at most the chats that were being worked on');
    assert.equal(failures(w).length, 0);
    w.back = true; w.login('login-2');
    const done = page.until('DONE');
    page.send({ type: 'RESUME' });
    assert.equal((await done).counts.sent, 300);
    assertAllOnce(w, 300, 2);
  });
}

test('a message that arrived but whose answer got lost, just as the login ends: recognised after Resume, not sent again', async () => {
  let state = '';
  const w = world({ answer: (name, body) => {
    if (name === 'send_event' && !state) { state = 'lost'; w.deliver(body.chat_id, body.event); throw new TypeError('Failed to fetch'); }
    if (state === 'lost' && name === 'get_chat') { state = 'refused'; return Response.json({ error: { type: 'authentication', message: 'Invalid access token' } }, { status: 401 }); }
  } });
  const page = w.page();
  const paused = page.until('PAUSED');
  start(page, jobs(3), 1);
  await paused;
  w.login('login-2');
  const done = page.until('DONE');
  page.send({ type: 'RESUME' });
  await done;
  assertAllOnce(w, 3);
});

for (const [how, reply] of [
  ['no connection', () => { throw new TypeError('Failed to fetch'); }],
  ['Cloudflare daily limit page', () => new Response('error code: 1027', { status: 429 })],
  ['LiveChat request limit', () => Response.json({ ok: true, isActive: null, limited: true, error: 'LiveChat is limiting requests just now.' })],
]) {
  test(`the server does not answer (${how}): the run waits and then pauses, it does not use up the list`, async () => {
    const w = world({ answer: (name) => (name === 'livechat-chat-status' && w.sent >= 20 && !w.back ? reply() : undefined) });
    const page = w.page();
    const paused = page.until('PAUSED');
    start(page, jobs(60));
    assert.match((await paused).text, /did not answer/);
    await settle();
    assert.equal(failures(w).length, 0);
    assert.ok(w.statusCalls <= 25 + 5 * 10, 'each of the five asks ten times at most');
    w.back = true;
    const done = page.until('DONE');
    page.send({ type: 'RESUME' });
    await done;
    assertAllOnce(w, 60);
  });
}

test('Stop while it waits for a login closes nothing it cannot, Stop with a login closes the chats it had opened', async () => {
  const w = world({ answer: (name) => (name === 'send_event' && !w.back ? Response.json({ error: { type: 'authentication', message: 'no' } }, { status: 401 }) : undefined) });
  const page = w.page();
  const paused = page.until('PAUSED');
  start(page, jobs(20));
  await paused; await settle();
  assert.ok(w.open() > 0);
  w.back = true; w.login('login-2');
  page.send({ type: 'STOP' });
  await settle();
  assert.equal(w.open(), 0);
  assert.equal(w.sent, 0);
  assert.equal(w.session.getItem(QUEUE), null);
});

test('a queue that was running in the old version goes on after the update, with its progress', async () => {
  const w = world();
  const list = jobs(20);
  const event = (id) => ({ 'message:0': { id, done: true, dispatched: true } });
  const progress = {};
  for (let i = 0; i < 8; i += 1) progress[i] = { events: event(`old-${i}`), chatId: `C${i}`, resumed: false, delivered: true, deliveryFinished: true, done: true };
  // Row 8 had sent its message but not closed the chat; row 9 was on its way and did arrive.
  progress[8] = { events: event('old-8'), chatId: 'C8', resumed: true, delivered: true };
  progress[9] = { events: { 'message:0': { id: 'old-9', done: false, dispatched: true } }, chatId: 'C9', resumed: true };
  w.chats.set('C8', { active: true, events: [] });
  w.chats.set('C9', { active: true, events: [{ custom_id: 'old-9' }] });
  w.session.setItem(QUEUE, JSON.stringify({ id: 'old-run', jobs: list, delay: 0, concurrency: 5, progress, paused: false }));
  w.session.setItem('ca-livechat-engagement:queue-images:lc2', '{}');
  const page = w.page();
  const done = page.until('DONE');
  page.restore();
  assert.deepEqual({ ...(await done).counts }, { sent: 20, skipped: 0, failed: 0 });
  assertAllOnce(w, 10);
  assert.equal(w.session.getItem('ca-livechat-engagement:queue-images:lc2'), null);
});

test('one message for everyone is stored once, not 20,000 times', async () => {
  const w = world();
  const page = w.page();
  const messages = ['The same text for every chat'];
  start(page, jobs(50).map((job) => ({ ...job, messages })));
  await page.until('DONE');
  assert.equal(JSON.stringify(w.db.puts[0]).split(messages[0]).length - 1, 1);
  assert.equal(w.sent, 50);
});

test('what a closed tab left behind goes after a week, a running queue stays', async () => {
  const w = world();
  const page = w.page();
  start(page, jobs(2)); await page.until('DONE'); await settle();
  const old = `${Date.now() - 8 * 86400000}-old`, recent = `${Date.now() - 86400000}-other-tab`;
  for (const id of [old, recent]) { w.db.stores.get('runs').set(JSON.stringify(id), [id, { jobs: [] }]); w.db.stores.get('rows').set(JSON.stringify([id, 0]), [[id, 0], {}]); }
  start(page, jobs(2)); await page.until('DONE'); await settle();
  assert.deepEqual(w.db.rows('runs').map(([id]) => id), [recent]);
  assert.deepEqual(w.db.rows('rows').map(([key]) => key[0]), [recent]);
});

test('history that cannot be saved is kept through a reload and sent later', async () => {
  const w = world({ answer: (name) => (name === 'blast-audit' && !w.back ? Response.json({ ok: false }, { status: 503 }) : undefined) });
  const page = w.page();
  start(page, jobs(400));
  while (w.sent < 200) await new Promise((resolve) => setImmediate(resolve));
  page.send({ type: 'PAUSE' }); await settle();
  assert.equal(w.history.length, 0);
  page.close();
  w.back = true;
  const next = w.page();
  const done = next.until('DONE');
  next.restore(); next.send({ type: 'RESUME' });
  await done;
  assert.equal(new Set(w.history.map((line) => line.chatId)).size, 400);
  assert.equal(new Set(w.history.map((line) => line.runId + line.id)).size, w.history.length);
  assertAllOnce(w, 400);
});

// ---- The page ----
const grab = (name) => { const at = popup.indexOf(`function ${name}(`); return popup.slice(at, popup.indexOf('\n}', at) + 2); };
function boxes({ links, messages = ['', '', ''], images = '', mode = 'rows' }) {
  const status = [];
  const area = (value) => ({ value });
  const context = vm.createContext({
    bulkLinks: area(links), bulkMsg1: area(messages[0]), bulkMsg2: area(messages[1]), bulkMsg3: area(messages[2]), bulkImgUrl: area(images),
    bulkMessageMode: () => mode, bulkImgMode: 'url', bulkImgDataUrl: null, bulkImgFileName: null, chatEntries: [],
    showBulkStatus: (text, type) => status.push([text, type]), save() {}, renderAll() {},
  });
  vm.runInContext([popup.match(/const MAX_ROWS = \d+;/)[0], popup.match(/function rowCount\(.*\n/)[0], ...['getLines', 'prepareBulkQueue'].map(grab)].join('\n'), context);
  return { ok: vm.runInContext('prepareBulkQueue()', context), status, entries: context.chatEntries };
}
const lines = (count, text) => Array.from({ length: count }, (_, i) => text(i)).join('\n');
const link = (i) => `https://my.livechatinc.com/chats/C${i}/T${i}`;

for (const mode of ['rows', 'same']) {
  test(`the boxes take 20,000 rows and refuse row 20,001 with a clear message (${mode === 'same' ? 'Same for everyone' : 'Different per row'})`, () => {
    const messages = (count) => (mode === 'same' ? ['Hello', '', ''] : [0, 1, 2].map((j) => lines(count, (i) => `m${j} ${i}`)));
    const full = boxes({ links: lines(20_000, link), messages: messages(20_000), images: lines(20_000, (i) => `https://img.test/${i}.png`), mode });
    assert.equal(full.ok, true);
    assert.equal(full.entries.length, 20_000);
    assert.equal(full.entries[19_999].url, link(19_999));
    assert.equal(full.entries[19_999].imageUrl, 'https://img.test/19999.png');
    assert.equal(full.entries[19_999].messages.length, mode === 'same' ? 1 : 3);
    const over = boxes({ links: lines(20_001, link), messages: messages(20_001), mode });
    assert.equal(over.ok, false);
    assert.equal(over.entries.length, 0);
    assert.deepEqual(over.status.at(-1), ['⚠ Too many links (20,001). Maximum is 20,000. Nothing was sent.', 'err']);
  });
}

test('20,001 messages or image URLs are refused too', () => {
  const links = lines(20_000, link);
  assert.match(boxes({ links, messages: [lines(20_001, (i) => `m${i}`), '', ''] }).status.at(-1)[0], /more than 20,000 rows/);
  assert.match(boxes({ links, messages: [lines(20_000, (i) => `m${i}`), '', ''], images: lines(20_001, (i) => `u${i}`) }).status.at(-1)[0], /Too many image URLs/);
});

test('the page says 20,000 everywhere', () => {
  const html = read('../blast/index.html');
  assert.equal(html.match(/0 \/ 20,000/g).length, 4);
  assert.match(html, /max 20,000\)/);
  assert.match(html, /Paste up to 20,000 LiveChat links/);
  assert.doesNotMatch(html, /1,000|max 1000|\/ 1000/);
});

test('a big pasted list is kept as the draft outside the tab storage, a small one as before', async () => {
  const draftPart = popup.slice(popup.indexOf('const DRAFT_IN_TAB'), popup.indexOf('function showBlastDraft('));
  const session = tabStorage(), big = new Map(), status = [];
  const field = { value: 'a small list' };
  const context = vm.createContext({
    sessionStorage: session, blastDraftKey: 'draft', draftFields: [field], bulkMessageMode: () => 'rows', bulkImgMode: 'url', bulkImgDataUrl: null, bulkImgFileName: null, running: false,
    showBulkStatus: (text) => status.push(text), setTimeout: (fn) => setImmediate(fn), clearTimeout: clearImmediate,
    __blastBigDraft: { newId: () => 'id-1', save: async (id, draft) => { big.set(id, draft); }, drop: (id) => { big.delete(id); } },
  });
  vm.runInContext(draftPart, context);
  vm.runInContext('saveBlastDraft()', context);
  assert.deepEqual(JSON.parse(session.getItem('draft')).values, ['a small list']);
  field.value = 'x'.repeat(10_000_000);
  vm.runInContext('saveBlastDraft()', context); await settle();
  assert.deepEqual(JSON.parse(session.getItem('draft')), { big: 'id-1' });
  assert.equal(big.get('id-1').values[0].length, 10_000_000);
  field.value = '';
  vm.runInContext('saveBlastDraft()', context); await settle();
  assert.equal(big.size, 0, 'cleared');
  assert.deepEqual(status, []);
});
