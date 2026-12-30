// The widget's own code for saves that are not in Lark yet, for tests that run a part of app.js by itself.
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const from = app.indexOf('const UNSAVED_CASES_KEY'), to = app.indexOf('function scheduleRecordRetry(');
if (from < 0 || to < from) throw new Error('the unsaved-case code was not found in app.js');
export const UNSAVED_CODE = app.slice(from, to).replace('setInterval(sendUnsavedCases, 5_000);', '')
  + app.match(/function anyClaimed\(s\) \{.*\}\n/)[0];
