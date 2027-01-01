// The admin page with its menu, and the widget demo it shows to agents. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { CAMPAIGN, WINDOW_DAYS } from '../functions/_lib/halloween.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r/g, '');
const page = read('bonus-admin.html'), index = read('index.html'), app = read('app.js'), demo = read('widget-demo.js'), bonuses = read('admin-bonuses.js');
const idsOf = (html) => [...html.matchAll(/\sid="(\w+)"/g)].map((match) => match[1]);

// Every id of the page before the menu (1 January 2027, main ba4aa83).
const BEFORE = `
pgSignInCard pgLogins pgSignInStatus pgTestCard pgTestReset ptPlayer ptInquiry ptBanner ptTheme ptNote ptLate ptError ptNoChat ptNoStatus ptNoLevel
ptNoDepartment pgTestFrame pgCard pgReload pgActive pgFormTitle pgForm pgAffects pgBrandMode pgBrands pgStartDay pgStartTime pgEndDay pgEndTime pgNote
pgSave pgCancelEdit pgStatus pgTracking pgFill pgFillText pgFillRun pgFillStatus pgLog pgLogMore pgFrom pgTo pgHistoryRun pgHistory ppCard ppReload
ppStatus ppBody ppCatchUp ppOff ppPlayers ppFilters ppSearch ppGroup ppBrand ppTier ppVip ppFormer ppInquiry ppLastFrom ppLastTo ppSynced ppSync
ppRows ppPages ppTables ppProblems ppLog irCard irReload irFilters irFrom irTo irGroup irBrand irTier irInquiry irUsername irBy1 irBy2 irStatus irBody
irTiles irNote irChart irShown irDownload irRows loadConfigs adminStatus configSection formTitle clearForm bonusForm recordId key label inquiry
sourceTableId sourceBaseToken usernameField brandField dateField displayField rule ruleValueLabel ruleValue selection amountEligible active
listSection configList transferCountCard tcFrom tcTo tc_lc1 tc_lc2 tcRun tcStop tcStatus tcResults tcChat tcChatLicense tcProbe tcProbeOut
exclusionCountCard exFrom exTo ex_lc1 ex_lc2 exRun exStatus exResults missedChatCard mcFrom mcTo mc_lc1 mc_lc2 mcMaintLabel mcMaintOn mcMaintDates
mcMaintFrom mcMaintTo mcRun mcStop mcStatus mcResults transcriptCard trFrom trTo tr_lc1 tr_lc2 trRun trStop trStatus trResults trSave trSaveXlsx
trSaveCsv loadGroups groupLogins groupStatus groupList`.trim().split(/\s+/);

test('nothing of the old page is lost: every id is still there, once', () => {
  const ids = idsOf(page);
  assert.equal(BEFORE.length, 163);
  assert.deepEqual(BEFORE.filter((id) => !ids.includes(id)), []);
  assert.equal(new Set(ids).size, ids.length, 'no id twice');
});

test('every menu line has its page and every page its menu line; the new scripts find what they use', () => {
  const pages = [...page.matchAll(/data-page="(\w+)"/g)].map((match) => match[1]);
  const links = [...page.match(/<nav id="cpLinks"[\s\S]*?<\/nav>/)[0].matchAll(/data-go="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual([...pages].sort(), [...links].sort());
  assert.equal(pages.length, 13);
  const ids = new Set(idsOf(page));
  for (const file of ['admin-nav.js', 'admin-bonuses.js']) {
    const used = [...read(file).matchAll(/el\("(\w+)"\)/g)].map((match) => match[1]);
    assert.ok(used.length > 5);
    assert.deepEqual(used.filter((id) => !ids.has(id)), [], file);
  }
  for (const [, id] of page.matchAll(/aria-controls="(\w+)"/g)) assert.ok(ids.has(id), id);
});

test('no id or class looks like an advert: ad blockers hide those, and the page is empty', () => {
  const files = ['bonus-admin.html', 'bonus-admin.css', 'admin-nav.js', 'admin-bonuses.js', 'bonus-admin.js', 'pg-admin.js', 'profile-admin.js', 'inquiry-admin.js', 'index.html', 'app.js', 'style.css', 'widget-demo.js', 'pg-features.js', 'pg-features.css'];
  for (const file of files) {
    const text = read(file), names = [...text.matchAll(/\b(?:id|class|className)\s*=\s*["'`]([^"'`<>]*)/g)].flatMap((match) => match[1].split(/\s+/));
    if (file.endsWith('.css')) names.push(...[...text.matchAll(/[.#]([a-zA-Z][\w-]*)/g)].map((match) => match[1]));
    assert.deepEqual(names.filter((name) => /^(ads?|adverts?|advertisement|sponsor(ed)?)([-_A-Z]|$)/.test(name)), [], file);
  }
});

// ---- the demo ----
const inline = index.match(/<script>([\s\S]*?)<\/script>\n/)[1];
function head(search) {
  const written = [], window = {};
  vm.runInNewContext(inline, { window, URLSearchParams, location: { search, origin: 'https://site.test', replace() { } }, document: { write: (html) => written.push(html) } });
  return { window, written: written.join('') };
}

test('/?demo=1: the browser is told to block every request before any other script or file', () => {
  const { window, written } = head('?demo=1');
  assert.deepEqual([window.CA_DEMO, window.__AUTO_GREET_NO_BOOT], [true, true]);
  for (const rule of ["default-src 'none'", "connect-src 'none'", "frame-src https://site.test/knowledge/index.html https://site.test/qa/index.html;", "form-action 'none'", 'img-src data: blob:;']) assert.ok(written.includes(rule), rule);
  assert.ok(written.indexOf('Content-Security-Policy') < written.indexOf('widget-demo.js'));
  assert.ok(index.indexOf('CA_DEMO') < index.indexOf('<link') && index.indexOf('CA_DEMO') < index.indexOf('<script src'));
});

test('agents: without demo=1 nothing of the demo is loaded, and the widget in LiveChat is live as always', () => {
  for (const search of ['', '?account=lc1', '?demo=0', '?demo=']) { const { window, written } = head(search); assert.deepEqual([window.CA_DEMO, written], [undefined, ''], search); }
  const line = app.match(/const IS_EMBEDDED_APP = ([^;]+);/)[1];
  const top = {}, embedded = (extra) => { const window = { top, ...extra }; window.self = window; return vm.runInNewContext(line, { window }); };
  assert.equal(embedded({}), true);
  assert.equal(embedded({ CA_DEMO: true }), false, 'the demo in the admin page is never the live widget');
  const window = { fetch: 'real' };
  vm.runInNewContext(demo, { window });
  assert.deepEqual(window, { fetch: 'real' }, 'the file does nothing outside the demo');
});

test('the demo answers every address the widget knows by itself; no request goes out and no saved login is seen', async () => {
  const sent = [];
  const window = { CA_DEMO: true, fetch: (...args) => { sent.push(args); }, open: () => { sent.push('window'); }, localStorage: 'real', sessionStorage: 'real' };
  window.parent = window;
  const context = vm.createContext({ window, URL, Response, Map, Date, Set, JSON, location: { href: 'https://site.test/?demo=1', origin: 'https://site.test' }, addEventListener() { },
    document: { createElement: () => ({}), head: { append() { } }, addEventListener() { } }, MutationObserver: class { observe() { } } });
  vm.runInContext(demo, context);
  const paths = new Set([...(app + read('pg-features.js') + read('auto-greet.js') + read('deployment-refresh.js')).matchAll(/["'`](\/[a-z][\w-]+(?:\.json)?)(?=[?"'`])/g)].map((match) => match[1]));
  assert.ok(paths.size > 40 && paths.has('/lark-record') && paths.has('/lark-claim') && paths.has('/ticket-create') && paths.has('/console-note'));
  for (const path of paths) assert.equal(typeof (await (await window.fetch(path, { method: 'POST', body: '{}' })).json()).ok, 'boolean', path);
  for (const path of ['/lark-record', '/lark-claim', '/ticket-create', '/player-name', '/unknown-tick']) assert.equal((await (await window.fetch(path)).json()).ok, false, `${path}: never says that something was saved`);
  window.open('https://site.test');
  assert.deepEqual(sent, []);
  window.sessionStorage.setItem('ca-livechat-agent-token:lc1', 'x');
  assert.deepEqual([window.sessionStorage.getItem('ca-livechat-agent-token:lc1'), window.localStorage.getItem('ca-livechat-agent-token:lc1'), window.sessionStorage.length], ['x', null, 1], 'its own memory, not the browser\'s');
});

test('Knowledge and QA in the demo lock themselves too: examples only, no request to an address that reads or saves real data', () => {
  const lock = (file, search) => {
    const html = read(file), written = [], window = {};
    const code = html.match(/<script>([\s\S]*?)<\/script>\n/)[1];
    assert.ok(html.indexOf(code) < html.indexOf('<link') && html.indexOf(code) < html.indexOf('src='), `${file}: locked before anything loads`);
    vm.runInNewContext(code, { window, URLSearchParams, addEventListener() { }, location: { search, origin: 'https://site.test' }, document: { write: (text) => written.push(text) } });
    return { window, rule: (name) => written.join('').match(new RegExp(`[";] ?${name} ([^;"]*)`))?.[1], written: written.join('') };
  };
  const knowledge = lock('knowledge/index.html', '?demo=1'), qa = lock('qa/index.html', '?preview=1');
  assert.equal(knowledge.rule('connect-src'), 'https://site.test/knowledge/knowledge.json https://site.test/knowledge/game-tips/data.json', 'two files of the site, nothing live');
  assert.equal(knowledge.rule('img-src'), 'https://site.test/knowledge/ data: blob:');
  assert.equal(qa.rule('connect-src'), "'none'");
  for (const page of [knowledge, qa]) for (const name of ['default-src', 'frame-src', 'form-action', 'base-uri']) assert.equal(page.rule(name), "'none'", name);
  assert.ok(knowledge.window.CA_DEMO);
  // Agents, QA and Leaders: nothing changes.
  for (const [file, search] of [['knowledge/index.html', ''], ['knowledge/index.html', '?demo=0'], ['qa/index.html', '']]) { const page = lock(file, search); assert.deepEqual([page.written, page.window.CA_DEMO], ['', undefined], file); }
  assert.match(read('knowledge/knowledge.js'), /ADMIN=\(\(\)=>\{if\(window\.CA_DEMO\)return false;/, 'no editor in the demo');
  assert.match(demo, /"\/knowledge\/index\.html\?demo=1"/);
  assert.match(app, /frame\.dataset\.src \+ \(previewMode \? "\?preview=1" : ""\)/, 'QA opens with its examples');
});

test('the admin page keeps the demo in a sandbox without its logins, and only listens to that frame', () => {
  const sandbox = page.match(/<iframe id="dmFrame"[^>]*sandbox="([^"]*)"/)[1].split(' ');
  assert.deepEqual(sandbox.sort(), ['allow-forms', 'allow-modals', 'allow-scripts']);
  assert.match(bonuses, /frame\.src = "\/\?demo=1/);
  assert.match(bonuses, /event\.source !== frame\.contentWindow/);
  assert.match(demo, /event\.source !== window\.parent/);
  assert.doesNotMatch(bonuses, /fetch\(|agentToken|savedLiveChatToken/);
});

test('the demo listens to our own admin page only: a message of another website that frames it does nothing', async () => {
  const done = [], parent = {}; let listen;
  const window = { CA_DEMO: true, parent, applyTheme: (theme) => done.push(theme), fetchConfiguredBonusPrograms: () => { done.push('configs'); return new Promise(() => { }); } };
  const context = vm.createContext({ window, URL, Response, location: { href: 'https://site.test/?demo=1', origin: 'https://site.test' }, addEventListener: (type, run) => { if (type === 'message') listen = run; },
    document: { createElement: () => ({}), head: { append() { } }, addEventListener() { } }, MutationObserver: class { observe() { } } });
  vm.runInContext(demo, context);
  const messages = [{ source: 'ca-admin', type: 'theme', theme: 'light' }, { source: 'ca-admin', type: 'configs', configs: [{ key: 'x"><img src=x onerror=alert(1)>' }] }];
  for (const origin of ['https://other.test', 'https://site.test.other.test', 'http://site.test', 'null', '', undefined]) for (const data of messages) listen({ source: parent, origin, data });
  for (const data of messages) listen({ source: {}, origin: 'https://site.test', data });
  assert.deepEqual(done, []);
  for (const data of messages) listen({ source: parent, origin: 'https://site.test', data });
  assert.deepEqual(done, ['light', 'configs'], 'the admin page still works');
  assert.doesNotMatch(app, /data-program="\$\{d\.key\}"/, 'a key is never put into the page as it is');
});

test('all bonuses: every bonus of the widget has its line, and Halloween is over for every brand', () => {
  const keys = [...app.match(/const BONUS_CARD_TONES = \{([\s\S]*?)\};/)[1].matchAll(/(\w+):/g)].map((match) => match[1]);
  const how = [...bonuses.match(/const HOW = \{([\s\S]*?)\n  \};/)[1].matchAll(/^    (\w+):/gm)].map((match) => match[1]);
  assert.deepEqual([...how].sort(), [...keys].sort());
  // New dates for another year: take Halloween out of ENDED in admin-bonuses.js and out of the "delete" in widget-demo.js.
  for (const [brand, { start }] of Object.entries(CAMPAIGN)) assert.ok(Date.parse(start) + WINDOW_DAYS * 86_400_000 <= Date.parse('2026-11-03'), brand);
});
