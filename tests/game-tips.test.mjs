import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'knowledge', 'game-tips');
const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
const source = fs.readFileSync(path.join(root, 'knowledge', 'game-tips.js'), 'utf8');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(source, sandbox);
const { gtNextSpin, gtDay, gtPool, gtToday, gtCompose, gtSentences, GT_TYPES, GT_LANGS, GT_FOOTER } = sandbox.module.exports;

const LANGS = ['en', 'ms', 'zh'];
const EMOJI = /\p{Extended_Pictographic}/gu;
const allText = () => JSON.stringify({ tips: data.tips, parts: data.parts });
const days = Array.from({ length: 60 }, (_, i) => new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10));
const seq = (seed) => { let x = seed; return () => { x = (x * 16807) % 2147483647; return (x - 1) / 2147483646; }; };

test('the game lists match the proposal', () => {
  assert.equal(data.groups.TC.length, 88);
  for (const brand of ['TC', 'Zyra']) for (const g of data.groups[brand]) assert.ok(g.hd, `${brand} ${g.name} has a 1080p picture`);
  assert.equal(data.groups.Zyra.length, 30);
  for (const brand of ['TC', 'Zyra']) assert.equal(data.groups[brand].filter((g) => g.familiar).length, 10);
});

test('every game has a known type and an icon file that exists', () => {
  for (const g of [...data.groups.TC, ...data.groups.Zyra]) {
    assert.ok(GT_TYPES[g.type], g.name);
    assert.ok(g.icon && fs.existsSync(path.join(dir, g.icon)), g.name);
  }
});

test('1080p pictures exist, are 1920 x 1080, and the Image button copies them', () => {
  const jpegSize = (buf) => { for (let i = 2; i < buf.length;) { const m = buf[i + 1], len = buf.readUInt16BE(i + 2); if (m >= 0xc0 && m <= 0xc2) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)]; i += 2 + len; } return null; };
  const hd = data.groups.TC.filter((g) => g.hd);
  assert.ok(hd.length >= 21, `${hd.length} games with a 1080p picture`);
  for (const g of hd) assert.deepEqual(jpegSize(fs.readFileSync(path.join(dir, g.hd))), [1920, 1080], g.name);
  assert.match(source, /im\.src='game-tips\/'\+\(g\.hd\|\|g\.icon\)/);
});

test('Shuffle shows other games; spin 0 stays the shared daily pick', () => {
  for (const brand of ['TC', 'Zyra']) {
    const day = '2026-12-13', base = gtToday(data, {}, brand, day);
    assert.deepEqual(gtToday(data, {}, brand, day, 0).list.map((g) => g.name), base.list.map((g) => g.name));
    const seen = new Set([base.pick.name]);
    let spin = 0;
    for (let i = 0; i < 10; i++) {
      const next = gtNextSpin(data, {}, brand, day, spin), t = gtToday(data, {}, brand, day, next);
      assert.ok(next > spin);
      assert.notEqual(t.pick.name, gtToday(data, {}, brand, day, spin).pick.name, `${brand} shuffle ${i} repeated the pick`);
      assert.equal(t.spin, next);
      assert.equal(new Set(t.list.map((g) => g.name)).size, t.list.length, 'no game twice in one list');
      if (t.anchor) assert.equal(t.anchor.type, t.pick.type);
      seen.add(t.pick.name); spin = next;
    }
    assert.ok(seen.size >= 6, `${brand}: ${seen.size} different picks in 10 shuffles`);
  }
  assert.match(source, /button\('g-shuffle','Shuffle'/);
});

test('Shuffle goes through every game of the brand before any game repeats', () => {
  for (const brand of ['TC', 'Zyra']) {
    const day = '2026-12-13', pool = data.groups[brand], rounds = Math.floor(pool.length / 3);
    const seen = [];
    for (let s = 1; s <= rounds; s++) seen.push(...gtToday(data, {}, brand, day, s).list.map((g) => g.name));
    assert.equal(new Set(seen).size, seen.length, `${brand}: a game repeated before the list ran out`);
    let s = rounds + 1;
    while (seen.length < pool.length) { for (const g of gtToday(data, {}, brand, day, s++).list) if (!seen.includes(g.name)) seen.push(g.name); }
    assert.equal(new Set(seen).size, pool.length, `${brand}: every game comes up`);
    assert.notDeepEqual(gtToday(data, {}, brand, '2026-12-14', 1).list.map((g) => g.name), gtToday(data, {}, brand, day, 1).list.map((g) => g.name), 'a new order each day');
  }
});

test('no two games share an icon file', () => {
  for (const brand of ['TC', 'Zyra']) {
    const icons = data.groups[brand].map((g) => g.icon);
    assert.equal(new Set(icons).size, icons.length, brand);
  }
  assert.notEqual(data.groups.TC.find((g) => g.name === 'Mahjong Hit').icon, data.groups.TC.find((g) => g.name === 'Mahjong Hit+').icon);
});

test('every game type has tips in all three languages', () => {
  for (const lang of LANGS) for (const type of Object.keys(GT_TYPES)) assert.ok(data.tips[lang][type]?.length >= 5, `${lang} ${type}`);
});

test('tips only: no payout, winner or player-count lines, no amounts', () => {
  for (const lang of LANGS) assert.deepEqual(Object.keys(data.parts[lang]).sort(), ['bridge', 'close', 'from', 'open', 'pick', 'tip']);
  const text = allText();
  assert.doesNotMatch(text, /\bRM\s?\d|\{(bet|win|w|p|x)\}/);
});

test('Message view makes the message on opening, with Generate again to change it', () => {
  assert.match(source, /function gtMessageView\(today\)\{[\s\S]{0,200}if\(!GT\.message\)GT\.message=gtCompose\(/);
  assert.match(source, /button\('g-generate','Generate again'/);
});

test('every game type has at least 15 different tips in each language', () => {
  for (const lang of ['en', 'ms', 'zh']) for (const type of Object.keys(GT_TYPES)) {
    const list = data.tips[lang][type];
    assert.ok(list.length >= 15, `${lang} ${type}: ${list.length} tips`);
    assert.equal(new Set(list).size, list.length, `${lang} ${type} has a repeated tip`);
  }
});

test('QA rules: every tip is one or two sentences (v3 tips, 25 Dec 2026), and no line has luck talk', () => {
  for (const lang of ['en', 'ms', 'zh']) {
    for (const type of Object.keys(GT_TYPES)) for (const t of data.tips[lang][type]) assert.ok(gtSentences(t, lang).length <= 2, `${lang} ${type}: ${t}`);
    for (const list of Object.values(data.parts[lang])) for (const s of [].concat(list)) assert.doesNotMatch(s, /\bluck|rezeki|好运|运气|转运/i, s);
  }
});

test('no line promises a win', () => {
  assert.doesNotMatch(allText(), /sure win|confirm menang|pasti menang|guarantee|jamin|保证|一定赢|稳赢/i);
});

test('the day is the Malaysia day', () => {
  assert.equal(gtDay(Date.parse('2026-12-13T15:59:00Z')), '2026-12-13');
  assert.equal(gtDay(Date.parse('2026-12-13T16:00:00Z')), '2026-12-14');
});

test("today's pick is the same for everyone on a day", () => {
  for (const brand of ['TC', 'Zyra']) {
    const a = gtToday(data, {}, brand, '2026-12-13'), b = gtToday(data, {}, brand, '2026-12-13');
    assert.equal(a.pick.name, b.pick.name);
    assert.deepEqual(a.list.map((g) => g.name), b.list.map((g) => g.name));
  }
});

test('a "plays like" link is only made between games of the same type', () => {
  let linked = 0, known = 0;
  for (const brand of ['TC', 'Zyra']) for (const day of days) {
    const t = gtToday(data, {}, brand, day);
    if (t.anchor) { linked++; assert.equal(t.pick.type, t.anchor.type); assert.ok(t.anchor.familiar); assert.ok(!t.pick.familiar); }
    else { known++; assert.ok(t.pick.familiar); }
    assert.equal(new Set(t.list.map((g) => g.name)).size, t.list.length);
  }
  assert.ok(linked > 10 && known > 10, `${linked} linked, ${known} well-known`);
});

test('an added game joins the rotation only from its start day', () => {
  const config = { games: [{ brand: 'Zyra', name: 'New Game', provider: 'JL', type: 'A', familiar: true, from: '2026-12-14' }], providers: {} };
  assert.ok(!gtPool(data, config, 'Zyra', '2026-12-13').some((g) => g.name === 'New Game'));
  assert.ok(gtPool(data, config, 'Zyra', '2026-12-14').some((g) => g.name === 'New Game'));
  assert.ok(!gtPool(data, config, 'TC', '2026-12-14').some((g) => g.name === 'New Game'));
});

test('an added game with a built-in name does not appear twice', () => {
  const name = data.groups.TC[0].name;
  const config = { games: [{ brand: 'TC', name, provider: 'JL', type: 'A', familiar: false, from: '2026-01-01' }] };
  assert.equal(gtPool(data, config, 'TC', '2026-12-13').filter((g) => g.name === name).length, 1);
});

test('generated messages keep to the QA rules', () => {
  let n = 0;
  for (const brand of ['TC', 'Zyra']) for (const day of days.slice(0, 20)) for (const lang of LANGS) {
    const today = gtToday(data, {}, brand, day);
    const { bubbles } = gtCompose(data, {}, today, lang, seq(++n));
    assert.ok(bubbles.length >= 2);
    assert.ok((bubbles.join('').match(EMOJI)?.length ?? 0) <= 1, 'at most one emoji in the message');
    for (const b of bubbles) {
      assert.equal(gtSentences(b.replace(EMOJI, '').trim(), lang).length, 1, `one sentence per bubble: ${b}`);
      assert.doesNotMatch(b, /\{|\}|RM\s?\d/, b);
    }
    assert.ok(bubbles.some((b) => b.includes(today.pick.name)), 'names the game');
  }
});

test('the provider is named whenever it is known', () => {
  const today = { pick: { name: 'Super Ace', provider: 'JL', type: 'A' }, anchor: null, list: [] };
  const { bubbles } = gtCompose(data, {}, today, 'en', seq(7));
  assert.ok(bubbles.some((b) => b.includes('Super Ace from JILI')));
  const unnamed = { pick: { name: 'Odd Game', provider: 'AA', type: 'A' }, anchor: null, list: [] };
  assert.ok(gtCompose(data, { providers: { AA: 'Advant Play' } }, unnamed, 'en', seq(7)).bubbles.some((b) => b.includes('Odd Game from Advant Play')));
});

test('the card offers only BM, English and Chinese', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(GT_LANGS)), [['en', 'EN'], ['ms', 'BM'], ['zh', '中文']]);
  for (const part of [data.tips, data.parts]) assert.deepEqual(Object.keys(part).sort(), ['en', 'ms', 'zh']);
  assert.doesNotMatch(JSON.stringify(data), /indonesia|bahasa indonesia|\bid-ID\b/i);
  const knowledge = fs.readFileSync(path.join(root, 'knowledge', 'knowledge.js'), 'utf8');
  assert.match(knowledge, /const LANG_LABELS=\{en:'EN',ms:'BM',zh:'中文'\};/);
});

test('the footer reads "Reply in BM, English or Chinese. Never promise a win."', () => {
  assert.equal(GT_FOOTER, 'Reply in BM, English or Chinese. Never promise a win.');
  assert.match(source, /class="gt-footer">\$\{esc\(GT_FOOTER\)\}/);
  assert.doesNotMatch(source.replace(/\/\*[\s\S]*?\*\//g, ''), /indonesia/i, 'no Indonesian rule or option in the card');
});

test('every message bubble has its own Copy button', () => {
  assert.match(source, /GT\.message\.bubbles\.map\(\(s,i\)=>`<button type="button" class="reply-bubble" data-action="g-copy-bubble" data-i="\$\{i\}"/);
});

test('agents see the card (switched on 13 Dec 2026) and the release was bumped with it', () => {
  assert.match(source, /const GAME_TIPS_LIVE=true;/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'widget-release.json'), 'utf8')).release >= '20261213-1');
});
