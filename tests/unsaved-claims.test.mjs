// A claim or inquiry that Lark did not take: it stays with its own row, is sent again until it is saved, and is never doubled.
import test from "node:test";
import assert from "node:assert/strict";
import { LINK, unsavedWorld } from "./unsaved-world.mjs";
import { handler as unknownTick } from "../functions/unknown-tick.js";
import { claimsOnCases } from "../functions/_lib/case-claims.js";
import { claimsTodayFrom, handler as lookup, withLoggedClaims } from "../functions/lark-search.js";

const CLAIMED = ["TOP LTV", "Given", 18, true, "player1"], NOTHING = ["", "", 0, false];
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const start = async (t) => { const w = unsavedWorld(t); await w.script("start"); w.empty("recCaseA"); return w; };

// ---- the five cases of 30/12/2026 ----
test("Lark fails, the widget stays open: sent again until the row is filled, with the warning until then", async (t) => {
  const w = await start(t), b = w.browser(); b.card();
  w.lark.down = true; await b.claim(); await settle();
  assert.match(b.warning(), /Save interrupted.*retrying automatically/); assert.match(b.panel(), /player1[\s\S]*TOP LTV RM18[\s\S]*Not in Lark yet/);
  await b.later(); assert.match(b.warning(), /Save interrupted/, "still away: still warned");
  w.lark.down = false; await b.later();
  assert.deepEqual([w.saved("recCaseA"), b.s.logged, b.warning(), b.panel()], [CLAIMED, true, "", ""]);
  assert.deepEqual([w.claims(), w.kv.names("case-unsaved:")], [["ltvTest:18"], []]);
});
test("Lark fails, the browser is closed (incognito, so it forgets everything): the next time the widget opens the row is filled, once", async (t) => {
  const w = await start(t), first = w.browser(); first.card();
  w.lark.down = true; await first.claim(); await settle(); first.close();
  const second = w.browser(); w.now += 120_000; await second.fetchStaleRecords();
  assert.match(second.panel(), /player1[\s\S]*TOP LTV RM18[\s\S]*Not in Lark yet[\s\S]*Do not claim again/); assert.doesNotMatch(second.panel(), /Remove/);
  w.lark.down = false; w.now += 3_600_000; await second.fetchStaleRecords();
  assert.deepEqual([w.saved("recCaseA"), second.panel(), w.cases.size, w.claims()], [CLAIMED, "", 1, ["ltvTest:18"]]);
  const writes = w.lark.writes.length; w.now += 3_600_000; await second.fetchStaleRecords(); await w.browser().fetchStaleRecords();
  assert.equal(w.lark.writes.length, writes, "nothing is sent twice");
});
test("Lark fails, a normal window is closed and opened: its own copy goes on too", async (t) => {
  const w = await start(t), first = w.browser(); first.card();
  w.lark.down = true; await first.claim(); await settle(); first.close(); w.lark.down = false;
  const again = w.browser({ storage: first.storage });
  assert.equal(again.shouldResumeInterruptedSave(again.s), true); again.scheduleRecordRetry("THA"); await again.later();
  assert.deepEqual([w.saved("recCaseA"), again.s.logged, w.claims()], [CLAIMED, true, ["ltvTest:18"]]);
});
test("Lark fails, then another username is looked up: each row gets its own, the warning stays until the first one is saved", async (t) => {
  const w = await start(t), b = w.browser(); w.empty("recCaseB", "player2"); b.card();
  w.lark.down = true; await b.claim(); await settle(); await b.look("player2", "recCaseB");
  assert.deepEqual([b.s.caRecordId, b.s.inquiry, b.s.status, b.s.claimedPrograms, b.s.logged], ["recCaseB", [], "", {}, false]);
  assert.match(b.warning(), /player1 · TOP LTV RM18: Not in Lark yet/); assert.match(b.panel(), /player1/);
  await b.later(); assert.match(b.warning(), /player1/);
  Object.assign(b.s, { inquiry: ["KYC"], status: "Solved" });
  w.lark.down = false; await b.later(); await b.submitRecord("THA", { auto: true });
  assert.deepEqual([w.saved("recCaseA"), w.saved("recCaseB")], [CLAIMED, ["KYC", "Solved", 0, false, "player2"]]);
  assert.deepEqual([b.warning(), b.panel(), w.claims()], ["", "", ["ltvTest:18"]]);
});
test("a claim pressed while an earlier save is running: saved right after it", async (t) => {
  const w = await start(t), b = w.browser(); b.card("recCaseA", { inquiry: ["KYC"], status: "Solved" });
  let free; w.hold = new Promise((resolve) => { free = resolve; });
  const first = b.submitRecord("THA", { auto: false }); await settle(); const second = b.claim(); free(); await Promise.all([first, second]); await settle();
  assert.deepEqual([w.saved("recCaseA"), b.s.logged, b.isCaseDirty(b.s), b.s.pendingSave, w.claims()], [CLAIMED, true, false, undefined, ["ltvTest:18"]]);
});
test("a claim on a case that is recorded already: saved by itself, and sent again when Lark fails", async (t) => {
  for (const down of [false, true]) {
    const w = await start(t), b = w.browser(); b.card("recCaseA", { inquiry: ["KYC"], status: "Solved" }); await b.submitRecord("THA", { auto: false });
    assert.deepEqual(w.saved("recCaseA").slice(0, 2), ["KYC", "Solved"]);
    w.lark.down = down; await b.claim(); await settle();
    if (down) { assert.match(b.warning(), /Save interrupted/); assert.match(b.panel(), /TOP LTV RM18/); w.lark.down = false; await b.later(); }
    assert.deepEqual([w.saved("recCaseA"), b.warning(), b.isCaseDirty(b.s), w.claims()], [CLAIMED, "", false, ["ltvTest:18"]]);
  }
});

// ---- the wrong row, more ways ----
test("an inquiry that was only chosen does not go to another player's row; before any lookup, or for the same player, it stays", async (t) => {
  const w = await start(t), b = w.browser(); w.empty("recCaseB", "player2");
  b.card("recCaseA", { inquiry: ["KYC"], status: "Solved", dob: "1990-01-01" }); await b.look("player2", "recCaseB");
  assert.deepEqual([b.s.inquiry, b.s.status, b.s.dob], [[], "", ""]); assert.match(b.s.lookupMessage.text, /for another player, so they were cleared/);
  b.card("recCaseA", { inquiry: ["KYC"], status: "Solved" }); await b.look("PLAYER1", "recCaseA"); assert.deepEqual([b.s.inquiry, b.s.status], [["KYC"], "Solved"]);
  b.card(null, { inquiry: ["KYC"], status: "Solved", casePlayer: undefined, lookedUpFor: undefined }); await b.look("player2", "recCaseB"); assert.deepEqual(b.s.inquiry, ["KYC"]);
});
test("the same player is looked up again while the save waits: amount and Claim Secret stay on the card and are saved", async (t) => {
  const w = await start(t), b = w.browser(); b.card(); w.lark.down = true; await b.claim(); await settle(); await b.look("player1", "recCaseA");
  assert.deepEqual([b.s.releasedBonusAmount, b.s.claimSecret, b.s.claimedPrograms], ["18", true, { ltvTest: true }]); assert.match(b.warning(), /Save interrupted/);
  w.lark.down = false; await b.later(); assert.deepEqual([w.saved("recCaseA"), b.s.logged, b.warning()], [CLAIMED, true, ""]);
});
test("another player is looked up while the save is still on its way: the new card is not called recorded", async (t) => {
  for (const down of [false, true]) {
    const w = await start(t), b = w.browser(); w.empty("recCaseB", "player2"); b.card();
    let free; w.hold = new Promise((resolve) => { free = resolve; }); const claim = b.claim(); await settle();
    await b.look("player2", "recCaseB"); w.lark.down = down; free(); await claim; await settle();
    assert.deepEqual([b.s.caRecordId, b.s.logged, b.s.inquiry, b.s.autoRecordError], ["recCaseB", false, [], ""]);
    w.lark.down = false; await b.later(); assert.deepEqual([w.saved("recCaseA"), w.saved("recCaseB").slice(0, 4), b.warning()], [CLAIMED, NOTHING, ""]);
  }
});
test("a lookup that failed leaves the first player's save with its own row and name", async (t) => {
  const w = await start(t), b = w.browser(); b.card(); w.lark.down = true; await b.claim(); await settle();
  b.known.fetchBonusRow = async () => { throw new Error("offline"); }; b.s.username = "player2"; await b.runLookup("THA", { username: "player2", brand: "RM" });
  w.lark.down = false; await b.later(); assert.deepEqual([w.saved("recCaseA"), b.s.logged], [CLAIMED, true]);
});

// ---- nothing twice, nothing overwritten ----
test("sent again later: a newer change, an undone claim or a deleted row is left alone", async (t) => {
  const w = await start(t), body = { recordId: "recCaseA", agentName: "Amy", username: "player1", brand: "RM", inquiry: ["TOP LTV"], status: "Given", releasedAmount: "18", claimSecret: true, chatLink: LINK };
  w.lark.down = true; assert.equal((await w.save(body)).kept, true); w.lark.down = false; await w.claim(18, { ...body, caRecordId: "recCaseA" });
  Object.assign(w.cases.get("recCaseA").fields, { Inquiry: ["Feedback"], Status: "Solved", "Released amount": 5 }); w.now += 120_000;
  assert.deepEqual((await w.stale()).unsaved, []); assert.deepEqual(w.saved("recCaseA").slice(0, 3), ["Feedback", "Solved", 5]);
  Object.assign(w.cases.get("recCaseA").fields, { Inquiry: [], Status: null, "Released amount": null });
  w.lark.down = true; await w.save(body); w.lark.down = false; await w.undo({ caRecordId: "recCaseA" }); w.now += 120_000; await w.pass(5_000);
  assert.deepEqual([(await w.stale()).unsaved, w.saved("recCaseA").slice(0, 4), w.kv.names("case-unsaved:")], [[], NOTHING, []]);
  w.lark.down = true; await w.save({ ...body, claimSecret: false }); w.lark.down = false; w.cases.delete("recCaseA"); w.now += 120_000;
  assert.deepEqual([(await w.stale()).unsaved, w.cases.size], [[], 0], "no new row is made");
});
test("the claim log cannot be reached: the save waits, it does not guess", async (t) => {
  const w = await start(t), b = w.browser(); b.card(); w.lark.down = true; await b.claim(); await settle(); w.lark.down = false; w.down.worker = true; w.now += 120_000;
  assert.equal((await w.stale()).unsaved.length, 1); assert.deepEqual(w.saved("recCaseA").slice(0, 4), NOTHING);
  w.down.worker = false; w.now += 3_600_000; assert.deepEqual((await w.stale()).unsaved, []); assert.deepEqual(w.saved("recCaseA"), CLAIMED);
});

// ---- Remove, and the other ways a row goes ----
test("Remove: refused with the reason when the claim log has a claim for the row, or cannot be checked; an undone claim or none: removed", async (t) => {
  const w = await start(t); w.empty("recCaseB", "player2"); await w.claim(18, { inquiry: "TOP LTV" });
  const refused = await w.stale({ deleteRecordId: "recCaseA" });
  assert.deepEqual([refused.status, refused.ok, w.lark.deleted], [409, false, []]); assert.match(refused.error, /A bonus was claimed on this record \(LTV RM18\), so it cannot be removed/);
  w.now += 3_600_000; const [row] = (await w.stale()).records.filter((r) => r.recordId === "recCaseA"); assert.equal(row.claimed, "LTV RM18");
  const b = w.browser(); await b.fetchStaleRecords(); assert.match(b.panel(), /a bonus was claimed \(LTV RM18\) but the row is empty[\s\S]*cannot be removed/); assert.equal((b.panel().match(/data-action="removeStale"/g) || []).length, 1, "only player2's row can be removed");
  w.down.worker = true; const unknown = await w.stale({ deleteRecordId: "recCaseB" }); assert.deepEqual([unknown.status, w.lark.deleted], [409, []]); assert.match(unknown.error, /could not be checked/); w.down.worker = false;
  assert.equal((await w.stale({ deleteRecordId: "recCaseB" })).ok, true); await w.undo(); await w.pass(5_000);
  assert.equal((await w.stale({ deleteRecordId: "recCaseA" })).ok, true); assert.deepEqual(w.lark.deleted, ["recCaseB", "recCaseA"]);
});
test("Unknown never removes an earlier row of the chat that a claim or a waiting save belongs to", async (t) => {
  const w = await start(t); for (const id of ["recCaseB", "recCaseC", "recCaseD"]) w.empty(id);
  await w.claim(18, { chatId: "OTHER", caseChatId: "OTHER", threadId: "OTHER" });
  w.lark.down = true; await w.save({ recordId: "recCaseB", agentName: "Amy", username: "player1", brand: "RM", inquiry: ["KYC"], status: "Solved", chatLink: LINK }); w.lark.down = false;
  const answer = JSON.parse((await unknownTick({ env: w.env, body: JSON.stringify({ agentName: "Amy", threadId: "THA", chatId: "CHATA", recordId: "recCaseD", staleRecordIds: ["recCaseA", "recCaseB", "recCaseC"], reason: "Non-VVIP" }) })).body);
  assert.deepEqual([answer.staleDeleted, answer.deleted, [...w.cases.keys()]], [["recCaseC"], "recCaseD", ["recCaseA", "recCaseB"]]);
});

// ---- the free bonus limit ----
test("the free bonus limit counts a claim that only the claim log knows, once, and only of today", async (t) => {
  const w = await start(t); w.empty("recCaseB"); w.empty("recCaseC"); const today = "2026-12-30";
  await w.claim(18, { caRecordId: "recCaseA" }); await w.claim(20, { caRecordId: "recCaseB" }); await w.undo({ caRecordId: "recCaseB" }); await w.pass(5_000);
  const logged = await claimsOnCases(w.env, ["recCaseA", "recCaseB", "recCaseC"]), rows = [...w.cases.values()];
  assert.deepEqual(claimsTodayFrom(rows, "RM", today), []); assert.deepEqual(withLoggedClaims([], logged, today), [{ recordId: "recCaseA", inquiry: ["LTV"], logged: true }]);
  assert.equal(withLoggedClaims([{ recordId: "recCaseA", inquiry: ["LTV"] }], logged, today).length, 1); assert.deepEqual(withLoggedClaims([], logged, "2026-12-31"), []);
  const b = w.browser(), s = b.card("recCaseC"), row = (recordId) => ({ claimsDay: today, claimsToday: [{ recordId, inquiry: ["TOP LTV"], logged: true }], claimedHere: [{ program: "ltvTest", inquiry: "TOP LTV" }] });
  s.matchedRow = row("recCaseA"); assert.equal(b.freeBonusGivenToday(s), "TOP LTV");
  s.matchedRow = row("recCaseC"); assert.equal(b.freeBonusGivenToday(s), "TOP LTV", "this chat's own row, but the card does not show the claim"); assert.equal(b.claimedBefore(s, "ltvTest"), true);
  s.claimedPrograms = { ltvTest: true }; assert.deepEqual([b.freeBonusGivenToday(s), b.claimedBefore(s, "ltvTest")], ["", false]);
});
test("a whole lookup: a claim of another chat whose row stayed empty is in the limit; the claim log away: a warning, and the lookup still works", async (t) => {
  const w = await start(t); w.empty("recCaseB", "player1", { link: { link: "https://my.livechatinc.com/chats/OLD/OLD", text: "x" } }); await w.claim(18, { caRecordId: "recCaseB" });
  const look = async () => JSON.parse((await lookup({ httpMethod: "POST", env: w.env, headers: {}, waitUntil() {}, body: JSON.stringify({ username: "player1", brand: "RM", agentName: "Amy", chatLink: LINK }) })).body);
  assert.deepEqual((await look()).row.claimsToday, [{ recordId: "recCaseB", inquiry: ["LTV"], logged: true }]);
  w.down.worker = true; const got = await look(); assert.deepEqual([got.ok, got.row.claimsToday], [true, []]); assert.ok(got.lookupWarnings.includes("Free bonus limit (claim log)"));
});
test("what the agent changes while a save is running is shown as not saved yet", async (t) => {
  const w = await start(t), b = w.browser(); b.card("recCaseA", { inquiry: ["KYC"], status: "Solved" });
  let free; w.hold = new Promise((resolve) => { free = resolve; }); const save = b.submitRecord("THA", { auto: false }); await settle(); b.s.status = "Unsolved"; free(); await save;
  assert.deepEqual([w.saved("recCaseA")[1], b.s.logged, b.isCaseDirty(b.s)], ["Solved", true, true]);
});
