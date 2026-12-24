import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const { displayDate, monthDays, shiftMonth, shiftDayByMonth, klToday } = vm.runInNewContext(`${read('admin-controls.js')}; AdminControls`, {});

test('calendar days: six weeks from Sunday, leap years and year ends', () => {
  const december = monthDays('2026-12');
  assert.deepEqual([december.length, december[0], december[2], december[41]], [42, '2026-11-29', '2026-12-01', '2027-01-09']);
  assert.ok(monthDays('2028-02').includes('2028-02-29'));
  assert.deepEqual([shiftMonth('2026-12', 1), shiftMonth('2026-01', -1), shiftMonth('2026-12', -12)], ['2027-01', '2025-12', '2025-12']);
  assert.deepEqual([shiftDayByMonth('2026-01-31', 1), shiftDayByMonth('2026-12-24', 1)], ['2026-02-28', '2027-01-24']);
});

test('dates show as day/month/year, an empty one as nothing; today is the Kuala Lumpur day', () => {
  assert.deepEqual([displayDate('2026-12-19'), displayDate(''), displayDate('x')], ['19/12/2026', '', '']);
  assert.equal(klToday(Date.parse('2026-12-24T16:30:00Z')), '2026-12-25');
});

test('the custom controls load before the scripts that fill the fields in', () => {
  const scripts = [...read('bonus-admin.html').matchAll(/<script src="([\w-]+\.js)/g)].map((match) => match[1]);
  assert.equal(scripts[0], 'admin-controls.js');
  assert.ok(scripts.includes('missed-chat-admin.js'));
});
