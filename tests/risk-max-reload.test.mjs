import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// The Risk Player card tells the agent the reload that reaches the maximum bonus.
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const context = vm.createContext({ Number, String, Math });
vm.runInContext([
  app.match(/const RISK_PLAYER_CAPS = [^\n]+/)[0], app.match(/const RISK_PLAYER_MAX_RELOAD = [^\n]+/)[0],
  app.match(/function riskPlayerCalculation\([^)]*\) \{[\s\S]*?\n\}/)[0],
  'this.out = { caps: RISK_PLAYER_CAPS, max: RISK_PLAYER_MAX_RELOAD, calc: riskPlayerCalculation };',
].join('\n'), context);
const { caps, max, calc } = context.out;

test('the reload for the maximum is RM940 at 20%, RM960 at 30% and RM970 at 40%', () => {
  assert.deepEqual({ ...max }, { 20: 940, 30: 960, 40: 970 });
});

test('that reload gives exactly the maximum bonus, and RM1 less gives less', () => {
  for (const percentage of [20, 30, 40]) {
    assert.equal(calc(`${percentage}%`, String(max[percentage])).claim, caps[percentage]);
    assert.ok(calc(`${percentage}%`, String(max[percentage] - 1)).claim < caps[percentage]);
    assert.equal(calc(`${percentage}%`, String(max[percentage] + 500)).claim, caps[percentage], 'more reload gives no more bonus');
  }
});

test('the card shows it beside the percentage and the maximum', () => {
  assert.ok(app.includes('`${riskCalculation.percentage}% · Max RM${riskCalculation.cap} · reload RM${RISK_PLAYER_MAX_RELOAD[riskCalculation.percentage]} to get the max`'));
});
