// The automatic clean-up of Customer Approaching (cleanup-server/): what may be deleted, and what happens when it goes wrong.
// Made-up data only: a fake Lark, with the real profile and claim Workers on top.
import test from "node:test";
import assert from "node:assert/strict";
import { allowedAt, DELETE_FROM, DRY_FROM, COPY_FROM } from "../cleanup-server/src/cleanup.js";
import { handler as claimLog } from "../functions/claim-log.js";
import { prove, REASONS, reasonText } from "../cleanup-server/src/proof.js";
import { cleanupWorld, DAY, HOUR, MIN, T } from "./cleanup-world.mjs";

const dry = (w) => w.run("dry");
async function start(t, options) { const w = await cleanupWorld(t, options); w.profileId = w.player(); w.inPnl(); await w.pass(20 * MIN); return w; }
// Two days later, with one newer row that always stays (keep: 1).
const old = async (w, days = 3) => { await w.later(days); w.newest = w.openCase(); };
const deletes = (w) => w.calls.filter(({ kind }) => kind === "deleteMany");
const reason = async (w, id) => Object.entries(await w.why()).find(([, ids]) => ids.includes(id))?.[0] || "free";

test("a dry run finds the rows that are saved, and copies and deletes nothing", async (t) => {
  const w = await start(t), claim = await w.goodClaim(), inquiry = await w.goodInquiry(), empty = w.openCase({ Username: "nobody" });
  await old(w);
  const writes = w.calls.length, done = await dry(w);
  assert.deepEqual([done.ok, done.rows, done.free, done.stayed, done.deleted], [true, 4, 3, 0, 0]);
  assert.deepEqual(w.rowsLeft(), [claim, inquiry, empty, w.newest]); assert.equal(w.copyOf(claim), undefined);
  assert.ok(w.calls.slice(writes).every(({ kind }) => ["search", "getMany"].includes(kind)), "only reads");
  assert.deepEqual(await w.hub.casesCleaned(), { at: 0 });
});

test("a delete by hand: every row is copied first, and both Workers know before the first row goes", async (t) => {
  const w = await start(t), claim = await w.goodClaim(), inquiry = await w.goodInquiry();
  await old(w); await dry(w);
  const before = structuredClone(w.tables[T.ca].get(claim)), profile = structuredClone(w.profile(w.profileId));
  w.onLark = async ({ kind }) => { if (kind === "deleteMany") { w.marked = [(await w.hub.casesCleaned()).at > 0, (await w.claimBook.casescleaned()).at > 0]; w.copied = !!w.copyOf(claim); } };
  const done = await w.run("delete", 500);
  assert.deepEqual([done.ok, done.deleted, done.copied, done.left], [true, 2, 2, 1]); assert.deepEqual(w.rowsLeft(), [w.newest]);
  assert.deepEqual([w.marked, w.copied], [[true, true], true]);
  const copy = w.copyOf(claim);
  assert.deepEqual(JSON.parse(copy.fields), before.fields); assert.deepEqual([copy.created, copy.modified, copy.player, copy.chat, copy.thread], [before.created_time, before.last_modified_time, "RM|player1", "CHAT1", `TH-${claim}`]);
  assert.ok(copy.gone > 0 && w.copyOf(inquiry).gone > 0);
  assert.deepEqual(w.profile(w.profileId), profile, "nothing of the player changed");
  assert.equal((await w.cleanup.status()).deleted, 2);
  // The daily check still knows whose claim it was: nothing is lost, and no total is too low.
  w.dailyOn = true; w.restart(); const check = await w.hub.daily.check({ since: 0, add: false });
  assert.deepEqual([check.lost, check.low, check.missing.cases], [[], [], 0]);
});

test("the newest rows always stay, however many are free", async (t) => {
  const w = await start(t, { keep: 2 }), first = await w.goodInquiry(), second = await w.goodInquiry("Deposit Delay"), third = await w.goodInquiry("Withdrawal Delay");
  await w.later(3); await dry(w); await w.run("delete");
  assert.deepEqual(w.rowsLeft(), [second, third]); assert.ok(w.copyOf(first).gone);
});

test("every reason has its words, and the ledger's ones say the state and if it is RM0, never an amount", () => {
  for (const [code, words] of Object.entries(REASONS)) assert.equal(reasonText(code), words);
  assert.equal(reasonText("ledger-state|undone, RM0"), "the player's ledger has the claim in another state (undone, RM0)");
  const now = Date.parse("2026-12-30T12:00:00+08:00"), at = now - 5 * DAY, row = { id: "recA", createdAt: at, modifiedAt: at, fields: { Username: "player1", Brand: "RM", Inquiry: ["Redeem Code"], "Claim Secret": true } };
  const why = (entry) => prove([row], { profiles: new Map([["RM|player1", [{ recordId: "recP", fields: { "Last Redeem Code": at } }]]]), hub: { recA: { player: "", inquiry: "same" } }, ledger: { recA: entry }, lines: [], undos: [], old: [], oldCases: new Set(), ownerOfCase: () => "RM|player1" }, now).get("recA");
  assert.deepEqual([why(undefined), why({ state: "base", cents: 0, counter: "Redeem Code" })], ["", ""]);
  assert.equal(why({ state: "applied", cents: 12_345, counter: "Redeem Code" }), "ledger-amount|applied, not RM0");
  assert.equal(why({ state: "player1", cents: 1, counter: "Redeem Code" }), "ledger-state|no known state, not RM0");
});

// What keeps a claim row. Each one is changed in one place only, and is right everywhere else.
const field = (name, value) => (w, id) => { const row = w.tables[T.ca].get(id); if (value === undefined) delete row.fields[name]; else row.fields[name] = value; };
const KEEPS = {
  "a Player D.O.B": [field("Player D.O.B", 0), "dob"],
  "a file": [field("Screenshot", [{ file_token: "boxfake", name: "a.png" }]), "file"],
  "another amount": [field("Released amount", 19), "claim-amount"],
  "no amount (a difference of RM0)": [field("Released amount", undefined), "claim-amount"],
  "no tick at Claim Secret": [field("Claim Secret", false), "claim-untick"],
  "another bonus on the row": [field("Inquiry", ["TOP LTV"]), "claim-bonus"],
  "another player on the row": [field("Username", "player2"), "noprofile"],
  "a brand without a profile table": [field("Brand", "AS"), "player"],
  "an amount that cannot be read": [field("Released amount", "ten"), "unread"],
  "edited a moment ago": [(w, id) => { w.tables[T.ca].get(id).last_modified_time = Date.now() - HOUR; }, "edited"],
  "no Player Profile row": [(w) => { w.tables[T.ZYRA].delete(w.profileId); }, "noprofile"],
  "two Player Profile rows": [async (w) => { const second = w.player(); await w.hub.keepRow({ key: "RM|player1", group: "ZYRA", brand: "RM", username: "player1" }, { recordId: second, createdAt: 1, fields: { ...w.profile(second) } }); }, "twoprofiles"],
  "a Total Claim that is too low": [(w) => { w.profile(w.profileId)["Total Claim"] = -17; }, "total"],
  "no date in the Player Profile": [(w) => { delete w.profile(w.profileId)["Last Grace Period"]; }, "date"],
  "an older date in the Player Profile": [(w) => { w.profile(w.profileId)["Last Grace Period"] -= DAY; }, "date"],
  "it is not in the claim database": [(w) => w.claimBook.sql.exec("DELETE FROM lines"), "claim-none"],
  "another amount in the claim database": [(w) => w.claimBook.sql.exec("UPDATE lines SET amount = 20"), "claim-amount"],
  "undone in the claim database": [(w, id) => w.claimLine(id, -18, { program: "undo:grace", inquiry: "Grace Period", at: Date.now() - 2 * DAY }), "claim-undone"],
  "it is not kept whose claim it was": [(w) => w.hub.all("DELETE FROM case_players"), "owner-none"],
  "the ledger has another state": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), state: "undone", cents: 0 }); }, "ledger-state|undone, RM0"],
  "the ledger has another amount": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), cents: 1_700 }); }, "ledger-amount|applied, not RM0"],
  "the ledger still waits": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), want: { after: null, at: 1 } }); }, "ledger-waits|applied, not RM0"],
  "kept for another player": [(w) => w.hub.all("UPDATE case_players SET player = 'RM|player2'"), "owner-other"],
  "the ledger does not know it": [(w) => { const { ledger } = w.objects.get("RM|player1"); ledger.cases.clear(); for (const key of [...w.objects.get("RM|player1").storage.map.keys()]) if (key.startsWith("case:") || key.startsWith("c:")) w.objects.get("RM|player1").storage.map.delete(key); }, "ledger-none"],
  "another inquiry in the inquiry database": [(w) => w.hub.all("UPDATE inquiries SET inquiry = 'TOP LTV'"), "inquiry"],
  "the inquiry was never counted": [(w) => { w.hub.all("DELETE FROM inquiries"); w.hub.all("DELETE FROM cases"); }, "inquiry"],
};
for (const [name, [change, why]] of Object.entries(KEEPS)) test(`it stays: ${name}`, async (t) => {
  const w = await start(t), id = await w.goodClaim(); await old(w);
  await change(w, id); await dry(w);
  assert.equal(await reason(w, id), why);
  await w.run("delete");
  assert.ok(w.rowsLeft().includes(id)); assert.equal(deletes(w).length, 0);
});

test("Status rules: Activated stays 14 days, and then only goes with its date; Birthday Given always stays; a bonus without a date stays", async (t) => {
  const w = await start(t), activated = await w.goodInquiry("3D", { status: "Activated" }), birthday = await w.goodInquiry("Birthday", { status: "Given" }), spin = await w.goodInquiry("Free Spin", { status: "Given" }), failed = await w.goodInquiry("Birthday", { status: "Fail" });
  await old(w); await dry(w);
  assert.deepEqual([await reason(w, activated), await reason(w, birthday), await reason(w, spin), await reason(w, failed)], ["activated", "birthday", "nodate", "free"]);
  await w.later(12); delete w.profile(w.profileId)["Grace Activated"]; await dry(w);
  assert.equal(await reason(w, activated), "date");
  w.profile(w.profileId)["Grace Activated"] = w.tables[T.ca].get(activated).created_time; w.profile(w.profileId)["Last 3D"] = w.tables[T.ca].get(activated).created_time; await dry(w);
  assert.equal(await reason(w, activated), "free");
});

test("an undone claim goes when the row shows none either", async (t) => {
  const w = await start(t), id = await w.goodClaim();
  w.claimLine(id, -18, { program: "undo:grace", inquiry: "Grace Period", at: Date.now() }); await w.undo(id); await w.settle(); await w.pass(HOUR); await old(w);
  w.hub.all("DELETE FROM inquiries"); w.hub.all("DELETE FROM cases"); await dry(w);
  assert.equal(await reason(w, id), "free"); w.tables[T.ca].get(id).fields["Released amount"] = 18; await dry(w); assert.equal(await reason(w, id), "claim-untick");
});

test("a 12hour Booster is not in Total Claim, and can go", async (t) => {
  const w = await start(t), id = await w.goodClaim(50, { inquiry: "12hour VIP Deposit Booster" });
  w.profile(w.profileId)["Last 12hour VIP Deposit Booster"] ||= w.tables[T.ca].get(id).created_time + HOUR; await old(w); await dry(w);
  assert.equal(w.profile(w.profileId)["Total Claim"], -500); assert.equal(await reason(w, id), "free");
  await w.ledgerFor("RM|player1").seed({ player: PLAYER, claims: [{ caseId: id, cents: 5_000, counter: "", at: 1 }] }); await dry(w); assert.equal(await reason(w, id), "ledger-extra|base, not RM0");
});

// Claim Secret ticked by hand, without an amount. In the table since before the profile Worker kept claims, so no ledger knows it.
const PLAYER = { username: "player1", brand: "RM", group: "ZYRA", key: "RM|player1" };
const ticked = (w, inquiry = "Reload - Ang Pao", { caseId, ...over } = {}) => {
  const id = w.openCase({ Inquiry: [].concat(inquiry), Status: "Given", "Claim Secret": true, ...over });
  for (const name of [].concat(inquiry)) w.hub.all("INSERT INTO inquiries (case_id, player, brand, username, grp, inquiry, col, count, at, day, week, todo, month_only, tab, line, shown) VALUES (?, 'RM|player1', 'RM', 'player1', 'ZYRA', ?, 'Internal bonus', 1, ?, '2026-12-20', '2026-12-14', 0, 0, '', 0, '')", id, name, Date.now());
  w.hub.all("INSERT OR REPLACE INTO cases (case_id, player, at, seen, tbl) VALUES (?, 'RM|player1', ?, ?, '')", id, Date.now(), Date.now());
  for (const name of [].concat(inquiry)) w.profile(w.profileId)[`Last ${name}`] = w.tables[T.ca].get(id).created_time;
  return id;
};
test("ticked without an amount, and no claim anywhere: it goes when its inquiry is counted and its date is in the profile", async (t) => {
  const w = await start(t), ids = ["Reload - Ang Pao", "Christmas Promotion", "Redeem Code"].map((name) => ticked(w, name));
  await old(w); await dry(w);
  for (const id of ids) assert.equal(await reason(w, id), "free");
  const done = await w.run("delete", 500);
  assert.equal(done.deleted, 3); assert.deepEqual(w.rowsLeft(), [w.newest]); assert.equal(JSON.parse(w.copyOf(ids[0]).fields)["Claim Secret"], true);
});
test("ticked without an amount: an entry of RM0 in the player's ledger is no money, as the app and --save-old keep it", async (t) => {
  const w = await start(t), total = w.profile(w.profileId)["Total Claim"], saved = await w.goodInquiry("Redeem Code", { status: "Given", claimSecret: true }), before = ticked(w);
  await w.ledgerFor("RM|player1").seed({ player: PLAYER, claims: [{ caseId: before, cents: 0, counter: "Reload - Ang Pao", at: 1 }] });
  const known = await w.ledgerFor("RM|player1").known({ caseIds: [saved, before] });
  assert.deepEqual([saved, before].map((id) => [known[id].state, known[id].cents, known[id].pending]), [["applied", 0, false], ["base", 0, false]]);
  await old(w); await dry(w);
  assert.deepEqual([await reason(w, saved), await reason(w, before)], ["free", "free"]);
  await w.run("delete", 500); assert.deepEqual(w.rowsLeft(), [w.newest]); assert.equal(w.profile(w.profileId)["Total Claim"], total);
});
const inLedger = (change) => async (w, id) => { const ledger = w.ledgerFor("RM|player1"); await ledger.seed({ player: PLAYER, claims: [{ caseId: id, cents: 0, counter: "Reload - Ang Pao", at: 1 }] }); ledger.cases.set(id, { ...ledger.cases.get(id), ...change }); };
const NO_MONEY_KEEPS = {
  "another bonus in the player's ledger": [inLedger({ counter: "Redeem Code" }), "ledger-bonus|base, RM0"],
  "undone in the player's ledger": [inLedger({ state: "undone" }), "ledger-state|undone, RM0"],
  "an old claim that the ledger does not know the amount of": [inLedger({ state: "unknown" }), "ledger-state|unknown, RM0"],
  "a claim that still waits in the ledger": [inLedger({ want: { after: null, at: 1 } }), "ledger-waits|base, RM0"],
  "an amount, and no claim for it": [field("Released amount", 18), "claim-none"],
  "an amount of 0": [field("Released amount", 0), "claim-none"],
  "an amount that cannot be read": [field("Released amount", "ten"), "unread"],
  "only the letters RM in the amount": [field("Released amount", "RM"), "claim-none"],
  "a line in the claim log": [(w, id) => w.claimLine(id, 18, { inquiry: "Reload - Ang Pao", at: Date.now() - 2 * DAY }), "claim-amount"],
  "a line without an amount in the claim log": [(w, id) => w.claimLine(id, null, { inquiry: "Reload - Ang Pao", at: Date.now() - 2 * DAY }), "claim-line"],
  "a claim that was undone in the claim log": [(w, id) => { for (const [amount, program] of [[18, "reload"], [-18, "undo:reload"]]) w.claimLine(id, amount, { program, inquiry: "Reload - Ang Pao", at: Date.now() - 2 * DAY }); }, "claim-undone"],
  "only an undo in the claim log": [(w, id) => w.claimBook.sql.exec("INSERT INTO undos (key, case_id, chat, thread, account, agent, brand, at, tries, done) VALUES ('test', ?, 'CHAT1', 'TH', 'lc1', 'Amy', 'RM', ?, 0, 1)", id, Date.now() - 2 * DAY), "claim-undone"],
  "an old claim": [(w, id) => w.oldClaim(18, { case_id: id }), "claim-amount"],
  "an old claim without an amount": [(w, id) => w.oldClaim(null, { case_id: id }), "claim-old"],
  "an old claim without an amount, of another player": [(w, id) => w.oldClaim(null, { case_id: id, username: "player2" }), "claim-old"],
  "money in the player's ledger": [async (w, id) => w.ledgerFor("RM|player1").seed({ player: PLAYER, claims: [{ caseId: id, cents: 1_800, counter: "Reload - Ang Pao", at: 1 }] }), "ledger-amount|base, not RM0"],
  "a claim of another player": [(w, id) => w.hub.all("INSERT OR REPLACE INTO case_players (case_id, player) VALUES (?, 'RM|player2')", id), "owner-other"],
  "no date in the Player Profile": [(w) => { delete w.profile(w.profileId)["Last Reload - Ang Pao"]; }, "date"],
  "no date, and not Given": [(w, id) => { field("Status", "Solved")(w, id); delete w.profile(w.profileId)["Last Reload - Ang Pao"]; }, "date"],
  "an older date in the Player Profile": [(w) => { w.profile(w.profileId)["Last Reload - Ang Pao"] -= DAY; }, "date"],
  "a second bonus without its date": [(w, id) => { const row = w.tables[T.ca].get(id); row.fields.Inquiry = ["Reload - Ang Pao", "Redeem Code"]; }, "date"],
  "a bonus that has no date": [field("Inquiry", ["Free Spin"]), "nodate"],
  "no bonus at all": [field("Inquiry", ["PG Maintenance"]), "nodate"],
  "no inquiry": [field("Inquiry", []), "nodate"],
  "the inquiry was never counted": [(w) => { w.hub.all("DELETE FROM inquiries"); w.hub.all("DELETE FROM cases"); }, "inquiry"],
  "no Player Profile row": [(w) => { w.tables[T.ZYRA].delete(w.profileId); }, "noprofile"],
  "no username": [field("Username", ""), "player"],
  "changed a moment ago": [(w, id) => { w.tables[T.ca].get(id).last_modified_time = Date.now() - HOUR; }, "edited"],
};
for (const [name, [change, why]] of Object.entries(NO_MONEY_KEEPS)) test(`ticked without an amount, it stays: ${name}`, async (t) => {
  const w = await start(t), id = ticked(w); await old(w);
  await change(w, id); await dry(w);
  assert.equal(await reason(w, id), why);
  await w.run("delete");
  assert.ok(w.rowsLeft().includes(id)); assert.equal(deletes(w).length, 0);
});
test("ticked without an amount: a claim that comes in between the copy and the delete keeps the row", async (t) => {
  const w = await start(t), id = ticked(w); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 });
  for (let i = 0; i < 50 && !w.copyOf(id); i++) await w.ring(1);
  assert.ok(w.copyOf(id)); w.claimLine(id, 18, { inquiry: "Reload - Ang Pao", at: Date.now() - 2 * DAY }); await w.ring();
  assert.ok(w.rowsLeft().includes(id)); assert.equal(deletes(w).length, 0);
});

// Redeem Code, Ang Pao, Christmas and the 12hour Booster are claimed without an amount. As the widget does it: the claim goes to
// /claim-log with an empty amount, then the case is saved with Claim Secret and nothing in Released amount.
const PROGRAMS = { "Redeem Code": "redeemCode", "Reload - Ang Pao": "specialReload", "Christmas Promotion": "christmas", "12hour VIP Deposit Booster": "vipBooster" };
const toLog = async (w, id, body, at = Date.now()) => {
  const answer = await claimLog(w.event({ agentName: "Amy", username: "player1", brand: "RM", caRecordId: id, accountKey: "lc1", chatId: "CHAT1", threadId: `TH-${id}`, eventTime: at, ...body }));
  assert.equal(answer.statusCode, 200, answer.body); assert.deepEqual(JSON.parse(answer.body).warnings, []); await w.settle();
};
const claimed = async (w, inquiry = "Redeem Code", amount = "") => {
  const id = w.openCase(), at = Date.now(); await toLog(w, id, { claim: { program: PROGRAMS[inquiry], inquiry, amount } }, at);
  assert.equal((await w.save(id, { inquiry: [inquiry], status: "Given", releasedAmount: "", releasedAmountRaw: "", claimSecret: true })).ok, true);
  await w.settle(); await w.pass(10 * MIN);
  return id;
};
const line = (w, id) => w.claimBook.all("SELECT program, inquiry, amount FROM lines WHERE case_id = ?", id);
test("claimed without an amount, as the app does it: RM0 in the claim log, and the row can go; the daily check finds nothing after that", async (t) => {
  const w = await start(t), ids = {}, total = w.profile(w.profileId)["Total Claim"];
  for (const name of Object.keys(PROGRAMS)) ids[name] = await claimed(w, name);
  for (const [name, id] of Object.entries(ids)) {
    assert.deepEqual(line(w, id), [{ program: PROGRAMS[name], inquiry: name, amount: 0 }]);
    const { fields } = w.tables[T.ca].get(id); assert.deepEqual([fields["Claim Secret"], fields["Released amount"] ?? null], [true, null]);
  }
  await old(w); await dry(w);
  for (const [name, id] of Object.entries(ids)) assert.equal(await reason(w, id), "free", name);
  const done = await w.run("delete", 500);
  assert.equal(done.deleted, 4); assert.deepEqual(w.rowsLeft(), [w.newest]); assert.equal(w.profile(w.profileId)["Total Claim"], total);
  await w.hub.storage.put("datesFilled", { at: 1, players: 1 }); w.dailyOn = true; w.restart();
  const daily = async () => { const check = await w.hub.daily.check({ since: 0, add: false }); return [check.lost, check.low, check.missing.cases, check.dates.error, check.dates.differ.length]; };
  assert.deepEqual(await daily(), [[], [], 0, undefined, 0]);
  // Why such a row stays when it is not kept whose claim it was: the check would say that the dates are wrong.
  w.hub.all("DELETE FROM case_players"); assert.equal((await daily())[4], 1);
});
const change = (sql, ...more) => (w, id) => w.claimBook.sql.exec(sql, ...more, id);
const RM0_KEEPS = {
  "no amount in the line (empty is not RM0)": [change("UPDATE lines SET amount = NULL WHERE case_id = ?"), "claim-line"],
  "less than a cent in the line": [change("UPDATE lines SET amount = 0.004 WHERE case_id = ?"), "claim-line"],
  "money in the line": [change("UPDATE lines SET amount = 18 WHERE case_id = ?"), "claim-amount"],
  "a minus amount in the line": [change("UPDATE lines SET amount = -18 WHERE case_id = ?"), "claim-line"],
  "no time in the line": [change("UPDATE lines SET at = 0 WHERE case_id = ?"), "claim-line"],
  "no bonus in the line": [change("UPDATE lines SET inquiry = '' WHERE case_id = ?"), "claim-nobonus"],
  "a second line without a bonus": [(w, id) => w.claimLine(id, 0, { program: "custom", inquiry: "", at: Date.now() - 2 * DAY }), "claim-nobonus"],
  "a second line with something that has no date": [(w, id) => { w.claimLine(id, 0, { program: "custom", inquiry: "Bonus check", at: Date.now() - 2 * DAY }); field("Inquiry", ["Redeem Code", "Bonus check"])(w, id); }, "nodate"],
  "another bonus in the line": [change("UPDATE lines SET inquiry = 'Christmas Promotion' WHERE case_id = ?"), "claim-bonus"],
  "a bonus without a date, on the row and in the line": [(w, id) => { change("UPDATE lines SET inquiry = 'Bonus check' WHERE case_id = ?")(w, id); field("Inquiry", ["Bonus check"])(w, id); w.ledgerFor("RM|player1").cases.delete(id); }, "nodate"],
  "an undo that was pressed": [async (w, id) => { await toLog(w, id, { remove: true }, Date.now() - 2 * DAY); w.claimBook.sql.exec("UPDATE undos SET done = 1"); }, "claim-undone"],
  "an undo that was pressed and still waits": [(w, id) => toLog(w, id, { remove: true }, Date.now() - 2 * DAY), "undo-waits"],
  "an undo as a line of its own": [(w, id) => w.claimLine(id, 0, { program: "undo:redeemCode", inquiry: "Redeem Code", at: Date.now() - 2 * DAY }), "claim-undone"],
  "a line of today": [(w, id) => w.claimLine(id, 0, { program: "redeemCode", inquiry: "Redeem Code", at: Date.now() - HOUR }), "edited"],
  "a second line with money": [(w, id) => w.claimLine(id, 18, { program: "ltvTest", inquiry: "TOP LTV", at: Date.now() - 2 * DAY }), "claim-amount"],
  "a second line of RM0 with a bonus that is not on the row": [(w, id) => w.claimLine(id, 0, { program: "specialReload", inquiry: "Reload - Ang Pao", at: Date.now() - 2 * DAY }), "claim-bonus"],
  "a second bonus on the row that is in no line": [field("Inquiry", ["Redeem Code", "Christmas Promotion"]), "claim-more"],
  "Rescue Bonus too on the row": [field("Inquiry", ["Redeem Code", "Rescue Bonus"]), "claim-more"],
  "an amount on the row": [field("Released amount", 18), "claim-amount"],
  "an amount of 0 on the row": [field("Released amount", 0), "claim-amount"],
  "an old claim": [(w, id) => w.oldClaim(null, { case_id: id }), "claim-old"],
  "kept for another player": [(w) => w.hub.all("UPDATE case_players SET player = 'RM|player2'"), "owner-other"],
  "not kept whose claim it was": [(w) => w.hub.all("DELETE FROM case_players"), "owner-none"],
  "money in the player's ledger": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), cents: 1_800 }); }, "ledger-amount|applied, not RM0"],
  "another bonus in the player's ledger": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), counter: "TOP LTV" }); }, "ledger-bonus|applied, RM0"],
  "a change that waits in the player's ledger": [(w, id) => { const { cases } = w.ledgerFor("RM|player1"); cases.set(id, { ...cases.get(id), want: { after: null, at: 1 } }); }, "ledger-waits|applied, RM0"],
  "no date in the Player Profile": [(w) => { delete w.profile(w.profileId)["Last Redeem Code"]; }, "date"],
  "a date older than the claim, but newer than the row": [(w, id) => { change("UPDATE lines SET at = at + 7200000 WHERE case_id = ?")(w, id); }, "date"],
  "the inquiry was never counted": [(w) => { w.hub.all("DELETE FROM inquiries"); w.hub.all("DELETE FROM cases"); }, "inquiry"],
  "no Player Profile row": [(w) => { w.tables[T.ZYRA].delete(w.profileId); }, "noprofile"],
};
for (const [name, [alter, why]] of Object.entries(RM0_KEEPS)) test(`claimed without an amount, it stays: ${name}`, async (t) => {
  const w = await start(t), id = await claimed(w); await old(w);
  await dry(w); assert.equal(await reason(w, id), "free", "right before the change"); await alter(w, id); await dry(w);
  assert.equal(await reason(w, id), why);
  await w.run("delete");
  assert.ok(w.rowsLeft().includes(id)); assert.equal(deletes(w).length, 0);
});
test("the log of a dry run says which check keeps a row: the reason, the state of the ledger and record IDs, never a player or an amount", async (t) => {
  const w = await start(t), ids = []; for (let i = 0; i < 22; i++) ids.push(await claimed(w));
  const none = await claimed(w, "Christmas Promotion"); await old(w);
  const { cases } = w.ledgerFor("RM|player1"); for (const id of ids) cases.set(id, { ...cases.get(id), state: "undone" });
  w.claimBook.sql.exec("DELETE FROM lines WHERE case_id = ?", none); w.tables[T.ca].get(none).fields["Released amount"] = 77;
  await w.byHand("dry 1"); await w.ring(); w.said.length = 0; await w.byHand();
  const log = w.said.join("\n"), line = log.split("\n").find((one) => one.includes("in another state"));
  assert.match(line, /^ +22 {2}the player's ledger has the claim in another state \(undone, RM0\): /); assert.equal(line.match(/rec\w+/g).length, 20);
  assert.match(log, new RegExp(`1  ticked, but the claim database has no claim for it: ${none}`)); assert.doesNotMatch(log, /player1|77/);
});
test("claimed without an amount: an older claim Worker does not say RM0 or empty, so the row stays", async (t) => {
  const w = await start(t), id = await claimed(w); await old(w);
  const real = w.workerEnv.CLAIM_LOG.get;
  w.workerEnv.CLAIM_LOG.get = () => ({ ask: async (what, input) => { const got = await real().ask(what, input); if (what === "caselines") for (const one of got.lines) delete one.amount; return got; } });
  await dry(w); assert.equal(await reason(w, id), "claim-line");
});
test("claimed on a PC whose clock is an hour late: the date in the profile is the one of the claim, and the row can go", async (t) => {
  const w = await start(t), id = await claimed(w), early = w.tables[T.ca].get(id).created_time - HOUR; await old(w);
  w.claimBook.sql.exec("UPDATE lines SET at = ?", early); w.profile(w.profileId)["Last Redeem Code"] = early; await dry(w);
  assert.equal(await reason(w, id), "free");
});
test("two bonuses without an amount on one case: both with a line and a date, and the row can go", async (t) => {
  const w = await start(t), id = await claimed(w); await toLog(w, id, { claim: { program: "specialReload", inquiry: "Reload - Ang Pao", amount: "" } });
  await w.save(id, { inquiry: ["Redeem Code", "Reload - Ang Pao"], status: "Given", releasedAmount: "", claimSecret: true }); await w.settle(); await w.pass(10 * MIN); await old(w); await dry(w);
  assert.equal(await reason(w, id), "free"); delete w.profile(w.profileId)["Last Reload - Ang Pao"]; await dry(w); assert.equal(await reason(w, id), "date");
});

test("an old inquiry line counts only when this case alone can be it", async (t) => {
  const w = await start(t), at = Date.parse("2026-12-20T11:22:10+08:00"), minute = Date.parse("2026-12-20T11:22:00+08:00");
  w.hub.all("INSERT INTO inquiries (id, case_id, player, brand, username, grp, inquiry, col, count, at, day, week, todo, month_only, tab, line, shown) VALUES (5, '', 'RM|player1', 'RM', 'player1', 'ZYRA', 'PG Maintenance', 'PG Maintenance', 1, ?, '2026-12-20', '2026-12-14', 0, 0, '0pqEcv', 5, '')", minute);
  const id = w.openCase({ Inquiry: ["PG Maintenance"], Status: "Solved" }, { createdAt: at }); await old(w); await dry(w);
  assert.equal(await reason(w, id), "free");
  const twin = w.openCase({ Inquiry: ["Deposit Delay"], Status: "Solved" }, { createdAt: at + 1_000 }); await dry(w);
  assert.deepEqual([await reason(w, id), await reason(w, twin)], ["inquiry", "inquiry"]);
  w.tables[T.ca].delete(twin); w.tables[T.ca].get(id).fields.Inquiry = ["PG Maintenance", "Deposit Delay"]; await dry(w);
  assert.equal(await reason(w, id), "inquiry");
});

// ---- when it goes wrong ----
test("it stops in the middle of a delete: it asks Lark what is still there, and goes on with that", async (t) => {
  const w = await start(t), a = await w.goodClaim(), b = await w.goodInquiry(), c = await w.goodInquiry("Deposit Delay"); await old(w); await dry(w);
  let broken = 0;
  // Lark took only two of the three, and then nobody answered.
  w.onLark = async ({ kind, body }) => { if (kind === "deleteMany" && !broken++) { for (const id of body.records.slice(0, 2)) w.tables[T.ca].delete(id); throw new TypeError("connection lost"); } };
  await w.cleanup.start({ kind: "delete", limit: 500 });
  while (!broken) await w.ring(1);
  assert.equal(w.cleanup.all("SELECT state FROM batches WHERE state = 'deleting'").length, 1);
  w.cleanupAgain(); await w.ring(); // the object starts again from what is written down
  const { delete: done } = await w.cleanupStorage.get("last");
  assert.deepEqual([done.ok, done.deleted, done.elsewhere], [true, 3, 0]); assert.deepEqual(w.rowsLeft(), [w.newest]);
  assert.ok([a, b, c].every((id) => w.copyOf(id).gone > 0)); assert.deepEqual(deletes(w).map(({ body }) => body.records.length), [3, 1]);
});

test("Lark answers with an error but did delete: each row is counted once", async (t) => {
  const w = await start(t); await w.goodClaim(); await w.goodInquiry(); await old(w); await dry(w);
  w.onLark = async ({ kind }, run) => { if (kind === "deleteMany") { await run(); return new Response(JSON.stringify({ code: 1255040, msg: "internal server error" }), { status: 500 }); } };
  const done = await w.run("delete");
  assert.deepEqual([done.ok, done.deleted, done.elsewhere], [true, 2, 0]); assert.equal(deletes(w).length, 1); assert.equal((await w.cleanup.status()).deleted, 2);
});

test("Lark is late: a row that is still there after the delete is proven again, and counted once when it is gone", async (t) => {
  const w = await start(t), id = await w.goodInquiry(); await old(w); await dry(w);
  // "Done", but the row is still there when it is looked for; before the next try it is gone.
  let looked = -1;
  w.onLark = async ({ kind, body }) => {
    if (kind === "deleteMany") { looked = 0; return new Response(JSON.stringify({ code: 0, data: {} })); }
    if (kind === "getMany" && looked >= 0 && body.record_ids.includes(id) && ++looked === 2) w.tables[T.ca].delete(id);
  };
  const done = await w.run("delete");
  assert.deepEqual([done.ok, done.deleted, done.elsewhere, deletes(w).length], [true, 1, 0, 1]); assert.equal(w.rowsLeft().includes(id), false); assert.ok(w.copyOf(id).gone);
});

test("hundreds of rows: 100 at a time, a stop in the second hundred, and a run takes no more than it may", async (t) => {
  const w = await start(t, { keep: 5 }); for (let i = 0; i < 265; i++) w.openCase({ Username: `empty${i}` }, { createdAt: Date.now() + i }); await w.later(3); await dry(w);
  let calls = 0; w.onLark = async ({ kind, body }) => { if (kind === "deleteMany" && ++calls === 2) { for (const id of body.records.slice(0, 40)) w.tables[T.ca].delete(id); throw new TypeError("connection lost"); } };
  const all = w.rowsLeft(), done = await w.run("delete", 230);
  assert.deepEqual([done.ok, done.free, done.copied, done.deleted, done.elsewhere, done.left], [true, 230, 230, 230, 0, 35]);
  assert.deepEqual(w.rowsLeft(), all.slice(230)); assert.deepEqual(deletes(w).map(({ body }) => body.records.length), [100, 100, 60, 30]);
  assert.equal(w.cleanup.all("SELECT COUNT(*) AS n FROM copies WHERE gone > 0")[0].n, 230); assert.equal((await w.cleanup.cases({ limit: 100 })).rows.length, 100);
  const seen = []; for (let after = "", more = true; more;) { const page = await w.cleanup.cases({ after, limit: 7 }); seen.push(...page.rows.map((row) => row.record_id)); after = page.next; more = !!after; } assert.deepEqual(seen, all.slice(0, 230));
});

test("a row that is edited between the copy and the delete stays", async (t) => {
  const w = await start(t), edited = await w.goodInquiry(), fine = await w.goodInquiry("Deposit Delay"); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 });
  while ((await w.cleanupStorage.get("run")).phase !== "delete") await w.ring(1);
  const row = w.tables[T.ca].get(edited); row.fields.Status = "Pending"; row.last_modified_time = Date.now();
  await w.ring();
  assert.deepEqual(w.rowsLeft(), [edited, w.newest]); assert.equal(await reason(w, edited), "edited"); assert.equal(w.copyOf(edited).gone, 0); assert.ok(w.copyOf(fine).gone);
});

test("a row that is edited, or deleted by a person, while it is proven right before the delete: it is not deleted, and not counted", async (t) => {
  for (const [name, change, counts] of [
    ["the status", (w, id) => { const row = w.tables[T.ca].get(id); row.fields.Status = "Other"; row.last_modified_time = Date.now(); }, [1, 1, 0]],
    ["a field, with the same time of the last change", (w, id) => { w.tables[T.ca].get(id).fields.Remark = "new"; }, [1, 1, 0]],
    ["only the time of the last change", (w, id) => { w.tables[T.ca].get(id).last_modified_time += 1; }, [1, 1, 0]],
    ["deleted by a person", (w, id) => { w.tables[T.ca].delete(id); }, [1, 0, 1]],
  ]) {
    const w = await start(t), first = await w.goodInquiry(), second = await w.goodInquiry("Deposit Delay"); await old(w); await dry(w);
    const facts = w.hub.cleanupFacts.bind(w.hub); let done = false;
    w.hub.cleanupFacts = async (cases) => { const got = await facts(cases), run = await w.cleanupStorage.get("run"); if (run?.phase === "delete" && !done) { done = true; change(w, first); } return got; };
    const ended = await w.run("delete"); assert.ok(done, name); assert.deepEqual([ended.ok, ended.deleted, ended.stayed, ended.elsewhere], [true, ...counts], name);
    assert.equal(w.rowsLeft().includes(first), name !== "deleted by a person", name); assert.ok(!w.rowsLeft().includes(second), name); assert.equal(w.copyOf(first).gone, 0, name); assert.equal((await w.cleanup.status()).deleted, 1, name);
    assert.deepEqual(deletes(w).flatMap(({ body }) => body.records), [second], name); if (counts[1]) assert.equal(await reason(w, first), "changed", name);
  }
});

test("a claim that is undone during the run stays", async (t) => {
  const w = await start(t), id = await w.goodClaim(); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 });
  while ((await w.cleanupStorage.get("run")).phase !== "delete") await w.ring(1);
  w.claimLine(id, -18, { program: "undo:grace", inquiry: "Grace Period", at: Date.now() }); await w.ring();
  assert.ok(w.rowsLeft().includes(id)); assert.equal(deletes(w).length, 0); assert.equal(await reason(w, id), "edited");
});

test("a copy that is not right: nothing at all is deleted", async (t) => {
  const w = await start(t); await w.goodClaim(); const b = await w.goodInquiry(); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 });
  while ((await w.cleanupStorage.get("run")).phase !== "verify") await w.ring(1);
  w.cleanup.all("UPDATE copies SET fields = '{}' WHERE record_id = ?", b); await w.ring();
  const { delete: done } = await w.cleanupStorage.get("last");
  assert.match(done.problem, /1 copies are not the same .* Nothing was deleted/); assert.deepEqual([done.ok, done.deleted, deletes(w).length, w.rowsLeft().length], [false, 0, 0, 3]); assert.equal((await w.hub.casesCleaned()).at, 0);
  assert.match((await w.cleanup.status()).warnings.join(), /clean-up stopped/);
});

test("the other Workers cannot be told, or do not answer: nothing is deleted", async (t) => {
  const w = await start(t); await w.goodClaim(); await old(w); await dry(w);
  w.markFails = true; let done = await w.run("delete");
  assert.deepEqual([done.ok, deletes(w).length], [false, 0]);
  w.markFails = false; await dry(w); w.claimDown = true; done = await w.run("delete");
  assert.deepEqual([done.ok, deletes(w).length], [false, 0]); assert.match(done.problem, /claim/);
});

test("the copy of the profile tables is too old: no row counts as proven", async (t) => {
  const w = await start(t); await w.goodClaim(); await old(w);
  w.synced = async () => w.hub.storage.put("counts", { TC: { rows: 1, at: Date.now() }, ZYRA: { rows: 1, at: Date.now() - 7 * HOUR } });
  const done = await dry(w); assert.deepEqual([done.ok, done.free], [false, 0]); assert.match(done.problem, /6 hours/);
});

test("one run at a time, and the same row in two pages is one row", async (t) => {
  const w = await start(t), id = await w.goodInquiry(); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 });
  await assert.rejects(w.cleanup.start({ kind: "delete", limit: 500 }), /Only one at a time/); await assert.rejects(w.cleanup.start({ kind: "dry" }), /Only one at a time/);
  const list = w.cleanup.lark.list; w.cleanup.lark.list = async (token) => { const page = await list(token); return { ...page, rows: [...page.rows, ...page.rows.slice(0, 1)] }; };
  await w.ring();
  assert.equal((await w.cleanupStorage.get("last")).delete.deleted, 1); assert.deepEqual(deletes(w).map(({ body }) => body.records), [[id]]);
});

test("its own limit of database rows for one day: it goes on the next day, and deletes nothing before all is copied", async (t) => {
  const w = await start(t, { dailyWrites: 1 }); await w.goodInquiry(); await old(w); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 }); const day = new Date().getUTCDate(); await w.ring(2);
  assert.equal(deletes(w).length, 0); assert.notEqual(new Date(w.cleanupStorage.alarmAt).getUTCDate(), day);
  w.settings.dailyWrites = 1_000; w.cleanupAgain(); await w.ring();
  assert.equal((await w.cleanupStorage.get("last")).delete.deleted, 1);
});

test("the database refuses a write: the run stops and nothing is deleted", async (t) => {
  const w = await start(t); await w.goodInquiry(); await old(w); await dry(w);
  const exec = w.cleanup.sql.exec; w.cleanup.sql.exec = (query, ...values) => { if (/INTO copies/.test(query)) throw new Error("Exceeded allowed rows written"); return exec(query, ...values); };
  const done = await w.run("delete"); assert.deepEqual([done.ok, done.deleted, deletes(w).length], [false, 0, 0]); assert.match(done.problem, /Exceeded/);
});

test("a list that is much too short is not the whole table", async (t) => {
  const w = await start(t); await w.goodInquiry(); await old(w); w.cleanup.lark.count = async () => 500;
  const done = await dry(w); assert.equal(done.ok, false); assert.match(done.problem, /Only 2 of 500/);
});

// ---- by itself ----
test("nothing runs between 15:00 and 17:45 in Malaysia", async (t) => {
  const at = (time) => Date.parse(`2027-01-05T${time}:00+08:00`);
  for (const [time, until] of [["14:59", "14:59"], ["15:00", "17:45"], ["17:44", "17:45"], ["17:45", "17:45"], ["00:10", "00:10"]]) assert.equal(allowedAt(at(time)), at(until), time);
  const w = await start(t); await w.goodInquiry(); await old(w); w.at("2027-01-05T14:59:59"); await dry(w); w.at("2027-01-06T14:50:00"); await dry(w);
  await w.cleanup.start({ kind: "delete", limit: 500 }); w.at("2027-01-06T15:00:01"); w.cleanupStorage.alarmAt = null; await w.cleanup.alarm();
  assert.equal(w.cleanupStorage.alarmAt, at("17:45") + DAY); assert.equal(deletes(w).length, 0); await assert.rejects(w.cleanup.start({ kind: "dry" }), /going on/);
  await w.cleanup.stop(); await assert.rejects(w.cleanup.start({ kind: "dry" }), /15:00/);
});

const rows = (w, count) => { const { lark } = w.cleanup, real = lark.count; w.fakeCount = count; lark.count = async () => ((await w.cleanupStorage.get("run"))?.phase === "list" ? real() : w.fakeCount); };
test("off: it does nothing by itself and never deletes; a dry run by hand works", async (t) => {
  const w = await start(t, { mode: "off" }); await w.goodInquiry(); await old(w); rows(w, 19_500);
  await w.cleanup.tick(); assert.equal(await w.cleanupStorage.get("run"), undefined);
  assert.equal((await dry(w)).free, 1); await assert.rejects(w.cleanup.start({ kind: "delete", limit: 1 }), /nothing can be deleted/); assert.deepEqual(await w.cleanup.status().then(({ warnings }) => warnings), []);
});

test("dry: copies from 17,000, a dry run from 18,000, and nothing is deleted by itself", async (t) => {
  const w = await start(t, { mode: "dry" }), id = await w.goodInquiry(); await old(w);
  rows(w, COPY_FROM - 1); await w.cleanup.tick(); assert.equal(await w.cleanupStorage.get("run"), undefined);
  rows(w, COPY_FROM); await w.cleanup.tick(); assert.equal((await w.cleanupStorage.get("run")).kind, "copy"); await w.ring(); assert.equal(w.copyOf(id).gone, 0);
  rows(w, DRY_FROM); await w.pass(HOUR); await w.cleanup.tick(); assert.equal((await w.cleanupStorage.get("run")).kind, "dry"); await w.ring();
  await w.pass(2 * DAY); rows(w, 19_500); await w.cleanup.tick(); assert.equal((await w.cleanupStorage.get("run")).kind, "dry"); await w.ring();
  assert.equal(deletes(w).length, 0); assert.match((await w.cleanup.status()).warnings.join(), /only 1 of them can be deleted/); assert.match((await w.cleanup.status()).warnings.join(), /nothing is deleted by itself/);
  // By hand, at most 500 rows, and only after a dry run of the last 60 minutes.
  await assert.rejects(w.cleanup.start({ kind: "delete", limit: 501 }), /500/); await w.pass(2 * HOUR); await assert.rejects(w.cleanup.start({ kind: "delete", limit: 1 }), /60 minutes/);
});

test("on: it deletes by itself from 19,000 on, after one delete by hand, and not again within a day", async (t) => {
  const w = await start(t); await w.goodInquiry(); await old(w); rows(w, DELETE_FROM);
  await w.cleanup.tick(); assert.equal((await w.cleanupStorage.get("run")).kind, "dry", "no delete by hand was done yet"); await w.ring();
  assert.equal((await w.run("delete", 1)).deleted, 1);
  await w.goodInquiry("Deposit Delay"); await old(w); rows(w, DELETE_FROM - 1); await w.cleanup.tick(); assert.notEqual((await w.cleanupStorage.get("run"))?.kind, "delete"); await w.ring();
  rows(w, DELETE_FROM); await w.cleanup.tick(); assert.deepEqual([(await w.cleanupStorage.get("run")).kind, (await w.cleanupStorage.get("run")).limit], ["delete", 11_000]); await w.ring();
  assert.ok((await w.cleanupStorage.get("last")).delete.deleted >= 1); const count = deletes(w).length;
  await w.pass(HOUR); await w.cleanup.tick(); assert.notEqual((await w.cleanupStorage.get("run"))?.kind, "delete"); await w.ring(); assert.equal(deletes(w).length, count);
  assert.match((await w.cleanup.status()).warnings.join(), /still has 19,000 rows/);
});

test("the setting goes back to off during a run: nothing more is deleted", async (t) => {
  const w = await start(t); await w.goodInquiry(); await old(w); await dry(w); await w.cleanup.start({ kind: "delete", limit: 500 });
  w.settings.mode = "off"; w.cleanupAgain(); await w.ring(); assert.equal(deletes(w).length, 0); assert.equal((await w.cleanup.status()).run.waits, true);
});

test("a count that fails for hours is a warning, and starts nothing", async (t) => {
  const w = await start(t); w.cleanup.lark.count = async () => 100; await w.cleanup.tick(); w.cleanup.lark.count = async () => { throw new Error("Lark is busy"); };
  await w.pass(5 * HOUR); w.at(new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10) + "T20:00:00"); await w.cleanup.tick();
  assert.match((await w.cleanup.status()).warnings.join(), /could not be counted.*Lark is busy/); assert.equal(await w.cleanupStorage.get("run"), undefined);
});

test("only the copies with a ticket, in pages, and read from their own index", async (t) => {
  const w = await start(t), ids = []; for (let i = 0; i < 4; i++) ids.push(await w.goodInquiry()); for (const i of [1, 3]) w.tables[T.ca].get(ids[i]).fields["Ticket ID"] = `TK261231000${i} | ${i}`; await old(w); await dry(w); await w.run("delete");
  assert.equal((await w.cleanup.cases({ slim: true })).rows.length, 4);
  const first = await w.cleanup.cases({ slim: true, tickets: true, limit: 1 }), second = await w.cleanup.cases({ slim: true, tickets: true, limit: 1, after: first.next }); assert.deepEqual([first.rows[0].record_id, second.rows[0].record_id], [ids[1], ids[3]]); assert.equal((await w.cleanup.cases({ slim: true, tickets: true, limit: 1, after: second.next })).rows.length, 0);
  assert.match(JSON.stringify(w.cleanup.all("SELECT name FROM sqlite_master WHERE name = 'copies_ticket'")), /copies_ticket/);
});

test("status and logs have record IDs and numbers, never a player", async (t) => {
  const w = await start(t), said = [], log = console.log; await w.goodClaim(); const kept = await w.goodClaim(20); w.tables[T.ca].get(kept).fields["Player D.O.B"] = 1; await old(w);
  console.log = (...all) => said.push(all.join(" ")); t.after(() => { console.log = log; }); await dry(w); await w.run("delete"); console.log = log;
  const status = JSON.stringify(await w.cleanup.status()); assert.match(status, new RegExp(kept)); assert.doesNotMatch(status + said.join(), /player1|Amy|CHAT1/);
});
