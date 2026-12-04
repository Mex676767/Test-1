import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { normalizeInquiries } from '../functions/_lib/inquiries.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const source = app.match(/function normalizeInquiryOptions\(options\) \{[\s\S]*?\n\}/)[0];
const client = vm.runInNewContext(`${source}; normalizeInquiryOptions`);

test('old and new Ang Pao choices collapse without changing unrelated inquiries', () => {
  const input = ['Ang Pao', 'TOP P&L', 'Angpao request', 'Reload - Ang Pao', 'Free Spin'];
  const expected = ['Reload - Ang Pao', 'TOP P&L', 'Free Spin'];
  assert.deepEqual(normalizeInquiries(input), expected);
  assert.deepEqual(Array.from(client(input)), expected);
  assert.deepEqual(input, ['Ang Pao', 'TOP P&L', 'Angpao request', 'Reload - Ang Pao', 'Free Spin']);
});

test('fallback offers one canonical Ang Pao inquiry; eligibility stays unchanged', () => {
  const fallback = vm.runInNewContext(app.match(/let inquiryOptions = \[[\s\S]*?\];/)[0] + '; inquiryOptions');
  assert.equal(fallback.filter(x => x === 'Reload - Ang Pao').length, 1);
  assert.ok(!fallback.includes('Ang Pao') && !fallback.includes('Angpao request'));
  assert.match(app, /specialReload: "Reload - Ang Pao"/);
  assert.match(app, /Eligible Angpao/);
});
