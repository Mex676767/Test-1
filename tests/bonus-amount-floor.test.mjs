import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (name) => {
  const match = app.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `found ${name} in app.js`);
  return match[0];
};
const consts = [
  app.match(/const RISK_PLAYER_CAPS = \{[^}]*\};/)[0],
  app.match(/const ELIGIBLE_PATTERN = [^\n]*;/)[0],
  app.match(/const PASS_VALUE_PATTERN = [^\n]*;/)[0],
  app.match(/const AMOUNT_PATTERN = [^\n]*;/)[0],
  app.match(/const DATE_PATTERN = new RegExp\(\[[\s\S]*?\]\.join\("\|"\), "gi"\);/)[0],
].join('\n');
const escapeHtml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const lib = vm.runInContext(
  `${consts}\n${['floorBonusAmount', 'extractAmountNumber', 'graceClaimAmount', 'graceTerms', 'riskPlayerCalculation', 'formatTicketMeta'].map(fn).join('\n')}
  ({ floorBonusAmount, extractAmountNumber, graceClaimAmount, graceTerms, riskPlayerCalculation, formatTicketMeta })`,
  vm.createContext({ String, Number, Math, escapeHtml }),
);

test('amounts are rounded down to whole ringgit', () => {
  assert.equal(lib.floorBonusAmount('49.77'), '49');
  assert.equal(lib.floorBonusAmount(49.99), '49');
  assert.equal(lib.floorBonusAmount('49'), '49');
  assert.equal(lib.floorBonusAmount('1,234.56'), '1234');
  assert.equal(lib.floorBonusAmount(''), '');
  assert.equal(lib.floorBonusAmount('abc'), '');
  assert.equal(lib.floorBonusAmount(0.29 * 100), '29', 'floating-point 28.999… still counts as 29');
});

test('claimed amounts taken from the bonus text are rounded down', () => {
  assert.equal(lib.extractAmountNumber('RM49.77'), '49');
  assert.equal(lib.extractAmountNumber('Eligible - RM 108.50'), '108');
  assert.equal(lib.extractAmountNumber('58.9'), '58');
  assert.equal(lib.graceClaimAmount('Pass - Deposit 500 - Bonus 58.80'), '58');
  assert.equal(lib.graceTerms('Pass - Deposit 500.50 - Bonus 58.80').bonus, '58');
  assert.equal(lib.graceTerms('Pass - Deposit 500.50 - Bonus 58.80').required, 500.5, 'the required deposit is not a bonus and is not rounded');
});

test('Risk Player claim is rounded down', () => {
  const r = lib.riskPlayerCalculation('Eligible · 30%', '333');
  assert.equal(r.valid, true);
  assert.equal(r.claim, 99);
  assert.equal(r.formattedClaim, '99');
  assert.equal(lib.riskPlayerCalculation('Eligible · 30%', '2000').formattedClaim, '288', 'cap unchanged');
  assert.equal(lib.riskPlayerCalculation('Eligible · 20%', '2').valid, false, 'a claim that rounds down to RM0 is not claimable');
});

test('bonus amounts shown on the card are rounded down', () => {
  const html = lib.formatTicketMeta('Eligible RM49.77');
  assert.match(html, /RM49</);
  assert.doesNotMatch(html, /49\.77/);
  assert.match(lib.formatTicketMeta('Pass - Bonus 58.8'), /Bonus 58</);
});

test('birthday amount is shown and claimed rounded down', () => {
  assert.match(app, /Bonus amount RM\$\{floorBonusAmount\(check\.amount\)\}/);
  assert.match(app, /· RM\$\{floorBonusAmount\(check\.amount\)\}`/);
  assert.match(app, /askAtlName\(floorBonusAmount\(check\.amount\)\)/);
  assert.equal(lib.extractAmountNumber(`RM${49.77}`), '49');
});

test('the server writes Released amount rounded down too', async () => {
  const src = readFileSync(new URL('../functions/lark-record.js', import.meta.url), 'utf8');
  const extractAmount = vm.runInContext(`${src.match(/function extractAmount\([^)]*\) \{[\s\S]*?\n\}/)[0]}\nextractAmount`, vm.createContext({ String, Number, Math }));
  assert.equal(extractAmount('RM49.77'), 49);
  assert.equal(extractAmount('49.77'), 49);
  assert.equal(extractAmount('58'), 58);
  assert.equal(extractAmount(''), null);
});
