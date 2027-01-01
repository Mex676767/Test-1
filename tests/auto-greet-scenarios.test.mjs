// Runs the real auto-greet.js against a simulated LiveChat (virtual clock, fake network and websocket): every scenario
// is repeated with different random network delays, start times and reload moments. Nothing here touches the real LiveChat.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { AccountGreeter } from '../greet-server/src/greeter.js';

const source = readFileSync(new URL('../auto-greet.js', import.meta.url), 'utf8');
const context = vm.createContext({ __AUTO_GREET_NO_BOOT: true });
vm.runInContext(source, context);
const core = context.AutoGreetCore;

const RUNS = Number(process.env.SCENARIO_RUNS || 25);
const ME = 'me@example.test';
const AMY = 'amy@example.test';
const START = Date.parse('2026-12-16T12:00:00Z');
const SETTINGS = { enabled: true, messageNew: 'NEW', messageReturning: 'BACK', replyTransferred: 'TRANSFER', replyReassigned: 'REASSIGN' };

function seeded(seed) {
  let a = (seed + 1) * 0x9e3779b1 >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const storage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const clone = (value) => JSON.parse(JSON.stringify(value));

function world(seed) {
  const random = seeded(seed);
  const between = (min, max) => min + Math.floor(random() * (max - min + 1));
  let time = START;
  let order = 0;
  const queue = [];
  const at = (ms, fn) => { queue.push({ at: time + Math.max(0, ms), order: order += 1, fn }); };
  const w = { random, between, at, now: () => time, chats: new Map(), sockets: new Set(), sends: [], pages: [], requests: 0,
    // Closed chats LiveChat still lists unless only open ones are asked for, and how many requests a minute it takes.
    closedChats: 0, perMinute: Infinity, refused: 0, server: null,
    net: { latency: [40, 350], fail: null }, rtm: { refuse: null, silent: false } };

  // ---- the greeting server (greet-server/): the real code, told about chats by simulated webhooks ----
  w.greet = null;
  w.busy = 0;
  w.hooks = { lost: 0, latency: [50, 400] };
  w.serverFail = null;
  const held = (work) => { w.busy += 1; return Promise.resolve(work).finally(() => { w.busy -= 1; }); };
  w.startServer = ({ hooks = true, storage: kept } = {}) => {
    const data = kept || new Map();
    const storage = { data, get: async (k) => data.get(k), put: async (k, v) => { data.set(k, structuredClone(v)); }, delete: async (k) => data.delete(k),
      list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
      setAlarm: async (when) => { storage.alarm = when; at(when - time, () => { if (alive() && storage.alarm === when) greeter.alarm(); }); } };
    const alive = () => w.greet === greeter;
    const greeter = new AccountGreeter({ storage, secret: 'x'.repeat(40), now: () => time, random, setTimer: (fn, ms) => at(w.earlyTimers && ms > 100 ? ms - between(1, 15) : ms, () => { if (alive()) fn(); }),
      fetch: (url, init) => new Promise((resolve, reject) => {
        const action = String(url).split('/').pop(); const body = JSON.parse(init.body);
        w.requests += 1; w.serverRequests = (w.serverRequests || 0) + 1;
        const fault = w.serverFail?.(action, body) ?? ((f) => (typeof f === 'number' ? f : undefined))(w.net.fail?.(action, body));
        if (fault === 'hang') return;
        if (fault === 'offline') { at(30, () => reject(new Error('fetch failed'))); return; }
        at(between(20, 80), () => {
          let result; let status = 200;
          if (init.headers.Authorization !== 'Bearer token') { status = 401; result = { error: { type: 'authentication', message: 'bad token' } }; }
          else if (overLimit()) { status = 429; w.refused += 1; result = { error: { type: 'too_many_requests', message: 'slow down' } }; }
          else if (typeof fault === 'number') { status = fault; result = { error: { type: 'x', message: 'simulated' } }; }
          else { result = clone(answer(action, body)); if (result.error) status = result.status; }
          at(between(20, 80), () => (fault === 'lost-answer' ? reject(new Error('lost')) : resolve({ ok: status < 400, status, text: async () => JSON.stringify(result) })));
        });
      }) });
    w.greet = greeter; w.greetStorage = storage;
    if (hooks) greeter.hookAt = time;
    return greeter;
  };
  const webhook = (action, payload) => {
    if (!w.greet || random() < w.hooks.lost) return;
    const copy = clone(payload);
    at(between(...w.hooks.latency), () => { if (w.greet) held(w.greet.hook(action, copy)); });
  };
  // What functions/auto-greet-settings.js does when the greeting server is set up.
  const viaServer = async (body) => {
    if (body.op === 'claim') return { ok: true, ...(await w.greet.claim({ login: ME, chatId: body.chatId, threadId: body.threadId, by: body.by })) };
    const base = answer('auto-greet-settings', body);
    if (!body.serverGreet) return base;
    const got = await w.greet.sync({ login: ME, ids: [ME], token: body.agentToken, settings: base.settings, at: base.at });
    return { ...base, server: { ready: true, hooks: got.hooks, log: got.log } };
  };

  const iso = () => new Date(time).toISOString();
  const push = (action, payload, agent = ME) => {
    if (action !== 'incoming_event') webhook(action, payload);
    for (const socket of w.sockets) if (socket.ready && !socket.deaf && socket.agent === agent) socket.deliver({ type: 'push', action, payload: clone(payload) });
  };
  const inChat = (chat, id) => chat.users.some((u) => u.id === id && u.present);

  // ---- what happens in LiveChat ----
  w.say = (chatId, author, text, extra = {}) => {
    const chat = w.chats.get(chatId);
    const event = { id: `E${order += 1}`, type: 'message', author_id: author, text, created_at: iso(), ...extra };
    chat.thread.events.push(event);
    if (inChat(chat, ME)) push('incoming_event', { chat_id: chatId, thread_id: chat.thread.id, event });
    return event;
  };
  w.system = (chatId, text, type) => w.say(chatId, 'system', text, { type: 'system_message', system_message_type: type });
  w.open = (id, { agent = ME, welcome = true, first = 'hello', stats = { chats_count: 1 }, thread = `T-${id}` } = {}) => {
    const users = [{ id: `cust-${id}`, type: 'customer', name: 'Ali', present: true, statistics: stats }];
    if (agent) users.push({ id: agent, type: 'agent', present: true });
    const events = [];
    if (welcome) events.push({ type: 'message', author_id: agent || AMY, text: 'Welcome!', created_at: iso(), properties: { lc2: { welcome_message: true } } });
    if (first) events.push({ type: 'message', author_id: `cust-${id}`, text: first, created_at: iso() });
    const chat = { id, users, thread: { id: thread, active: true, created_at: iso(), events, properties: { routing: {} } } };
    w.chats.set(id, chat);
    if (agent === ME) push('incoming_chat', { chat });
  };
  w.agentOpens = (id, text = 'Promo!') => {
    w.open(id, { welcome: false, first: '' });
    w.say(id, ME, text, { custom_id: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  };
  w.transfer = (id, { to = ME, text = 'R.Amy transferred the chat', reason = 'manual' } = {}) => {
    const chat = w.chats.get(id);
    for (const user of chat.users) if (user.type === 'agent') user.present = false;
    const target = chat.users.find((u) => u.id === to);
    if (target) Object.assign(target, { present: true, visibility: 'all' }); else chat.users.push({ id: to, type: 'agent', present: true });
    chat.thread.properties.routing.last_transfer_timestamp = Math.floor(time / 1000);
    chat.thread.events.push({ type: 'system_message', author_id: 'system', text, created_at: iso() });
    push('chat_transferred', { chat_id: id, thread_id: chat.thread.id, reason, transferred_to: { agent_ids: [to] } });
    if (to === ME) push('user_added_to_chat', { chat_id: id, thread_id: chat.thread.id, user: { id: ME, type: 'agent', present: true } });
  };
  // The agent watches a colleague's chat: in it, but hidden from the customer.
  w.supervise = (id) => {
    const chat = w.chats.get(id);
    const user = { id: ME, type: 'agent', present: true, visibility: 'agents' };
    chat.users.push(user);
    push('user_added_to_chat', { chat_id: id, thread_id: chat.thread.id, user });
  };
  w.assign = (id) => {
    const chat = w.chats.get(id);
    chat.users.push({ id: ME, type: 'agent', present: true });
    push('user_added_to_chat', { chat_id: id, thread_id: chat.thread.id, user: { id: ME, type: 'agent', present: true } });
  };
  // The connections open now go dead without anyone noticing (a laptop that slept, a router that dropped them).
  w.deafen = () => { for (const socket of w.sockets) socket.deaf = true; };
  w.close = (id) => { w.chats.get(id).thread.active = false; };

  // ---- LiveChat's API ----
  const answer = (action, body) => {
    if (action === 'auto-greet-settings') {
      if (body.op === 'put') w.server = { settings: body.settings, at: time };
      return { ok: true, login: ME, stored: Boolean(w.server), settings: w.server?.settings || {}, at: w.server?.at || 0 };
    }
    if (action === 'list_chats') {
      const page = Number(body.page_id || 1);
      const openOnly = body.filters?.active === true || String(body.page_id || '').startsWith('open');
      if (!openOnly && page > 1) return { chats_summary: [], ...(page * 100 < w.closedChats ? { next_page_id: String(page + 1) } : {}) };
      return { ...(!openOnly && w.closedChats > 100 ? { next_page_id: '2' } : {}), chats_summary: [...w.chats.values()].filter((c) => c.thread.active && c.users.some((u) => u.id === ME)).map((c) => {
        const last = {};
        for (const event of c.thread.events) last[event.type] = { thread_id: c.thread.id, event };
        return { id: c.id, users: c.users, last_event_per_type: last, last_thread_summary: { id: c.thread.id, active: true, created_at: c.thread.created_at, properties: c.thread.properties } };
      }) };
    }
    const chat = w.chats.get(body.chat_id);
    if (action === 'get_chat') return { id: chat.id, users: chat.users, thread: chat.thread };
    if (action === 'send_event') {
      if (!chat.thread.active) return { status: 422, error: { type: 'chat_inactive', message: 'Chat is inactive' } };
      if (chat.users.some((u) => u.id === ME && u.visibility === 'agents')) { w.hidden = (w.hidden || 0) + 1; return { status: 403, error: { type: 'authorization', message: 'Requester visible to `agents` cannot send events visible to `all`' } }; }
      w.sends.push({ chatId: chat.id, threadId: chat.thread.id, text: body.event.text, at: time, mine: inChat(chat, ME) });
      return { event_id: w.say(chat.id, ME, body.event.text, { custom_id: body.event.custom_id }).id };
    }
    throw new Error(action);
  };

  const recent = [];
  const overLimit = () => {
    while (recent.length && recent[0] <= time - 60_000) recent.shift();
    if (recent.length >= w.perMinute) return true;
    recent.push(time);
    return false;
  };

  // ---- the widget: one page (a tab, or the widget after a reload) ----
  w.browser = (settings = SETTINGS) => {
    const local = storage();
    w.server ||= { settings, at: START };
    const session = storage();
    session.setItem('rc-livechat-account', 'lc1');
    session.setItem('ca-livechat-agent-token:lc1', 'token');
    session.setItem('ca-livechat-agent-token-expiry:lc1', String(START + 3600_000));
    return { local, session };
  };
  w.page = (browser) => {
    const page = { alive: true, sockets: [] };
    const later = (ms, fn) => at(ms, () => { if (page.alive) fn(); });
    class Socket {
      constructor() { page.sockets.push(this); w.sockets.add(this); this.agent = ME; this.open = true; later(between(...w.net.latency), () => { if (w.rtm.refuse === 'closed') { this.drop(1006); return; } this.onopen?.(); }); }
      deliver(message) { later(between(5, 120), () => { if (this.open) this.onmessage?.({ data: JSON.stringify(message) }); }); }
      send(data) {
        const { action } = JSON.parse(data);
        if (w.rtm.silent) return;
        if (action === 'login') {
          if (w.rtm.refuse === 'login') { this.deliver({ type: 'response', action, success: false, payload: { error: { type: 'authorization', message: 'no' } } }); return; }
          at(between(...w.net.latency), () => { this.ready = true; this.deliver({ type: 'response', action, success: true, payload: {} }); });
        } else if (!this.deaf) this.deliver({ type: 'response', action, success: true, payload: {} });
      }
      drop(code = 1006) { if (!this.open) return; this.close(); later(0, () => this.onclose?.({ code, reason: '' })); }
      close() { this.open = false; this.ready = false; w.sockets.delete(this); }
    }
    const fetch = (url, init = {}) => new Promise((resolve, reject) => {
      const action = String(url).split('/').pop();
      const body = JSON.parse(init.body || '{}');
      w.requests += 1;
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      const json = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data), json: async () => data });
      const fault = w.net.fail?.(action, body);
      if (fault === 'hang') return;
      if (fault === 'offline') { later(30, () => reject(new Error('Failed to fetch'))); return; }
      at(between(...w.net.latency), async () => {
        let data; let status = 200;
        if (action === 'livechat-agent-identity') data = { ok: true, login: ME, email: ME, organizationId: 'org' };
        else if (action === 'auto-greet-settings' && w.greet && fault === undefined) data = clone(await held(viaServer(body)));
        else if (action !== 'auto-greet-settings' && overLimit()) { status = 429; w.refused += 1; data = { error: { type: 'too_many_requests', message: 'slow down' } }; }
        else if (typeof fault === 'number') { status = fault; data = { error: { type: 'x', message: 'simulated' } }; }
        else { data = clone(answer(action, body)); if (data.error) status = data.status; }
        // "lost-answer": LiveChat did it, but the widget never hears back.
        later(between(...w.net.latency), () => (fault === 'lost-answer' ? reject(new Error('Failed to fetch')) : resolve(json(data, status))));
      });
    });
    page.greeter = core.createAutoGreeter({ fetch, localStorage: browser.local, sessionStorage: browser.session, now: () => time, random,
      tabId: `page-${w.pages.length}-${seed}`, WebSocket: Socket, setTimer: (fn, ms) => later(ms, fn) });
    page.kill = (notice = true) => {
      if (!page.alive) return;
      if (notice) page.greeter.shutdown();
      page.alive = false;
      page.sockets.forEach((s) => s.close());
    };
    const loop = () => { page.greeter.tick(); later(1000, loop); };
    later(250, loop);
    page.browser = browser;
    page.log = () => page.greeter.readLog().map((e) => e.msg).join('\n');
    w.pages.push(page);
    return page;
  };
  w.reload = (page, notice = true) => { page.kill(notice); let next; next = w.page(page.browser); return next; };

  w.run = async (ms) => {
    const end = time + ms;
    for (;;) {
      do await new Promise((resolve) => setImmediate(resolve)); while (w.busy);
      let best = -1;
      for (let i = 0; i < queue.length; i += 1) if (best < 0 || queue[i].at < queue[best].at || (queue[i].at === queue[best].at && queue[i].order < queue[best].order)) best = i;
      if (best < 0 || queue[best].at > end) break;
      const [next] = queue.splice(best, 1);
      time = next.at;
      next.fn();
    }
    time = end;
  };
  return w;
}

// Each scenario: play(w) sets things up and returns the expected greetings as { chatId: [text, seconds allowed] };
// null means "must never be greeted". The clock for "seconds allowed" starts at w.mark (default: when the chat opens).
// Every one is played four times: the widget alone (no greeting server), with the greeting server, with a server that
// LiveChat tells nothing, and with a server that misses half of what LiveChat tells it (then only the widget's own check
// is left for those chats, so they may come later, but still exactly once).
const MODES = [
  ['', () => { }, () => 0],
  [', greeting server', (w) => { w.startServer(); }, () => 0],
  [', greeting server without webhooks', (w) => { w.startServer({ hooks: false }); w.hooks.lost = 1; }, () => 2],
  [', greeting server missing half the webhooks', (w) => { w.startServer(); w.hooks.lost = 0.5; }, () => 70],
];
const scenario = (name, play, { seconds = 60, server = 0 } = {}) => MODES.forEach(([mode, start, later]) => test(`scenario: ${name}${mode}`, async () => {
  for (let seed = 0; seed < RUNS; seed += 1) {
    const w = world(seed * 7919 + name.length);
    start(w);
    w.extra = later() + (mode === ', greeting server' ? server : 0);
    const expected = await play(w);
    await w.run((seconds + (w.greet ? 70 : 0)) * 1000);
    const logs = () => `${name}, run ${seed}\n${w.pages.map((p) => p.log()).join('\n--\n')}\n== server\n${(w.greet?.logs.get(ME) || []).map((e) => e.msg).join('\n')}`;
    for (const [chatId, want] of Object.entries(expected)) {
      const got = w.sends.filter((s) => s.chatId === chatId);
      if (!want) { assert.equal(got.length, 0, `should not be greeted: ${logs()}`); continue; }
      const [text, base] = want;
      const limit = base + w.extra;
      assert.equal(got.length, 1, `greeted ${got.length} times: ${logs()}`);
      assert.equal(got[0].text, text, logs());
      const took = (got[0].at - (w.mark ?? START)) / 1000;
      assert.ok(took <= limit, `took ${took.toFixed(1)} s, allowed ${limit} s: ${logs()}`);
    }
    assert.ok(w.requests < (w.requestLimit || 400), `${w.requests} requests: ${logs()}`);
  }
}));

const ready = async (w, settings) => { const page = w.page(w.browser(settings)); await w.run(5000 + w.between(0, 16_000)); w.mark = w.now(); return page; };
const FAST = 7; // 4 s delay + up to 0.6 s stagger + network

// ---- ordinary chats ----
scenario('new customer', async (w) => { await ready(w); w.open('A'); return { A: ['NEW', FAST] }; });
scenario('returning customer', async (w) => { await ready(w); w.open('A', { stats: { chats_count: 5 } }); return { A: ['BACK', FAST] }; });
scenario('no automatic welcome message', async (w) => { await ready(w); w.open('A', { welcome: false }); return { A: ['NEW', FAST] }; });
for (const delay of [0.3, 3, 14, 17, 40, 120]) {
  scenario(`welcome message only, customer writes ${delay} s later: greeted from the start of the chat`, async (w) => {
    await ready(w); w.open('A', { first: '' }); w.at(delay * 1000, () => w.say('A', 'cust-A', 'hi')); return { A: ['NEW', FAST] };
  });
  scenario(`no welcome message, customer writes ${delay} s after the chat started`, async (w) => {
    await ready(w); w.open('A', { welcome: false, first: '' }); await w.run(delay * 1000); w.mark = w.now(); w.say('A', 'cust-A', 'hi'); return { A: ['NEW', FAST + 1] };
  }, { server: delay > 60 ? 16 : 0 }); // a customer silent for over a minute is looked at every 15 s by the server
}
scenario('customer never writes: greeted once all the same', async (w) => { await ready(w); w.open('A', { first: '' }); return { A: ['NEW', FAST] }; });
scenario('customer never writes and there is no welcome message', async (w) => { await ready(w); w.open('A', { welcome: false, first: '' }); return { A: null }; });
scenario('customer sends several messages at once', async (w) => { await ready(w); w.open('A'); for (const ms of [200, 600, 1200, 1500]) w.at(ms, () => w.say('A', 'cust-A', 'more')); return { A: ['NEW', FAST] }; });
scenario('ten chats at once', async (w) => { await ready(w); const want = {}; for (let i = 0; i < 10; i += 1) { w.open(`C${i}`); want[`C${i}`] = ['NEW', FAST]; } return want; });
scenario('the same customer comes back in a new conversation', async (w) => {
  await ready(w); w.open('A'); await w.run(10_000); w.close('A'); assert.equal(w.sends.length, 1); w.sends.length = 0;
  w.mark = w.now(); w.open('A', { thread: 'T-second', stats: { chats_count: 2 } }); return { A: ['BACK', FAST] };
});
scenario('chat waiting in the queue, then given to me', async (w) => { await ready(w); w.open('A', { agent: null }); await w.run(30_000); w.mark = w.now(); w.assign('A'); return { A: ['NEW', FAST] }; });
scenario('chat of a colleague', async (w) => { await ready(w); w.open('A', { agent: AMY }); return { A: null }; });

// ---- transfers ----
const amys = async (w) => { w.open('A', { agent: AMY }); w.say('A', AMY, 'hi'); await w.run(20_000); w.mark = w.now(); };
scenario('transferred to me by a colleague', async (w) => { await ready(w); await amys(w); w.transfer('A'); return { A: ['TRANSFER', FAST] }; });
scenario('re-assigned to me for inactivity', async (w) => { await ready(w); await amys(w); w.transfer('A', { text: 'Chat transferred due to inactivity', reason: 'inactive' }); return { A: ['REASSIGN', FAST] }; });
scenario('transferred to me, no live connection', async (w) => { w.rtm.refuse = 'login'; await ready(w); await amys(w); w.transfer('A'); return { A: ['TRANSFER', FAST + 1] }; });
scenario('transferred to me, only the transfer reply is filled in', async (w) => { await ready(w, { ...SETTINGS, messageNew: '', messageReturning: '' }); await amys(w); w.transfer('A'); return { A: ['TRANSFER', FAST] }; });
scenario('transferred to me and straight on to someone else', async (w) => {
  await ready(w); await amys(w); w.transfer('A'); await w.run(w.between(100, 900)); w.transfer('A', { to: AMY }); return { A: null };
});

// ---- supervising a colleague's chat ----
const noTries = (w) => w.at(50_000, () => assert.equal(w.hidden || 0, 0, 'LiveChat never had to refuse a hidden message'));
scenario('I supervise a colleague\'s chat: left alone', async (w) => { await ready(w); await amys(w); w.supervise('A'); noTries(w); return { A: null }; });
scenario('I supervise a brand-new chat: left alone', async (w) => { await ready(w); w.open('A', { agent: AMY }); w.at(w.between(0, 6000), () => w.supervise('A')); noTries(w); return { A: null }; });
for (const after of [0.5, 2, 3.9, 4.1, 30, 112]) scenario(`I supervise a chat and it is transferred to me ${after} s later`, async (w) => {
  await ready(w); await amys(w); w.supervise('A'); w.say('A', ME, 'try this', { visibility: 'agents' });
  await w.run(after * 1000); w.mark = w.now(); w.transfer('A'); return { A: ['TRANSFER', FAST] };
}, { server: 1 }); // arriving while the server reads the chat: read again a second later
scenario('I supervise a chat and take it over, and LiveChat reports nothing', async (w) => {
  await ready(w); await amys(w); w.supervise('A'); await w.run(30_000); w.mark = w.now(); w.deafen();
  w.chats.get('A').users.find((u) => u.id === ME).visibility = 'all'; return { A: ['NEW', 20 + FAST] };
}, { server: 50 });
scenario('the widget is reloaded while I supervise, then the chat is mine', async (w) => {
  const p = await ready(w); await amys(w); w.supervise('A'); await w.run(8000); w.reload(p); await w.run(8000); w.mark = w.now(); w.transfer('A'); return { A: ['TRANSFER', FAST + 1] };
});

// ---- a spike: LiveChat limits requests and has hundreds of closed chats ----
for (const live of [true, false]) {
  scenario(`five chats transferred at once on a busy day${live ? '' : ', no live connection'}`, async (w) => {
    w.closedChats = 900; w.perMinute = 150; w.net.latency = [20, 80];
    if (!live) w.rtm.refuse = 'login';
    await ready(w); const want = {};
    for (let i = 0; i < 5; i += 1) w.open(`C${i}`, { agent: AMY });
    await w.run(w.between(20_000, 80_000)); w.mark = w.now();
    for (let i = 0; i < 5; i += 1) { w.transfer(`C${i}`, { text: 'Transferred due to inactivity', reason: 'inactive' }); want[`C${i}`] = ['REASSIGN', FAST + 1]; }
    w.at(50_000, () => assert.equal(w.refused, 0, 'LiveChat never had to refuse a request'));
    return want;
  });
}
scenario('five chats transferred at once and LiveChat reports none of them', async (w) => {
  w.closedChats = 900; w.perMinute = 150; w.net.latency = [20, 80]; await ready(w); w.deafen(); const want = {};
  for (let i = 0; i < 5; i += 1) { w.open(`C${i}`, { agent: AMY }); w.transfer(`C${i}`); want[`C${i}`] = ['TRANSFER', 15 + FAST]; }
  return want;
});

// ---- settings on the server ----
scenario('settings do not load at first', async (w) => { failing(w, 'auto-greet-settings', 2, 'offline'); w.page(w.browser()); w.open('A'); return { A: ['NEW', FAST + 6] }; });
scenario('a new incognito window: nothing in the browser, same greetings', async (w) => {
  const p = await ready(w); p.kill(); w.page(w.browser({ enabled: false })); await w.run(4000); w.mark = w.now(); w.open('A'); return { A: ['NEW', FAST] };
});

// ---- must not be greeted ----
scenario('Blast chat', async (w) => { await ready(w); w.agentOpens('A'); return { A: null }; });
scenario('Blast chat, customer replies', async (w) => { await ready(w); w.agentOpens('A'); await w.run(w.between(200, 40_000)); w.say('A', 'cust-A', 'what promo?'); return { A: null }; });
scenario('Blast chat, widget reloaded, customer replies', async (w) => { const p = await ready(w); w.agentOpens('A'); await w.run(3000); w.reload(p); w.say('A', 'cust-A', 'what?'); return { A: null }; });
scenario('I reply myself within half a second', async (w) => { await ready(w); w.open('A'); await w.run(w.between(50, 500)); w.say('A', ME, 'hello boss'); return { A: null }; });
scenario('chat closes before the greeting', async (w) => { await ready(w); w.open('A'); await w.run(w.between(50, 600)); w.close('A'); return { A: null }; });
scenario('switched off', async (w) => { await ready(w, { ...SETTINGS, enabled: false }); w.open('A'); return { A: null }; });
scenario('switched off, then on while a chat is waiting', async (w) => { const p = await ready(w, { ...SETTINGS, enabled: false }); w.open('A'); await w.run(5000); w.mark = w.now(); p.greeter.saveSettings({ enabled: true }); return { A: ['NEW', FAST + 2] }; });

// ---- reloads, tabs, browsers ----
for (const notice of [true, false]) {
  const how = notice ? '' : ' (killed without notice)';
  const limit = notice ? FAST + 3 : 15;
  scenario(`widget reloaded at any moment around the new chat${how}`, async (w) => { const p = await ready(w); w.at(w.between(0, 3000), () => w.open('A')); w.at(w.between(0, 6000), () => w.reload(p, notice)); return { A: ['NEW', limit + 3] }; });
  scenario(`widget reloaded three times in a row${how}`, async (w) => {
    let p = await ready(w); w.open('A'); let t = 0; for (let i = 0; i < 3; i += 1) { t += w.between(100, 1500); w.at(t, () => { p = w.reload(p, notice); }); } return { A: ['NEW', limit + 5] };
  });
  scenario(`two tabs, one closes at any moment${how}`, async (w) => { const p = await ready(w); w.page(p.browser); await w.run(w.between(1000, 12_000)); w.mark = w.now(); w.open('A'); w.at(w.between(0, 3000), () => p.kill(notice)); return { A: ['NEW', limit + 3] }; });
}
scenario('two tabs of the same browser', async (w) => { const p = await ready(w); w.page(p.browser); await w.run(8000); w.mark = w.now(); w.open('A'); return { A: ['NEW', FAST] }; });
scenario('widget opened when the chat is already waiting', async (w) => { w.open('A'); await w.run(30_000); w.mark = w.now(); w.page(w.browser()); return { A: ['NEW', FAST + 2] }; });
scenario('widget reloaded long after the greeting', async (w) => { const p = await ready(w); w.open('A'); await w.run(8000); w.reload(p); return { A: ['NEW', FAST] }; });

// ---- live connection trouble ----
scenario('live connection refused', async (w) => { w.rtm.refuse = 'login'; await ready(w); w.open('A'); return { A: ['NEW', FAST + 1] }; });
scenario('live connection cannot be opened', async (w) => { w.rtm.refuse = 'closed'; await ready(w); w.open('A'); return { A: ['NEW', FAST + 1] }; });
scenario('live connection never answers the login', async (w) => { w.rtm.silent = true; await ready(w); w.open('A'); return { A: ['NEW', FAST + 1] }; });
scenario('live connection drops around the new chat', async (w) => { const p = await ready(w); w.at(w.between(0, 2000), () => p.sockets.forEach((s) => s.drop())); w.at(w.between(0, 2000), () => w.open('A')); return { A: ['NEW', FAST + 4] }; });
scenario('live connection looks fine but is dead for a while', async (w) => { await ready(w); w.deafen(); await w.run(40_000); w.mark = w.now(); w.open('A'); return { A: ['NEW', FAST + 1] }; });
scenario('live connection just went dead', async (w) => { await ready(w); w.deafen(); w.open('A'); return { A: ['NEW', 20] }; });

// ---- network trouble ----
function failing(w, action, times, fault) { let left = times; w.net.fail = (a) => { if (a === action && left > 0) { left -= 1; return fault; } return undefined; }; }
for (const [action, limit] of [['get_chat', 11], ['send_event', 11]]) {
  scenario(`${action} fails once (500)`, async (w) => { await ready(w); failing(w, action, 1, 500); w.open('A'); return { A: ['NEW', limit] }; });
  scenario(`${action} fails twice (no network)`, async (w) => { await ready(w); failing(w, action, 2, 'offline'); w.open('A'); return { A: ['NEW', limit + 3] }; });
  scenario(`${action} is told to slow down (429)`, async (w) => { await ready(w); failing(w, action, 1, 429); w.open('A'); return { A: ['NEW', 19] }; });
  scenario(`${action} never answers`, async (w) => { await ready(w); failing(w, action, 1, 'hang'); w.open('A'); return { A: ['NEW', 20] }; });
}
scenario('list_chats never answers (no live connection)', async (w) => { w.rtm.refuse = 'login'; await ready(w); failing(w, 'list_chats', 1, 'hang'); await w.run(1500); w.mark = w.now(); w.open('A'); return { A: ['NEW', 20] }; });
scenario('agent identity never answers at start', async (w) => { failing(w, 'livechat-agent-identity', 1, 'hang'); w.page(w.browser()); await w.run(2000); w.mark = w.now(); w.open('A'); return { A: ['NEW', 60] }; }, { seconds: 90 });
scenario('greeting delivered but the answer got lost', async (w) => { await ready(w); failing(w, 'send_event', 1, 'lost-answer'); w.open('A'); return { A: ['NEW', FAST] }; });
scenario('no internet for 20 seconds', async (w) => { const p = await ready(w); const end = w.now() + 20_000; w.net.fail = () => (w.now() < end ? 'offline' : undefined); p.sockets.forEach((s) => s.drop()); w.open('A'); return { A: ['NEW', 30] }; });
scenario('very slow network (1 to 3 s per step)', async (w) => { w.net.latency = [1000, 3000]; w.rtm.refuse = 'login'; const p = await ready(w); w.page(p.browser); await w.run(10_000); w.mark = w.now(); w.open('A'); return { A: ['NEW', w.greet ? 41 : 35] }; });

scenario('LiveChat refuses the greeting (422) every time: three tries, then it stops', async (w) => {
  const p = await ready(w); let tries = 0; w.net.fail = (a) => { if (a === 'send_event') { tries += 1; return 422; } return undefined; };
  w.open('A'); await w.run(60_000); assert.equal(tries, 3); assert.match(p.log() + JSON.stringify(w.greet?.logs.get(ME)), /giving up on this chat/); return { A: null };
});
scenario('LiveChat is down for 40 seconds (500 on everything)', async (w) => { await ready(w); const end = w.now() + 40_000; w.net.fail = () => (w.now() < end ? 500 : undefined); w.open('A'); return { A: ['NEW', 50] }; });

// ---- everything at once ----
scenario('busy and bad day: many chats of every kind, reloads, dropped connections, failing requests, two tabs', async (w) => {
  w.requestLimit = 2500;
  w.net.latency = [40, 900];
  let p = await ready(w);
  w.page(p.browser);
  const want = {};
  for (let i = 0; i < 16; i += 1) {
    const id = `C${i}`;
    const when = w.between(0, 60_000);
    const kind = ['new', 'returning', 'late', 'blast', 'transfer', 'reassign', 'colleague', 'self'][i % 8];
    w.at(when, () => {
      if (kind === 'new') w.open(id);
      if (kind === 'returning') w.open(id, { stats: { chats_count: 4 } });
      if (kind === 'late') { w.open(id, { first: '' }); w.at(w.between(100, 25_000), () => w.say(id, `cust-${id}`, 'hi')); }
      if (kind === 'blast') { w.agentOpens(id); w.at(w.between(100, 25_000), () => w.say(id, `cust-${id}`, 'what?')); }
      if (kind === 'transfer' || kind === 'reassign') { w.open(id, { agent: AMY }); w.at(w.between(1000, 20_000), () => w.transfer(id, kind === 'transfer' ? {} : { text: 'Transferred due to inactivity', reason: 'inactive' })); }
      if (kind === 'colleague') w.open(id, { agent: AMY });
      if (kind === 'self') { w.open(id); w.say(id, ME, 'hello'); }
    });
    want[id] = { new: ['NEW', 140], returning: ['BACK', 140], late: ['NEW', 140], transfer: ['TRANSFER', 140], reassign: ['REASSIGN', 140] }[kind] || null;
  }
  for (let i = 0; i < 6; i += 1) w.at(w.between(0, 80_000), () => { p = w.reload(p, w.random() < 0.5); });
  for (let i = 0; i < 4; i += 1) w.at(w.between(0, 80_000), () => [...w.sockets].forEach((s) => s.drop()));
  w.at(w.between(0, 80_000), () => w.deafen());
  w.net.fail = () => { const r = w.random(); return r < 0.02 ? 'offline' : r < 0.04 ? 500 : r < 0.05 ? 'hang' : undefined; };
  return want;
}, { seconds: 140 });

test('scenario: the same agent on two computers: they sort out who goes first, then no chat is greeted twice', async () => {
  let doubles = 0; let chats = 0;
  for (let seed = 0; seed < RUNS; seed += 1) {
    const w = world(seed + 50_000);
    const a = await ready(w); const b = w.page(w.browser());
    await w.run(8000);
    let sorted = false;
    for (let i = 0; i < 12; i += 1) {
      w.sends.length = 0;
      w.open(`C${i}`);
      await w.run(8000);
      chats += 1; doubles += w.sends.length - 1;
      assert.ok(w.sends.length >= 1, 'always greeted');
      if (sorted) assert.equal(w.sends.length, 1, `run ${seed}, chat ${i}: greeted twice after sorting it out`);
      sorted ||= [a, b].some((p) => p.browser.local.getItem('ca-autogreet-yield'));
    }
    const winner = [a, b].find((p) => !p.browser.local.getItem('ca-autogreet-yield'));
    assert.ok(sorted && winner, 'exactly one of them waits');
    winner.kill(); w.sends.length = 0; w.open('LAST'); await w.run(8000);
    assert.equal(w.sends.length, 1, 'the waiting one takes over when the other is closed');
  }
  if (process.env.SCENARIO_RUNS) console.log(`two computers: ${doubles} double greetings in ${chats} chats`);
});

// ---- the greeting server by itself: what happens on the agent's computer makes no difference ----
const only = (name, play) => test(`greeting server: ${name}`, async () => {
  for (let seed = 0; seed < RUNS; seed += 1) { const w = world(seed * 104_729 + name.length); w.startServer(); await play(w); }
});
const greeted = (w, id, text, within) => {
  const got = w.sends.filter((s) => s.chatId === id);
  assert.equal(got.length, 1, `${id} greeted ${got.length} times: ${JSON.stringify(w.greet.logs.get(ME))}`);
  assert.equal(got[0].text, text);
  assert.ok((got[0].at - w.mark) / 1000 <= within, `${id} took ${(got[0].at - w.mark) / 1000} s, allowed ${within} s`);
};
const connect = (w, extra = {}) => w.greet.sync({ login: ME, ids: [ME], token: 'token', settings: SETTINGS, at: w.now(), ...extra });

only('the computer sleeps, freezes or is closed: ten chats at once are greeted in 5 s, with two requests each', async (w) => {
  const p = await ready(w); p.kill(false); w.serverRequests = 0;
  for (let i = 0; i < 10; i += 1) w.open(`C${i}`);
  await w.run(60_000);
  for (let i = 0; i < 10; i += 1) greeted(w, `C${i}`, 'NEW', 5);
  assert.equal(w.serverRequests, 20);
});
only('timers that go off a few milliseconds early: still greeted in 5 s, not by the alarm 10 s later', async (w) => {
  w.earlyTimers = true; await connect(w); await w.run(1000); w.serverRequests = 0; w.mark = w.now();
  for (let i = 0; i < 5; i += 1) w.open(`C${i}`);
  await w.run(60_000);
  for (let i = 0; i < 5; i += 1) greeted(w, `C${i}`, 'NEW', 5);
  assert.equal(w.serverRequests, 10);
});
only('Cloudflare restarts it while a chat is waiting: greeted once', async (w) => {
  await connect(w); w.mark = w.now(); w.open('A');
  await w.run(w.between(500, 3000));
  w.startServer({ storage: w.greetStorage.data }); await w.greet.ready(); await w.greet.tokenOf(ME); // decrypting takes real time, which the simulated clock does not wait for
  await w.run(60_000); greeted(w, 'A', 'NEW', 7);
});
only('Cloudflare restarts it and only the alarm wakes it: greeted once', async (w) => {
  await connect(w); w.mark = w.now(); w.open('A'); await w.run(1000);
  w.startServer({ storage: w.greetStorage.data }); await w.greet.alarm(); await w.greet.tokenOf(ME);
  await w.run(60_000); greeted(w, 'A', 'NEW', 14);
});
for (const [what, fault, within] of [['a LiveChat fault (500)', 500, 7], ['no network', 'offline', 7], ['no answer', 'hang', 15], ['a request limit (429)', 429, 18], ['an answer that got lost', 'lost-answer', 7]]) {
  for (const action of ['get_chat', 'send_event']) {
    only(`${action} meets ${what}: greeted once`, async (w) => {
      await connect(w); await w.run(1000); let left = 1; w.serverFail = (a) => (a === action && left-- > 0 ? fault : undefined);
      w.serverFail = ((inner) => (a) => (a === action ? inner(a) : undefined))(w.serverFail);
      w.mark = w.now(); w.open('A'); await w.run(60_000); greeted(w, 'A', 'NEW', within);
    });
  }
}
only('the login runs out: the chat waits and is greeted when the agent connects again', async (w) => {
  await connect(w, { token: 'old' }); w.open('A'); await w.run(30_000);
  assert.equal(w.sends.length, 0); assert.match(JSON.stringify(w.greet.logs.get(ME)), /login expired/);
  w.mark = w.now(); await connect(w); await w.run(30_000); greeted(w, 'A', 'NEW', 3);
});
only('a login older than 8 hours is not used', async (w) => {
  await connect(w); await w.run(8 * 3600_000 + 1000); w.serverRequests = 0; w.open('A'); await w.run(30_000);
  assert.equal(w.sends.length, 0); assert.equal(w.serverRequests, 0);
});
only('switched off: nothing is sent, not even to a chat already waiting', async (w) => {
  await connect(w); w.open('A'); await w.run(600); await connect(w, { settings: { ...SETTINGS, enabled: false } }); w.open('B'); await w.run(60_000);
  assert.equal(w.sends.length, 0);
});
only('the newest settings win; an older copy does not undo them', async (w) => {
  await connect(w, { at: 2000, settings: { ...SETTINGS, messageNew: 'NEWER' } });
  const got = await connect(w, { at: 1000 });
  assert.deepEqual([got.settings.messageNew, got.at], ['NEWER', 2000]);
  w.mark = w.now(); w.open('A'); await w.run(30_000); greeted(w, 'A', 'NEWER', 5);
});
only('the login is kept encrypted, and another secret cannot read it', async (w) => {
  await connect(w, { token: 'very-secret-login' });
  assert.ok(!JSON.stringify([...w.greetStorage.data]).includes('very-secret-login'));
  const again = new AccountGreeter({ storage: w.greetStorage, secret: 'x'.repeat(40), fetch: null, now: w.now, setTimer: () => { } });
  await again.ready(); assert.equal(await again.tokenOf(ME), 'very-secret-login');
  const other = new AccountGreeter({ storage: w.greetStorage, secret: 'y'.repeat(40), fetch: null, now: w.now, setTimer: () => { } });
  await other.ready(); assert.equal(await other.tokenOf(ME), '');
});
only('chats of agents it does not know are left alone', async (w) => {
  await connect(w); w.open('A', { agent: AMY }); await w.greet.hook('incoming_chat', { chat: w.chats.get('A') }); await w.greet.hook('nonsense', {}); await w.greet.hook('incoming_chat', {});
  await w.run(30_000); assert.equal(w.sends.length, 0);
});
only('the widget asking and the server never both get the chat', async (w) => {
  await connect(w); await w.greet.hook('incoming_chat', { chat: { id: 'Z', users: [{ id: ME, type: 'agent', present: true }], thread: { id: 'T-Z', active: true } } });
  assert.deepEqual(await w.greet.claim({ login: ME, chatId: 'Z', threadId: 'T-Z', by: 'a' }), { go: false });
  assert.deepEqual(await w.greet.claim({ login: ME, chatId: 'Y', threadId: 'T-Y', by: 'a' }), { go: true });
  assert.deepEqual(await w.greet.claim({ login: ME, chatId: 'Y', threadId: 'T-Y', by: 'b' }), { go: false });
});
