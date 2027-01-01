// Worker "rtn-case-cleanup": the automatic clean-up of Customer Approaching, and the copy of every row it deleted (cleanup.js).
//   GET  /health   is it running? No data.
//   POST /<what>   the widget's server and scripts/case-cleanup.mjs only (Authorization: Bearer <CLEANUP_SECRET>)
//   every hour     counts the table, and begins a run when it is time
import { DurableObject } from "cloudflare:workers";
import { replacedRows } from "../../profile-server/src/claim-totals.js";
import { CaseCleanup } from "./cleanup.js";
import { caseLark } from "./lark-cases.js";
import { answer, cleanupOf, handleRequest } from "./routes.js";

export class CaseCleanupObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const hub = () => env.PROFILE_HUB.get(env.PROFILE_HUB.idFromName("hub"));
    this.cleanup = new CaseCleanup({
      storage: ctx.storage, lark: caseLark(env), mode: String(env.CASE_CLEANUP || "").trim().toLowerCase(), dailyWrites: Number(env.CLEANUP_DAILY_WRITES) || 45_000, rowNow: replacedRows(env.DAILY_CHECK_REPLACED),
      hub: { cleanupFacts: (cases) => hub().cleanupFacts(cases), cleaned: (input) => hub().cleaned(input) },
      ledger: (player, what, input) => env.PROFILE_PLAYER.get(env.PROFILE_PLAYER.idFromName(player.key)).ask(what, input),
      claims: async (what, input) => { const got = await env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input); if (!got?.ok) throw new Error(`The claim database: ${got?.error || "no answer"}`); return got; },
    });
  }
  ask(what, input) { return answer(this.cleanup, what, input); }
  tick() { return this.cleanup.tick(); }
  alarm() { return this.cleanup.alarm(); }
}

export default { fetch: handleRequest, async scheduled(_event, env) { await cleanupOf(env).tick(); } };
