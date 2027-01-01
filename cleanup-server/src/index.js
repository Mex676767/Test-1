// Worker "rtn-case-cleanup": the automatic clean-up of Customer Approaching, and the copy of every row it deleted (cleanup.js).
// No address on the internet and no keys. Lark: through the private entry LarkCases of the Player Profile Worker, which has the
// Lark keys. The site reads the copies through the claim Worker.
//   every hour       counts the table, and begins a run when it is time
//   every 5 minutes  the setting CLEANUP_RUN (hand.js), and the result in the log
import { DurableObject } from "cloudflare:workers";
import { replacedRows } from "../../profile-server/src/claim-totals.js";
import { CaseCleanup } from "./cleanup.js";
import { Hand } from "./hand.js";
import { answer, cleanupOf } from "./routes.js";

const HOURLY = "7 * * * *"; // the same as in wrangler.jsonc

export class CaseCleanupObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const hub = () => env.PROFILE_HUB.get(env.PROFILE_HUB.idFromName("hub")), lark = env.LARK_CASES;
    this.cleanup = new CaseCleanup({
      storage: ctx.storage, mode: String(env.CASE_CLEANUP || "").trim().toLowerCase(), dailyWrites: Number(env.CLEANUP_DAILY_WRITES) || 45_000, rowNow: replacedRows(env.DAILY_CHECK_REPLACED),
      lark: { count: () => lark.count(), list: (pageToken) => lark.list(pageToken), get: (ids) => lark.get(ids), profiles: (group, ids) => lark.profiles(group, ids), remove: (ids) => lark.remove(ids) },
      hub: { cleanupFacts: (cases) => hub().cleanupFacts(cases), cleaned: (input) => hub().cleaned(input) },
      ledger: (player, what, input) => env.PROFILE_PLAYER.get(env.PROFILE_PLAYER.idFromName(player.key)).ask(what, input),
      claims: async (what, input) => { const got = await env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input); if (!got?.ok) throw new Error(`The claim database: ${got?.error || "no answer"}`); return got; },
    });
    this.hand = new Hand({ cleanup: this.cleanup, setting: env.CLEANUP_RUN });
  }
  ask(what, input) { return answer(this.cleanup, what, input); }
  tick() { return this.cleanup.tick(); }
  byHand() { return this.hand.tick(); }
  alarm() { return this.cleanup.alarm(); }
}

export default { async scheduled({ cron }, env) { const cleanup = cleanupOf(env); await (cron === HOURLY ? cleanup.tick() : cleanup.byHand()); } };
