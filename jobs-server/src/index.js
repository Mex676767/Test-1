// Worker "rtn-import-jobs": runs the three import scripts inside Cloudflare (jobs.js, runner.js). It has no address and no keys.
// Every 5 minutes it looks at its setting RUN_JOB and prints how far it is; `npx wrangler tail rtn-import-jobs` shows that.
import { DurableObject } from "cloudflare:workers";
import { JobRunner } from "./runner.js";

export class ImportJobs extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.runner = new JobRunner({
      storage: ctx.storage, setting: env.RUN_JOB,
      profile: { ask: (what, input) => env.PROFILE.ask(what, input), fields: (table) => env.PROFILE.fields(table), page: (table, query) => env.PROFILE.page(table, query) },
      claims: (what, input) => env.CLAIM_LOG.get(env.CLAIM_LOG.idFromName("claims")).ask(what, input),
    });
  }
  tick() { return this.runner.tick(); }
  alarm() { return this.runner.turn(); }
}

export default { scheduled: async (event, env) => { await env.IMPORT_JOBS.get(env.IMPORT_JOBS.idFromName("jobs")).tick(); } };
