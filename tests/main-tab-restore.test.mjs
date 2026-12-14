import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// LiveChat reloads the widget when a chat opens after the agent had none. The agent must come back on the tab they
// chose, and a QA sign-in must not throw them onto the QA tab every time.
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const grab = (pattern) => app.match(pattern)[0];
const savedMainTab = grab(/function savedMainTab\(\) \{[\s\S]*?\n\}/);
const applyQaAgent = grab(/function applyQaAgent\(accountKey\) \{[\s\S]*?\n\}/);
const restoreAtLoad = grab(/\{ const tab = savedMainTab\(\);[^\n]*\}/);

function widget({ saved, storageThrows = false } = {}) {
  const store = new Map(saved === undefined ? [] : [['rc-main-tab:default', saved]]);
  const context = vm.createContext({
    activeMainTab: 'customer', MAIN_TAB_SESSION_KEY: 'rc-main-tab:default', qaView: false, agentSigningIn: true,
    sessionStorage: { getItem: (key) => { if (storageThrows) throw new Error('blocked'); return store.get(key) ?? null; } },
    setCurrentLiveChatAccount() {}, updateAgentBadge() {}, syncMainTabs() {}, logDiagnostic() {},
    document: { getElementById: () => null },
  });
  vm.runInContext(`${savedMainTab}\n${applyQaAgent}\n${restoreAtLoad}`, context);
  const atLoad = context.activeMainTab;
  vm.runInContext('applyQaAgent("lc1")', context);
  return { atLoad, afterQaSignIn: context.activeMainTab, qaView: context.qaView };
}

test('with no saved tab the widget opens on Retention and a QA sign-in opens the QA tab, as before', () => {
  assert.deepEqual(widget(), { atLoad: 'customer', afterQaSignIn: 'unknownChats', qaView: true });
});

test('a reload keeps the agent on the tab they were on, and a QA sign-in does not move them', () => {
  for (const tab of ['customer', 'blast', 'tickets', 'knowledge']) {
    assert.deepEqual(widget({ saved: tab }), { atLoad: tab, afterQaSignIn: tab, qaView: true }, tab);
  }
});

test('a saved QA tab is only reopened once the QA role is confirmed by sign-in', () => {
  assert.deepEqual(widget({ saved: 'unknownChats' }), { atLoad: 'customer', afterQaSignIn: 'unknownChats', qaView: true });
});

test('an unknown saved value or blocked storage falls back to the defaults', () => {
  assert.deepEqual(widget({ saved: 'nonsense' }), { atLoad: 'customer', afterQaSignIn: 'unknownChats', qaView: true });
  assert.deepEqual(widget({ storageThrows: true }), { atLoad: 'customer', afterQaSignIn: 'unknownChats', qaView: true });
});

test('every tab click is saved, so there is something to restore', () => {
  const selectMainTab = grab(/function selectMainTab\(tab\) \{[\s\S]*?\n\}/);
  assert.match(selectMainTab, /sessionStorage\.setItem\(MAIN_TAB_SESSION_KEY, activeMainTab\)/);
});
