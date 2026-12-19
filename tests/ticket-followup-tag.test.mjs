import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// The "Followed up" tag on the ticket list. Fakes only: fetch and localStorage are in memory.
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = read('app.js');
const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const start = app.indexOf('// "Followed up" tag on the ticket list');
const CODE = app.slice(start, app.indexOf('\n}\n', app.indexOf('async function loadRecentFollowUps', start)) + 2);
const HOUR = 3_600_000;
const REF = 'TK2612150001';

function widget({ answer = { ok: true, items: [] }, own = {}, tab = 'tickets' } = {}) {
  const calls = { fetches: [], painted: [] };
  const storage = new Map([['rc-ticket-followups', JSON.stringify(own)]]);
  const context = vm.createContext({
    Date, JSON, Object, String, Number, Math, Array,
    FOLLOW_UP_KEY: 'rc-ticket-followups', FOLLOW_UP_KEEP_MS: 90 * 86_400_000,
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    escapeHtml: (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    state: { chat: {}, other: {} }, activeMainTab: tab, ticketSearchResultsByChat: new Map([['chat', {}]]),
    renderTicketSlot: (id) => calls.painted.push(id),
    fetch: async (url) => { calls.fetches.push(url); if (answer instanceof Error) throw answer; return { json: async () => answer }; },
  });
  vm.runInContext([fn('readFollowUps'), CODE].join('\n'), context);
  return { calls, context, run: (code) => vm.runInContext(code, context) };
}

test('a ticket followed up in the last 24 hours gets the tag with how long ago; other tickets get nothing', async () => {
  const w = widget({ answer: { ok: true, items: [{ ref: REF, time: Date.now() - 2 * HOUR - 60_000, agent: '96 Mexha' }, { ref: 'TK2612150002', time: Date.now() - 5 * 60_000, agent: '' }] } });
  assert.equal(w.run(`renderFollowUpTag('${REF}')`), '', 'nothing before the list is loaded');
  await w.run('loadRecentFollowUps()');
  const tag = w.run(`renderFollowUpTag('${REF}')`);
  assert.match(tag, /^<span class="ticket-followup-tag" title="Followed up with the customer by 96 Mexha · [^"]+">Followed up 2h ago<\/span>$/);
  assert.match(w.run("renderFollowUpTag('TK2612150002')"), /title="Followed up with the customer · [^"]+">Followed up 5 min ago</);
  assert.equal(w.run("renderFollowUpTag('TK2612150003')"), '');
  assert.deepEqual(w.calls.painted, ['chat'], 'the open ticket list is redrawn once the tags arrive');
});

test('the tag goes away 24 hours after the follow-up, without another server call', async () => {
  const time = Date.now() - 23 * HOUR;
  const w = widget({ answer: { ok: true, items: [{ ref: REF, time, agent: 'A' }] } });
  await w.run('loadRecentFollowUps()');
  assert.ok(w.run(`recentFollowUpFor('${REF}', ${time + 24 * HOUR - 1})`));
  assert.equal(w.run(`recentFollowUpFor('${REF}', ${time + 24 * HOUR})`), null);
});

test('the agent who followed up sees the tag at once from their own browser; a follow-up still waiting for a message shows none', () => {
  const now = Date.now();
  const w = widget({ own: {
    T1: { ref: REF, openedAt: now - 3 * HOUR, linkedAt: now - 30_000, status: 'linked', agent: 'Mathis' },
    T2: { ref: 'TK2612150002', openedAt: now - HOUR, status: 'waiting', agent: 'Mathis' },
    T3: { ref: 'TK2612150003', openedAt: now - 30 * HOUR, linkedAt: now - 29 * HOUR, status: 'linked', agent: 'Mathis' },
  } });
  assert.match(w.run(`renderFollowUpTag('${REF}')`), /by Mathis · [^"]+">Followed up just now</);
  assert.equal(w.run("renderFollowUpTag('TK2612150002')"), '');
  assert.equal(w.run("renderFollowUpTag('TK2612150003')"), '');
  assert.equal(w.calls.fetches.length, 0);
});

test('the list of follow-ups is asked for at most once a minute, a failed read keeps the tags already shown, and bad items are dropped', async () => {
  const w = widget({ answer: { ok: true, items: [{ ref: REF, time: Date.now() - HOUR, agent: '<b>x</b>' }, { ref: 'nope', time: Date.now() }, { ref: 'TK2612150009', time: 'x' }] } });
  await Promise.all([w.run('loadRecentFollowUps()'), w.run('loadRecentFollowUps()')]);
  await w.run('loadRecentFollowUps()');
  assert.deepEqual(w.calls.fetches, ['/ticket-followups']);
  assert.equal(w.run('recentFollowUps.items.length'), 1);
  assert.ok(w.run(`renderFollowUpTag('${REF}')`).includes('by &lt;b>x&lt;/b>'), 'the agent name is escaped');
  w.run('recentFollowUps.at = 0');
  w.context.fetch = async () => ({ json: async () => ({ ok: false, error: 'down' }) });
  await w.run('loadRecentFollowUps()');
  w.context.fetch = async () => { throw Error('offline'); };
  await w.run('loadRecentFollowUps()');
  assert.ok(w.run(`renderFollowUpTag('${REF}')`), 'still shown');
  assert.deepEqual(w.calls.painted, ['chat']);
});

test('the tag sits on the ticket list card beside the title, the list load asks for it, and a finished follow-up records when it was linked', () => {
  assert.match(app, /<span class="ticket-inbox-row-headline"><strong class="ticket-inbox-row-title">\$\{escapeHtml\(ticketTitle\(ticket\)\)\}<\/strong>\$\{renderFollowUpTag\(ticket\.ref\)\}<\/span>/);
  assert.match(fn('searchTickets'), /void loadRecentFollowUps\(\);/);
  assert.match(app, /saveFollowUp\(threadId, \{ status: "linked", linkedAt: Date\.now\(\), error: "" \}\);/);
  const css = read('style.css');
  const rule = css.match(/\.ticket-followup-tag \{[^}]+\}/)[0];
  assert.match(rule, /var\(--blue\)/);
  assert.doesNotMatch(rule, /green|teal/);
  assert.match(css, /\.ticket-inbox-row-headline \{ display: flex;/);
});
