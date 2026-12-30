// Is a bonus claimed on this Customer Approaching row? The claim log knows, also when the row itself stayed empty.
import { searchPage } from './lark.js';
import { text } from './case-context.js';
import { askClaimServer, claimServerOn, sendWaiting } from './claim-server.js';

export const CLAIM_CHECK_FAILED = 'The claim log could not be checked just now, so the row was kept. Try again in a minute.';
const NAMES = ['CA Record ID', 'Program', 'Inquiry', 'Amount', 'Claim Time'];

// { [record id]: { open: [{ program, inquiry, cents, at }], undone } }, only for rows the claim log knows; null = could not be checked.
// open: claims that no undo took back. undone: an undo was pressed on this row. waiting: first send the lines the site still holds.
export async function claimsOnCases(env, recordIds, { waiting = false, timeout = 5_000 } = {}) {
  const cases = [...new Set(recordIds.filter(Boolean).map(String))].slice(0, 200);
  if (!cases.length) return {};
  if (claimServerOn(env)) {
    if (waiting) await sendWaiting(env);
    const answer = await askClaimServer(env, 'caseclaims', { cases }, timeout);
    return answer && !answer.refused && answer.cases ? answer.cases : null;
  }
  // A site without the claim database: its Base table, for one row at a time.
  const table = env?.LARK_TABLE_BONUS_CLAIM_LOG;
  if (!table || cases.length > 1) return {};
  try {
    const { items, next } = await searchPage(table, [{ field_name: 'CA Record ID', operator: 'is', value: cases }], { pageSize: 100, fieldNames: NAMES });
    if (next) return null;
    const programs = new Map();
    for (const { fields = {} } of items) {
      const program = text(fields.Program).replace(/^undo:/, ''), cents = Math.round((Number(text(fields.Amount)) || 0) * 100), one = programs.get(program) || { program, inquiry: '', cents: 0, at: 0 };
      one.cents += cents;
      if (cents > 0) Object.assign(one, { inquiry: text(fields.Inquiry), at: Number(text(fields['Claim Time'])) || 0 });
      programs.set(program, one);
    }
    return items.length ? { [cases[0]]: { open: [...programs.values()].filter((one) => one.cents > 0), undone: items.some(({ fields }) => /^undo:/.test(text(fields?.Program))) } } : {};
  } catch (_) { return null; }
}

export const claimText = ({ inquiry, program, cents }) => `${inquiry || program}${cents ? ` RM${cents / 100}` : ''}`;
export const claimsText = (open) => open.map(claimText).join(' and ');
