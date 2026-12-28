// The Inquiry report: numbers, filters, who may open it, and the player table's new columns. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { SECRET, T, world } from "./profile-world.mjs";
import { handler as reportHandler } from "../functions/inquiry-report.js";
import { handler as profileHandler } from "../functions/player-profile-admin.js";
import { inquiryImport } from "../scripts/inquiry-import.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
// Made-up logins: "leader", "admin" and "agent".
function office(w) {
  w.row(T.logins, { "LiveChat Account": "lc1", "LiveChat Login": "uLead", Role: "Leader" }); w.row(T.logins, { "LiveChat Account": "lc1", "LiveChat Login": "uAgent", Role: "Customer Service" });
  w.livechat = async (url, options) => {
    const token = String(new Headers(options.headers).get("authorization")).replace("Bearer ", "");
    const people = { leader: ["uLead", "lead@x.test", "normal"], admin: ["uAdmin", "admin@x.test", "administrator"], agent: ["uAgent", "agent@x.test", "normal"] };
    if (url.endsWith("/v2/info")) { const one = people[token]; return one ? json({ account_id: one[0], email: one[1] }) : json({}, 401); }
    const id = JSON.parse(options.body || "{}").id, one = Object.values(people).find((person) => person.includes(id));
    return one ? json({ id: one[1], account_id: one[0], role: one[2] }) : json({}, 404);
  };
}
const ask = async (w, who, action, extra = {}, handler = reportHandler) => { const answer = await handler(w.event({ accountKey: "lc1", agentToken: who, action, ...extra })); return { status: answer.statusCode, ...JSON.parse(answer.body) }; };
const filled = async (t) => {
  const w = await world(t, { write: false, read: true }); office(w);
  w.player({ fields: { Tier: "Tier 3" } }); w.player({ table: T.TC, fields: { Username: "0123", Brand: "JOM", Tier: "Tier V" } });
  const add = (day, time, brand, username, inquiry, count) => w.sheet.old(day, time, brand, username, inquiry, count);
  add("2026-10-01", "month only", "RM", "player1", "KYC", 5); add("2026-10-01", "month only", "JOM", "0123", "TOP P&L", 2);
  for (let i = 0; i < 60; i++) add("2026-12-01", `10:${String(i).padStart(2, "0")}`, "RM", "player1", "Game tips", 1);
  add("2026-12-03", "09:00", "JOM", "0123", "TOP P&L"); add("2026-12-03", "09:01", "JOM", "0123", "KYC"); add("2026-12-07", "09:00", "RM", "player1", "KYC");
  await inquiryImport({ url: "https://profile.test", secret: SECRET, mode: "import", tables: [T.ca], pause: async () => {}, log: () => {} }); await w.pass(3_700_000);
  return w;
};
const report = async (w, query) => { const answer = await ask(w, "leader", "report", { query }); assert.equal(answer.ok, true, answer.error); return answer.report; };
const rows = (got) => got.rows.map((row) => [row.k1, ...(row.k2 === undefined ? [] : [row.k2]), row.n, row.players]);

test("an agent, and nobody at all, is refused by the server for the report, the details and the download", async (t) => {
  const w = await filled(t);
  for (const action of ["report", "detail", "download"]) {
    const agent = await ask(w, "agent", action, { query: {} }); assert.deepEqual([agent.status, agent.notAdmin, agent.report, agent.detail], [403, true, undefined, undefined], action);
    assert.equal((await ask(w, "wrong", action)).status, 401); assert.equal((await ask(w, "", action)).status, 401);
  }
  assert.ok(!w.sent.some(({ what }) => ["inquiryreport", "inquirydetail", "inquirydownload"].includes(what)));
  assert.equal((await ask(w, "admin", "report", { query: {} })).ok, true); assert.equal((await ask(w, "leader", "nothing")).status, 400);
});
test("groups: day, week, month, brand, inquiry and player, one or two levels; month-only rows only where they fit", async (t) => {
  const w = await filled(t);
  const day = await report(w, { by: ["day"] }); assert.deepEqual([rows(day), day.leftOut, day.total, day.players], [[["2026-12-01", 60, 1], ["2026-12-03", 2, 1], ["2026-12-07", 1, 1]], 7, 63, 2]);
  assert.deepEqual(rows(await report(w, { by: ["week"] })), [["2026-11-30", 62, 2], ["2026-12-07", 1, 1]]);
  const month = await report(w, { by: ["month"] }); assert.deepEqual([rows(month), month.leftOut, month.monthOnly, month.total], [[["2026-10", 7, 2], ["2026-12", 63, 2]], 0, 7, 70]);
  assert.deepEqual(rows(await report(w, { by: ["brand", "inquiry"] })), [["RM", "Game tips", 60, 1], ["RM", "KYC", 6, 1], ["JOM", "Internal bonus", 3, 1], ["JOM", "KYC", 1, 1]]);
  assert.deepEqual(rows(await report(w, { by: ["name"], brand: "JOM" })), [["TOP P&L", 3, 1], ["KYC", 1, 1]]);
  assert.deepEqual(rows(await report(w, { by: ["player"] })), [["RM player1", 66, 1], ["JOM 0123", 4, 1]]);
  assert.deepEqual((await report(w, { by: ["brand", "day"] })).chart.map((point) => [point.k, point.n]), [["RM", 61], ["JOM", 2]]);
  assert.deepEqual((await report(w, { by: ["x; DROP TABLE inquiries", "x"] })).by, ["month"]);
});
test("filters: dates, table, brand, tier, inquiry or bonus, username; a part of a month leaves month-only rows out", async (t) => {
  const w = await filled(t), total = async (query) => (await report(w, { by: ["brand"], ...query })).total;
  assert.deepEqual([await total({ from: "2026-12-02", to: "2026-12-03" }), await total({ group: "TC" }), await total({ brand: "RM" }), await total({ tier: "Tier V" }), await total({ inquiry: "KYC" }), await total({ inquiry: "Internal bonus" }), await total({ inquiry: "TOP P&L" }), await total({ username: "PLAYER" })], [2, 4, 66, 4, 7, 3, 3, 66]);
  w.sheet.old("2026-09-30", "month only", "RM", "player1", "KYC", 3); await inquiryImport({ url: "https://profile.test", secret: SECRET, mode: "import", tables: [T.ca], pause: async () => {}, log: () => {} });
  const september = await report(w, { by: ["month"], from: "2026-09-01", to: "2026-09-30" }), end = await report(w, { by: ["month"], from: "2026-09-15", to: "2026-09-30" });
  assert.deepEqual([september.total, september.leftOut, end.total, end.leftOut], [3, 0, 0, 3]);
  const whole = await report(w, { by: ["month"], from: "2026-10-01", to: "2026-10-31" }), part = await report(w, { by: ["month"], from: "2026-10-01", to: "2026-10-15" });
  assert.deepEqual([whole.total, whole.leftOut, part.total, part.leftOut], [7, 0, 0, 7]);
});
test("a group's inquiries, 50 per page; the download is written down with the person and the time", async (t) => {
  const w = await filled(t), query = { by: ["brand", "inquiry"], from: "2026-12-01", to: "2026-12-31" };
  const one = await ask(w, "leader", "detail", { query, group: ["RM", "Game tips"], page: 1 }), two = await ask(w, "leader", "detail", { query, group: ["RM", "Game tips"], page: 2 });
  assert.deepEqual([one.detail.rows.length, one.detail.pages, one.detail.count, two.detail.rows.length, one.detail.rows[0].inquiry], [50, 2, 60, 10, "Game tips"]);
  const file = await ask(w, "leader", "download", { query, group: ["RM", "Game tips"], page: 2 }); assert.deepEqual([file.report.total, file.detail.rows.length], [63, 10]);
  const [line] = (await ask(w, "leader", "list", {}, profileHandler)).log; assert.deepEqual([line.what, line.by, line.via, line.at > 0], ["download", "lead@x.test", "Leader", true]);
});
test("player table: total, last inquiry and its time, sorting, filters, and the full list in the opened row", async (t) => {
  const w = await filled(t), table = async (query) => (await ask(w, "leader", "players", { query }, profileHandler)).rows.map((row) => [row.username, row.inquiries, row.lastInquiry]);
  assert.deepEqual(await table({ sort: "inquiries", down: true }), [["player1", 66, "KYC"], ["0123", 4, "KYC"]]);
  assert.deepEqual(await table({ sort: "lastInquiryAt" }), [["0123", 4, "KYC"], ["player1", 66, "KYC"]]);
  assert.deepEqual(await table({ inquiry: "TOP P&L" }), [["0123", 4, "KYC"]]); assert.deepEqual(await table({ lastFrom: "2026-12-04" }), [["player1", 66, "KYC"]]); assert.deepEqual(await table({ lastTo: "2026-12-03" }), [["0123", 4, "KYC"]]);
  const { rows: [row] } = await ask(w, "leader", "players", { query: { brand: "JOM" } }, profileHandler), { player } = await ask(w, "leader", "player", { id: row.id }, profileHandler);
  assert.deepEqual([player.inquiries.total, player.inquiries.last, player.inquiries.list], [4, "KYC", [{ col: "Internal bonus", name: "TOP P&L", count: 3 }, { col: "KYC", name: "KYC", count: 1 }]]);
});
