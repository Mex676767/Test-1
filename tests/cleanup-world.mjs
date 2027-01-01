// The clean-up Worker on top of the fake Lark and the real profile and claim Workers (profile-world.mjs). Nothing real is called.
import { CaseCleanup } from "../cleanup-server/src/cleanup.js";
import { caseLark } from "../cleanup-server/src/lark-cases.js";
import { answer, handleRequest } from "../cleanup-server/src/routes.js";
import { replacedRows } from "../profile-server/src/claim-totals.js";
import { Storage, T, world } from "./profile-world.mjs";

export const CLEANUP_SECRET = "test-cleanup-secret-0123456789-0123456789";
export const CLEANUP_URL = "https://cleanup.test";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// keep: how many of the newest rows always stay (8,000 in real life).
export async function cleanupWorld(t, { mode = "on", keep = 1, dailyWrites, site = true } = {}) {
  const w = await world(t, { read: true, inquiries: true, dates: true });
  w.workerEnv.CLEANUP_TABLE = T.ca;
  await w.hub.storage.put("old", { done: true }); // all old inquiry lines are in the database
  w.restart();
  const storage = w.cleanupStorage = new Storage();
  const settings = w.settings = { mode, keep, dailyWrites };
  const claims = async (what, input) => { const got = await w.workerEnv.CLAIM_LOG.get("claims").ask(what, input); if (!got.ok) throw new Error(`The claim database: ${got.error}`); return got; };
  const make = () => new CaseCleanup({ storage, lark: caseLark(w.workerEnv), mode: settings.mode, keep: settings.keep, dailyWrites: settings.dailyWrites, rowNow: replacedRows(w.replaced),
    hub: { cleanupFacts: async (cases) => structuredClone(await w.hub.cleanupFacts(structuredClone(cases))), cleaned: (input) => { if (w.markFails) throw new Error("hub down"); return w.hub.cleaned(input); } },
    ledger: async (player, what, input) => structuredClone(await w.ledgerFor(player.key)[what](input)), claims });
  w.cleanup = make();
  w.cleanupAgain = () => { w.cleanup = make(); }; // the object was restarted, or the setting was changed
  // The copy of the profile tables is read again every hour in real life.
  w.synced = async () => w.hub.storage.put("counts", { TC: { rows: 1, at: Date.now() }, ZYRA: { rows: 1, at: Date.now() } });
  w.at = (time) => { w.offset += Date.parse(`${time}+08:00`) - Date.now(); };
  // Rings the alarms of the clean-up until the run is over, at most so many.
  w.ring = async (most = 500) => {
    let rung = 0;
    for (; rung < most && await storage.get("run") && storage.alarmAt !== null; rung++) { if (storage.alarmAt > Date.now()) w.offset += storage.alarmAt - Date.now(); storage.alarmAt = null; await w.synced(); await w.cleanup.alarm(); }
    return rung;
  };
  w.run = async (kind, limit) => { const got = await answer(w.cleanup, "start", { kind, limit }); if (!got.ok) throw new Error(got.error); await w.ring(); return (await storage.get("last"))?.[kind]; };
  // A case that is right everywhere: the row, the claim log, the profile, its dates and the inquiry database.
  w.goodClaim = async (amount = 18, { inquiry = "Grace Period", username = "player1", over = {} } = {}) => {
    const id = w.openCase({ Username: username }); w.claimLine(id, amount, { inquiry, program: "grace", at: Date.now() });
    await w.save(id, { inquiry: [inquiry], releasedAmount: `RM${amount}`, chatLink: `https://my.livechatinc.com/chats/CHAT1/TH-${id}`, chatId: "CHAT1", threadId: `TH-${id}`, accountKey: "lc1", ...over });
    await w.settle(); await w.pass(10 * MIN);
    return id;
  };
  w.goodInquiry = async (inquiry = "PG Maintenance", over = {}) => { const id = w.openCase(); await w.save(id, { inquiry: [inquiry], status: "Solved", releasedAmount: "", claimSecret: false, ...over }); await w.settle(); await w.pass(10 * MIN); return id; };
  w.later = async (days = 3) => { await w.pass(days * DAY); };
  w.rowsLeft = () => [...w.tables[T.ca].keys()];
  w.copyOf = (id) => w.cleanup.all("SELECT * FROM copies WHERE record_id = ?", id)[0];
  w.why = async () => Object.fromEntries((await w.cleanup.status()).stays.map(({ code, ids }) => [code, ids]));
  // The site's requests to the Worker.
  if (site) Object.assign(w.env, { CLEANUP_SERVER_URL: CLEANUP_URL, CLEANUP_SECRET });
  const workerEnv = { CLEANUP_SECRET, CASE_CLEANUP_OBJECT: { idFromName: (name) => name, get: () => ({ ask: async (what, input) => structuredClone(await answer(w.cleanup, what, input)) }) } };
  w.cleanupFetch = (url, options) => { if (w.cleanupDown) throw new TypeError("fetch failed"); return handleRequest(new Request(url, options), workerEnv); };
  const before = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => (String(url).startsWith(CLEANUP_URL) ? w.cleanupFetch(String(url), options) : before(url, options));
  return w;
}
export { DAY, HOUR, MIN, T };
