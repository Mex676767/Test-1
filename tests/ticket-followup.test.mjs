import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = app.indexOf('// Ticket follow-up: opens');
const CODE = app.slice(start, app.indexOf('setInterval(pollFollowUps', start));
const fn = (name) => app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const LINK = 'https://my.livechatinc.com/chats/CHAT1/OLD1';
const NEW = 'https://my.livechatinc.com/chats/CHAT1/NEW1';

function widget({ replies = {}, popup = true, token = 'tok', state = {} } = {}) {
  const calls = { fetches: [], toasts: [], status: [], tab: null };
  const storage = new Map();
  const context = vm.createContext({
    Date, JSON, Object, String, Number, Promise, Set,
    state: { chat: { ticketRecord: { ref: 'TK2612110001', fields: {}, comments: [] }, escalation: {}, inquiry: [], claimedPrograms: {} }, ...state },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    document: { hidden: false }, activeChats: [], selectedAgent: 'Mathis', currentLiveChatAccount: 'lc1',
    liveChatAgentTokens: () => (token ? { lc1: token } : {}), storedTicketEmail: () => 'me@x.com',
    escapeHtml: (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    renderTicketSlot() {}, saveState() {}, setStatus: (text) => calls.status.push(text), showChatToast: (text) => calls.toasts.push(text),
    ticketTitle: () => 'DP NOT CREDITED', ticketNoteRemember: (ref) => { calls.mine = ref; }, loadTicketStatus: async () => {},
    window: { open: () => { if (!popup) return null; calls.tab = { location: {}, close() { calls.tab.closed = true; } }; return calls.tab; } },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.fetches.push({ url, body });
      const answer = replies[url];
      return { json: async () => (typeof answer === 'function' ? answer(body) : answer) };
    },
  });
  vm.runInContext([fn('ticketNoteFlatten'), fn('agentActed'), fn('isConfirmedNonVvip'), fn('noLogNeeded'), CODE].join('\n'), context);
  const run = (code) => vm.runInContext(code, context);
  return { calls, context, run, entries: () => JSON.parse(storage.get('rc-ticket-followups') || '{}') };
}
const opened = () => ({ ok: true, chatId: 'CHAT1', threadId: 'NEW1', url: NEW, resumed: true, openedAt: Date.now() });
const base = (wrote = true) => ({ '/ticket-followup': opened, '/livechat-agent-wrote': { ok: true, wrote }, '/ticket-comment': { ok: true, comment: { author: { id: 7 } } } });

test('Follow up reopens the chat through the API without opening a browser tab; nothing is put on the ticket until the agent has written to the customer', async () => {
  let wrote = false;
  const w = widget({ replies: { ...base(), '/livechat-agent-wrote': () => ({ ok: true, wrote }) } });
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  assert.equal(w.calls.tab, null, 'no new tab');
  assert.match(w.calls.toasts.at(-1), /Chat reopened\. Find it in your LiveChat chat list/);
  assert.equal(w.entries().NEW1.url, NEW, 'Open chat on the ticket still points at the reopened chat');
  assert.deepEqual(w.calls.fetches.map((f) => f.url), ['/ticket-followup']);
  await w.run("checkFollowUp('NEW1')");
  assert.equal(w.entries().NEW1.status, 'waiting');
  await w.run("checkFollowUp('NEW1', { manual: true })");
  assert.match(w.calls.toasts.at(-1), /No message from you/);
  wrote = true;
  await w.run("checkFollowUp('NEW1')");
  const comment = w.calls.fetches.find((f) => f.url === '/ticket-comment').body;
  assert.equal(comment.ref, 'TK2612110001');
  assert.ok(comment.body.includes(NEW) && /Agent: Mathis/.test(comment.body));
  assert.match(comment.body, /Remark: The customer has been updated in LiveChat about this ticket \(DP NOT CREDITED\)\./, 'a remark is always there');
  assert.equal(w.entries().NEW1.status, 'linked');
  const asked = w.calls.fetches.find((f) => f.url === '/livechat-agent-wrote').body;
  assert.deepEqual([asked.chatId, asked.threadId, asked.since > 0], ['CHAT1', 'NEW1', true]);
  await w.run("checkFollowUp('NEW1', { manual: true })");
  assert.equal(w.calls.fetches.filter((f) => f.url === '/ticket-comment').length, 1, 'linked once');
});

test('the agent\'s remark goes on the ticket, whether typed before or after opening the chat, and only on that ticket', async () => {
  const w = widget({ replies: base() });
  w.context.state.chat.escalation['followUpRemark:TK2612110001'] = 'Told customer RM50 is credited';
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  assert.equal(w.entries().NEW1.remark, 'Told customer RM50 is credited');
  w.run("noteFollowUpRemark('TK9999999999', 'wrong ticket')");
  w.run("noteFollowUpRemark('TK2612110001', 'Credited, customer confirmed')");
  await w.run("checkFollowUp('NEW1')");
  const body = w.calls.fetches.find((f) => f.url === '/ticket-comment').body.body;
  assert.match(body, /^Follow-up done: customer updated\nRemark: Credited, customer confirmed\nAgent: Mathis\nTime: .+ \(Malaysia time\)\nChat: https:/);
  assert.equal(w.context.state.chat.escalation['followUpRemark:TK2612110001'], undefined, 'the box is cleared for next time');
});

test('a failed comment is never repeated by itself; Check now tries again', async () => {
  const replies = base();
  replies['/ticket-comment'] = { ok: false, error: 'busy' };
  const w = widget({ replies });
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  await w.run("checkFollowUp('NEW1')");
  await w.run("checkFollowUp('NEW1')");
  assert.equal(w.calls.fetches.filter((f) => f.url === '/ticket-comment').length, 1);
  assert.match(w.entries().NEW1.error, /busy/);
  replies['/ticket-comment'] = { ok: true };
  await w.run("checkFollowUp('NEW1', { manual: true })");
  assert.equal(w.entries().NEW1.status, 'linked');
});

test('two checks at once, or another widget already linking, add one comment', async () => {
  const w = widget({ replies: base() });
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  await w.run("Promise.all([checkFollowUp('NEW1'), checkFollowUp('NEW1')])");
  assert.equal(w.calls.fetches.filter((f) => f.url === '/ticket-comment').length, 1);
  const other = widget({ replies: base() });
  await other.run(`startTicketFollowUp('chat', '${LINK}')`);
  other.run("saveFollowUp('NEW1', { status: 'linking', linkingAt: Date.now() })");
  await other.run("checkFollowUp('NEW1', { manual: true })");
  assert.ok(!other.calls.fetches.some((f) => f.url === '/ticket-comment'));
});

test('a refused chat says why; no login or no link opens nothing; several follow-ups never open a tab', async () => {
  const w = widget({ replies: { '/ticket-followup': { ok: false, error: 'other workspace' } } });
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  assert.equal(w.calls.tab, null);
  assert.match(w.context.state.chat.escalationError, /other workspace/);
  assert.deepEqual(w.entries(), {});
  for (const [token, link] of [['', LINK], ['tok', 'https://evil.test/chats/a/b']]) {
    const x = widget({ token });
    await x.run(`startTicketFollowUp('chat', '${link}')`);
    assert.equal(x.calls.tab, null);
    assert.ok(x.context.state.chat.escalationError);
  }
  const many = widget({ replies: { ...base(), '/ticket-followup': () => ({ ...opened(), resumed: false }) } });
  for (const ref of ['TK1', 'TK2', 'TK3']) { many.run(`state.chat.ticketRecord.ref = '${ref}'`); await many.run(`startTicketFollowUp('chat', '${LINK}')`); }
  assert.equal(many.calls.tab, null, 'three follow-ups, no tabs');
  assert.equal(many.calls.fetches.filter((f) => f.url === '/ticket-followup').length, 3);
  assert.match(many.calls.toasts.at(-1), /already open\. Find it in your LiveChat chat list/);
  assert.ok(!app.includes('window.open("about:blank"'), 'the widget no longer opens an empty tab for Follow up');
});

test('a follow-up chat needs no logging, unless the agent makes it a case or it already was one', async () => {
  const fresh = { inquiry: [], claimedPrograms: {} };
  const w = widget({ replies: base(), state: { NEW1: { ...fresh } } });
  await w.run(`startTicketFollowUp('chat', '${LINK}')`);
  assert.equal(w.context.state.NEW1.followUpRef, 'TK2612110001');
  assert.equal(w.run('noLogNeeded(state.NEW1)'), true);
  w.run("state.NEW1.claimedPrograms = { topPnl: true }");
  assert.equal(w.run('!!noLogNeeded(state.NEW1)'), false, 'a claimed bonus is logged as usual');
  const worked = widget({ replies: base(), state: { NEW1: { ...fresh, caRecordId: 'rec1' } } });
  await worked.run(`startTicketFollowUp('chat', '${LINK}')`);
  assert.ok(!worked.context.state.NEW1.followUpRef, 'a case already being handled stays a case');
});

test('the newest chat link on the ticket is used; other sites are ignored; with none the agent is asked for it', () => {
  const w = widget();
  const link = (ticket) => w.run(`ticketChatLink(${JSON.stringify(ticket)})`);
  const at = (n, body, extra = {}) => ({ id: n, createdAt: `2026-12-1${n}T00:00:00Z`, body, ...extra });
  assert.equal(link({ fields: { remarks: `Chat: ${LINK}\nCA record: rec1` }, comments: [] }), LINK);
  assert.equal(link({ fields: { remarks: `Chat: ${LINK}` }, comments: [at(0, 'x', { replies: [at(1, `done ${NEW}.`)] }), at(2, `${LINK}x`, { deleted: true })] }), NEW);
  assert.equal(link({ fields: { remarks: 'https://evil.test/chats/a/b' }, comments: [] }), '');
  assert.match(w.run("renderTicketFollowUp('chat', state.chat.ticketRecord)"), /data-action="ticketFollowUpForm"/);
  assert.match(w.run(`renderTicketFollowUp('chat', { ref: 'TK1', fields: { remarks: 'Chat: ${LINK}' } })`), /data-action="ticketFollowUp" data-chat="chat" data-link="https:\/\/my/);
});

test('chat links in comments become links, everything else stays plain text', () => {
  const w = widget();
  assert.equal(w.run(`linkChatUrls('a ${LINK} b https://evil.test')`), `a <a href="${LINK}" target="_blank" rel="noopener">${LINK}</a> b https://evil.test`);
  assert.ok(app.includes('linkChatUrls(escapeHtml(shown.text))'), 'the text is escaped first');
});
