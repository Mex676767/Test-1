// The widget's own code for stored and renewed LiveChat logins, cut out of app.js for the tests that run it.
import { readFileSync } from 'node:fs';

export const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
export const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
export const constLine = (name) => app.match(new RegExp(`const ${name} = [^\\n]*;`))[0];
export const loginCode = [constLine('LIVECHAT_RENEW_KEY'), constLine('liveChatRenewals'), constLine('AGENT_LOGIN_RETRY_MS'), constLine('AGENT_LOGIN_QUIET_MS'),
  ...['storeLiveChatLogin', 'liveChatRenewKey', 'forgetLiveChatRenewal', 'endLiveChatRenewal', 'renewLiveChatLogin', 'renewLiveChatLoginNow'].map(fn)].join('\n');
