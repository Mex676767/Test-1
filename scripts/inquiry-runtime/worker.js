// The hub of the profile Worker (profile-server/src/hub.js) on a real Durable Object database, with a made-up Lark: 2,000
// players, 16,000 old lines in the sheet and one row for each player in the table. Made-up names only.
import { DurableObject } from "cloudflare:workers";
import { ProfileHub } from "../../profile-server/src/hub.js";
import { ClaimBookWithOld } from "../../claim-server/src/old-claims.js";
import { INQUIRY_COLUMNS } from "../../functions/_lib/inquiry-groups.js";

const PLAYERS = 2_000, OLD = 16_000, DAY = 86_400_000, NEW_CASES = Date.parse("2026-12-29T08:00:00+08:00");
const HEADER = ["Date", "Time", "Brand", "Username", "Inquiry", "Count", "Case ID"], NAMES = ["KYC", "Game tips", "TOP P&L", "Feedback", "Others"];
const who = (i) => ({ username: `check${String(i).padStart(5, "0")}`, brand: i < PLAYERS / 2 ? "JOM" : "RM" });
const oldLine = (line) => { const i = line - 2, { username, brand } = who(i % PLAYERS); return [46_000 + Math.floor(i / 60), `${String(8 + (i % 12)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`, brand, username, NAMES[Math.floor(i / PLAYERS) % NAMES.length], 1, null]; };

function madeUpLark() {
  const started = Date.now(), added = new Map(), table = new Map(); // sheet lines the app wrote; the table Player Inquiry
  for (let i = 0; i < PLAYERS; i++) {
    const { username, brand } = who(i), fields = { Username: username, Brand: brand, "Total Inquiries": 0 };
    for (let line = i + 2; line <= OLD + 1; line += PLAYERS) { const name = oldLine(line)[4], column = INQUIRY_COLUMNS.includes(name) ? name : "Internal bonus"; fields[column] = (fields[column] || 0) + 1; fields["Total Inquiries"] += 1; }
    table.set(`inq${i}`, { recordId: `inq${i}`, fields });
  }
  const pageOf = (rows, token) => { const from = Number(token || 0); return { rows: rows.slice(from, from + 500), next: from + 500 < rows.length ? String(from + 500) : "" }; };
  let size = OLD + 1, calls = 0;
  return {
    table, added,
    // 5,000 cases of the last days for the daily check: the first 10 have an inquiry nobody counted, the others have none.
    lark: { cases: async (_table, token) => pageOf(Array.from({ length: 5_000 }, (_, i) => ({ caseId: `recDaily${String(i).padStart(6, "0")}`, createdAt: started - 3_600_000 - i * 30_000, modifiedAt: 0, ...who(i % PLAYERS), inquiry: i < 10 ? ["KYC"] : [], amount: 18, claimSecret: true })), token),
      find: async () => ({ row: null }), caseCreatedAt: async () => 0, page: async (group, token) => pageOf(Array.from({ length: PLAYERS / 2 }, (_, i) => { const at = group === "TC" ? i : PLAYERS / 2 + i, { username, brand } = who(at); return { recordId: `rec${at}`, createdAt: at < 100 ? started - 7_200_000 : 1, fields: { Username: username, Brand: brand, Tier: "Tier 1", "Total Claim": -5 } }; }), token) },
    inquiries: {
      table: { page: async (token) => pageOf(structuredClone([...table.values()]), token), find: async (player) => ({ row: structuredClone([...table.values()].find(({ fields }) => fields.Username === player.username)) || null, several: null }), updateMany: async (updates) => { for (const { recordId, fields } of updates) Object.assign(table.get(recordId).fields, fields); }, createMany: async () => { throw new Error("every player has a row"); } },
      sheet: {
        firstTab: () => "tab1", calls: () => calls, tabs: async () => { calls += 1; return [{ id: "tab1", title: "Inquiry Log 1", index: 0, rows: size, columns: 7 }]; },
        read: async (_tab, from, to) => { calls += 1; return Array.from({ length: to - from + 1 }, (_, i) => { const line = from + i; return line === 1 ? HEADER : line <= OLD + 1 ? oldLine(line) : added.get(line) || Array(7).fill(null); }); },
        readLines: async () => new Map(), format: async () => {}, correct: async () => {}, addRows: async (_tab, count) => { size += count; }, write: async (_tab, from, rows) => { calls += 1; rows.forEach((row, i) => added.set(from + i, row)); },
      },
    },
  };
}

export class Check extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.read = this.written = this.offset = 0;
    // Counted by the database itself, next to the hub's own meter. The alarms are rung by `steps` below.
    const { sql } = ctx.storage, counted = { exec: (query, ...values) => { const cursor = sql.exec(query, ...values), rows = cursor.toArray(); this.read += cursor.rowsRead; this.written += cursor.rowsWritten; return { toArray: () => rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten }; } };
    const real = ctx.storage, storage = { get: (key) => real.get(key), put: (...input) => real.put(...input), delete: (key) => real.delete(key), list: (options) => real.list(options), getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} };
    this.world = madeUpLark();
    // The claim database's own code, here in the same database: its tables have other names.
    this.book = new ClaimBookWithOld({ storage: { ...storage, sql: counted }, base: null, sheet: null, oldSheet: null });
    this.hub = new ProfileHub({ storage, sql: counted, lark: this.world.lark, inquiries: this.world.inquiries, daily: { tables: ["tblCheck"], claims: (what, input) => this.book[what](input) }, now: () => Date.now() + this.offset, background: () => {} });
  }
  steps = {
    copy: async () => { while (!(await this.hub.copyStep()).done); },
    live: async () => { await this.hub.setSwitch({ name: "read", on: true, by: "check" }); await this.hub.inquiriesGoLive({ by: "check" }); await this.hub.inquiriesAdded({ epoch: (await this.hub.switches()).inquiryEpoch }); },
    save: async ({ from, to, names }) => { for (let i = from; i < to; i++) { const player = who(i % PLAYERS); await this.hub.book.event({ caseId: `recCheck${String(i).padStart(8, "0")}`, createdAt: NEW_CASES + i * 60_000, table: "tblCheck", player, was: player, before: [], after: names, at: Date.now() + this.offset }); } },
    batch: async () => { this.offset += 360_000; await this.hub.book.alarm(); return { left: (await this.hub.book.status()).waiting }; },
    old: async () => {
      let steps = 0, longest = 0; do { const from = Date.now(); await this.hub.book.oldStep(); longest = Math.max(longest, Date.now() - from); steps += 1; this.offset += 20_000; } while (!this.hub.book.done && !this.hub.book.kept.stopped && !this.hub.book.kept.full && steps < 500);
      return { steps, longest, ...this.hub.book.kept, used: await this.hub.used() };
    },
    claims: async () => {
      const at = Date.now() - 86_400_000;
      for (let i = 0; i < 2_500; i++) this.book.add({ chat: "C", thread: `T${i}`, account: "lc1", agent: "A", brand: who(i % PLAYERS).brand, program: "ltv", inquiry: "TOP LTV", amount: 18, at: at + i, case_id: `recDaily${String(i).padStart(6, "0")}`, atl: "" }, {});
      this.hub.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 17999) INSERT INTO old_claims (case_id, chat, thread, account, agent, brand, program, inquiry, amount, at, atl, username, source, note)
        SELECT 'recOld' || i, 'C', 'O' || i, '', 'A', CASE WHEN i % ${PLAYERS} < ${PLAYERS / 2} THEN 'JOM' ELSE 'RM' END, '', 'TOP P&L', 10, 1, '', 'Check' || substr('00000' || (i % ${PLAYERS}), -5), 'July', '' FROM n`);
    },
    totals: async () => { this.world.lark.find = async (player) => ({ row: { recordId: `rec${Number(player.username.slice(5))}`, fields: { "Total Claim": -5 } } }); const { low } = await this.hub.daily.check({ since: 0, add: false }); return { low: low.length, first: low.find((one) => one.recordId === "rec7") }; },
    // The dates of the last claims: every case of the claim log, every old claim, and the copy of the profile rows.
    dates: async () => {
      let after = "", cases = 0, old = 0, pages = 0;
      do { const page = await this.book.claimdates({ after }); cases += page.rows.length; after = page.next; pages += 1; } while (after);
      do { const page = await this.book.olddates({ after }); old += page.rows.length; after = page.next; pages += 1; } while (after);
      return { cases, old, pages };
    },
    known: async () => { for (let i = 0; i < 25; i++) this.hub.knowCases({ key: "RM|check00001" }, Array.from({ length: 100 }, (_, j) => `recKnown${i}x${j}`)); return this.hub.all("SELECT COUNT(*) AS n FROM case_players")[0].n; },
    daily: async () => { const { missing, low, lost, profiles } = await this.hub.daily.check({ since: 0, add: true }); return { missing, low: low.length, lost: lost.length, profiles }; },
    report: async (query) => { const { total, players, groups, leftOut } = await this.hub.reportOf(query); return { total, players, groups, leftOut }; },
    detail: async ({ query, group }) => (await this.hub.detail(query, { group })).count,
    players: async (query) => { const { total, rows, options } = await this.hub.players(query); return { total, first: rows[0]?.inquiries, bonus: options.inquiry.bonus }; },
    state: async () => ({ overview: (await this.hub.overview()).inquiries, problems: (await this.hub.overview()).problems, lines: this.world.added.size, table: [...this.world.table.values()].reduce((sum, { fields }) => sum + fields["Total Inquiries"], 0) }),
  };
  async run(what, input) { this.read = this.written = 0; const started = Date.now(), out = await this.steps[what](input); return { out, read: this.read, written: this.written, ms: Date.now() - started }; }
}
export default { async fetch(request, env) { try { const { what, input } = await request.json(); return Response.json(await env.CHECK.get(env.CHECK.idFromName("one")).run(what, input)); } catch (error) { return Response.json({ error: String(error?.stack || error) }, { status: 500 }); } } };
