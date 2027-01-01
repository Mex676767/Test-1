// In a normal browser the site is the admin page, whatever the address says; the old page with the test card is not online any more. Agents in LiveChat are never sent away.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r/g, '');
const html = read('index.html'), app = read('app.js'), admin = read('bonus-admin.html');
const inline = html.match(/<script>([\s\S]*?)<\/script>\n/)[1];

function open(search, { inLiveChat = false } = {}) {
  const went = [], window = {};
  window.self = window; window.top = inLiveChat ? {} : window;
  vm.runInNewContext(inline, { window, URLSearchParams, location: { search, origin: 'https://site.test', replace: (to) => went.push(to) }, document: { write() { } } });
  return went;
}

test('a browser always gets the admin page: no address opens the old page with the test card', () => {
  for (const search of ['', '?preview=1', '?ticketDemo=1', '?department=qa', '?account=lc1', '?agentLogin=0', '?demo=0', '?demo=1x']) assert.deepEqual(open(search), ['/bonus-admin.html'], search);
  assert.doesNotMatch(admin, /href="\/|>Test preview</);
});

test('inside LiveChat the widget always stays, whatever its address', () => {
  for (const search of ['', '?account=lc1', '?account=lc2&agentLogin=0', '?preview=1']) assert.deepEqual(open(search, { inLiveChat: true }), [], search);
});

test('the demo for agents stays', () => {
  assert.deepEqual(open('?demo=1&ticketDemo=1'), []);
});

test('the two pages are apart: the admin page is nowhere inside the widget, and it runs before anything else of the widget', () => {
  assert.doesNotMatch(html.replace(inline, ''), /bonus-admin/);
  assert.doesNotMatch(app, /bonus-admin\.html|bonusAdminView|showBonusAdmin/);
  assert.ok(html.indexOf('location.replace') < html.indexOf('<link') && html.indexOf('location.replace') < html.indexOf('<script src="vendor/'));
});
