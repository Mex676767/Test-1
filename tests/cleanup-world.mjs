// The clean-up Worker on top of the fake Lark and the real profile and claim Workers (profile-world.mjs). Nothing real is called.
import { CaseCleanup } from "../cleanup-server/src/cleanup.js";
import { Hand } from "../cleanup-server/src/hand.js";
import { answer } from "../cleanup-server/src/routes.js";
import { handleRequest } from "../claim-server/src/routes.js";
import { caseLark } from "../profile-server/src/lark-cases.js";
import { replacedRows } from "../profile-server/src/claim-totals.js";
import { Storage, T, world } from "./profile-world.mjs";

export const CLAIM_SECRET = "test-claim-secret-0123456789-0123456789";
export const CLAIM_URL = "https://claims.test";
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
  // The private entry of the profile Worker: each call makes it anew, and what goes through is copied.
  w.larkCases = () => Object.fromEntries(["count", "list", "get", "profiles", "remove"].map((name) => [name, async (...input) => structuredClone(await caseLark(w.workerEnv)[name](...structuredClone(input)))]));
  const make = () => new CaseCleanup({ storage, lark: w.larkCases(), mode: settings.mode, keep: settings.keep, dailyWrites: settings.dailyWrites, rowNow: replacedRows(w.replaced),
    hub: { cleanupFacts: async (cases) => structuredClone(await w.hub.cleanupFacts(structuredClone(cases))), cleaned: (input) => { if (w.markFails) throw new Error("hub down"); return w.hub.cleaned(input); } },
    ledger: async (player, what, input) => structuredClone(await w.ledgerFor(player.key)[what](input)), claims });
  w.cleanup = make();
  w.cleanupAgain = () => { w.cleanup = make(); }; // the object was restarted, or the setting was changed
  // A deploy with this CLEANUP_RUN, and then what the cron does. The run itself is rung by w.ring.
  w.said = []; let number = 4_820;
  w.byHand = async (text = w.byHandText) => { w.byHandText = text; await new Hand({ cleanup: w.cleanup, setting: text, print: (line) => w.said.push(line), number: () => String(number += 1) }).tick(); return w.said.at(-1); };
  // The copy of the profile tables is read again every hour in real life.
  w.synced = async () => w.hub.storage.put("counts", { TC: { rows: 1, at: Date.now() }, ZYRA: { rows: 1, at: Date.now() } });
  w.at = (time) => { w.offset += Date.parse(`${time}+08:00`) - Date.now(); };
  // Rings the alarms of the clean-up until the run is over, at most so many.
  w.ring = async (most = 500) => {
    let rung = 0;
    for (; rung < most && await storage.get("run") && storage.alarmAt !== null; rung++) { if (storage.alarmAt > Date.now()) w.offset += storage.alarmAt - Date.now(); storage.alarmAt = null; await w.synced(); await w.cleanup.alarm(); }
    return rung;
  };
  w.run = async (kind, limit) => { await w.cleanup.start({ kind, limit }); await w.ring(); return (await storage.get("last"))?.[kind]; };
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
  if (site) Object.assign(w.env, { CLAIM_LOG_URL: CLAIM_URL, CLAIM_LOG_SECRET: CLAIM_SECRET });
  const workerEnv = { CLAIM_LOG_SECRET: CLAIM_SECRET, CLAIM_LOG: w.workerEnv.CLAIM_LOG, CASE_CLEANUP_OBJECT: { idFromName: (name) => name, get: () => ({ ask: async (what, input) => { if (w.cleanupDown) throw new Error("no answer"); return structuredClone(await answer(w.cleanup, what, input)); } }) } };
  w.claimFetch = (url, options) => handleRequest(new Request(url, options), workerEnv);
  const before = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => (String(url).startsWith(CLAIM_URL) ? w.claimFetch(String(url), options) : before(url, options));
  return w;
}
export { DAY, HOUR, MIN, T };
