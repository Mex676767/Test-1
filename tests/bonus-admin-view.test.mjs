// Bonus setup on the admin page: always open below the test card, never in the agents' widget, never reloaded by a redraw.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { app, fn } from './login-code.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function page({ previewMode, activeMainTab = 'customer' }) {
  const content = { offsetHeight: 2400 };
  const frame = { src: '', loads: [], style: {}, dataset: { src: '/bonus-admin.html?embedded=1' }, addEventListener: (_type, run) => frame.loads.push(run), contentDocument: { querySelector: (sel) => (sel === '.bonus-admin-shell' ? content : null) } };
  const view = { hidden: true, querySelector: () => frame };
  const observers = [];
  const context = vm.createContext({ previewMode, activeMainTab, document: { getElementById: (id) => (id === 'bonusAdminView' ? view : null) }, ResizeObserver: class { constructor(run) { observers.push(run); } observe() { } } });
  vm.runInContext(fn('showBonusAdmin'), context);
  return { view, frame, content, observers, show: (tab) => { if (tab) context.activeMainTab = tab; vm.runInContext('showBonusAdmin()', context); } };
}

test('admin page: open without a click, as tall as its content, and loaded once', () => {
  const p = page({ previewMode: true });
  p.show();
  assert.deepEqual([p.view.hidden, p.frame.src], [false, '/bonus-admin.html?embedded=1']);
  p.frame.loads[0]();
  assert.equal(p.frame.style.height, '2400px');
  p.content.offsetHeight = 3100; p.observers[0]();
  assert.equal(p.frame.style.height, '3100px', 'a longer list makes the page longer');
  p.show('blast');
  assert.equal(p.view.hidden, true, 'only under the Retention tab');
  p.content.offsetHeight = 0; p.observers[0]();
  assert.equal(p.frame.style.height, '3100px', 'a hidden page keeps its height');
  p.show('customer');
  assert.deepEqual([p.view.hidden, p.frame.loads.length], [false, 1], 'coming back does not reload it');
});

test('the agents\' widget never shows or loads it', () => {
  const p = page({ previewMode: false });
  p.show();
  assert.deepEqual([p.view.hidden, p.frame.src], [true, '']);
});

test('it is outside the chat list, starts hidden, and the dropdown is gone', () => {
  assert.match(html, /<main id="chatList"[^>]*><\/main>\s*<section id="bonusAdminView"[^>]* hidden>/);
  assert.doesNotMatch(app, /<details class="bonus-admin-embed"|Bonus Setup Admin/);
});
