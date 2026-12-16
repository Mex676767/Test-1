import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = app.indexOf('// Follow up from an archived chat');
const CODE = `let archivedView = null; const archivedFollowUps = new Map();\n${app.slice(start, app.indexOf('function applyProfile(', start))}`;
const URL_NEW = 'https://my.livechatinc.com/chats/CHAT1/NEW1';
const ARCHIVED = { source: 'archives', chat: { id: 'OLD1', chat_id: 'CHAT1' } };

// Fakes only: the server's answer is given by the test.
function widget({ answer = { ok: true, url: URL_NEW, resumed: true }, token = 'tok', previewMode = false } = {}) {
  const calls = [], timers = [];
  const panel = { hidden: true, innerHTML: '', addEventListener: (_, run) => { panel.click = () => run({ target: { closest: (q) => (panel.innerHTML.includes('data-archived-follow-up') && q === '[data-archived-follow-up]' ? {} : null) } }); } };
  const context = vm.createContext({
    Map, JSON, String, Error, previewMode, activeMainTab: 'customer', currentLiveChatAccount: 'lc1',
    document: { getElementById: (id) => (id === 'archivedFollowUp' ? panel : null) },
    liveChatAgentTokens: () => (token ? { lc1: token } : {}),
    archiveUrlFor: (id) => `https://my.livechatinc.com/archives/${id}`,
    escapeHtml: (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    setTimeout: (run) => timers.push(run),
    fetch: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { json: async () => (typeof answer === 'function' ? answer() : answer) }; },
  });
  vm.runInContext(CODE, context);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { panel, calls, timers, context, view: (p) => context.setArchivedView(p), press: async () => { panel.click(); await settle(); } };
}

test('the button shows only for an archived chat on the Retention tab, never in the preview', () => {
  const w = widget();
  for (const profile of [null, {}, { source: 'chats', chat: { id: 'T' } }, { source: 'customers', chat: { id: 'T' } }, { source: 'archives' }]) { w.view(profile); assert.equal(w.panel.hidden, true); }
  w.view(ARCHIVED);
  assert.equal(w.panel.hidden, false);
  assert.match(w.panel.innerHTML, /Follow up with customer/);
  w.context.activeMainTab = 'tickets'; w.context.renderArchivedFollowUp();
  assert.equal(w.panel.hidden, true);
  const preview = widget({ previewMode: true });
  preview.view(ARCHIVED);
  assert.equal(preview.panel.hidden, true);
  assert.match(app, /function applyProfile\(profile\) \{[^}]*setArchivedView\(profile\);/, 'every profile change updates it');
});

test('its variables exist before anything that can draw the tabs', () => {
  const declared = app.indexOf('let archivedView = null;');
  assert.ok(declared > 0 && declared < app.indexOf('\nfunction syncMainTabs('));
  assert.ok(declared - app.indexOf('let activeMainTab') < 400, 'next to activeMainTab, which syncMainTabs needs too');
});

test('a press reopens the chat once as the agent, needs no ticket and writes nothing else', async () => {
  const w = widget();
  w.view(ARCHIVED);
  w.panel.click();
  assert.match(w.panel.innerHTML, /disabled/, 'busy while it opens');
  await w.press();
  assert.deepEqual(w.calls, [{ url: '/ticket-followup', body: { accountKey: 'lc1', agentToken: 'tok', link: 'https://my.livechatinc.com/chats/CHAT1/OLD1' } }]);
  assert.match(w.panel.innerHTML, /Chat reopened/);
  assert.ok(w.panel.innerHTML.includes(URL_NEW));
  w.timers[0]();
  assert.match(w.panel.innerHTML, /Follow up with customer/, 'the button comes back later');
});

test('without a chat ID the archive link is used; an ongoing chat says it is already open', async () => {
  const w = widget({ answer: { ok: true, url: URL_NEW, resumed: false } });
  w.view({ source: 'archives', chat: { id: 'OLD1' } });
  await w.press();
  assert.equal(w.calls[0].body.link, 'https://my.livechatinc.com/archives/OLD1');
  assert.match(w.panel.innerHTML, /already open/);
});

test('a refusal and a missing login are shown and can be tried again', async () => {
  const w = widget({ answer: { ok: false, error: 'This chat is in your <b>other</b> workspace.' } });
  w.view(ARCHIVED);
  await w.press();
  assert.match(w.panel.innerHTML, /role="alert">Follow up: This chat is in your &lt;b>other/);
  assert.match(w.panel.innerHTML, /data-archived-follow-up >/, 'enabled again');
  const out = widget({ token: '' });
  out.view(ARCHIVED);
  await out.press();
  assert.equal(out.calls.length, 0);
  assert.match(out.panel.innerHTML, /Connect LiveChat/);
});

test('an answer that arrives after the agent moved to another chat is not shown there', async () => {
  let release;
  const w = widget({ answer: () => new Promise((resolve) => { release = () => resolve({ ok: true, url: URL_NEW, resumed: true }); }) });
  w.view(ARCHIVED);
  await w.press();
  w.view({ source: 'archives', chat: { id: 'OLD2', chat_id: 'CHAT2' } });
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.doesNotMatch(w.panel.innerHTML, /Chat reopened/);
  w.view(ARCHIVED);
  assert.match(w.panel.innerHTML, /Chat reopened/);
});
