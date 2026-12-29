// Worker "rtn-claim-log": the Bonus Claim Log. One Durable Object holds every line (see book.js).
//   GET  /health   is it running? No data.
//   POST /<what>   the widget's server and scripts/claim-log.mjs only (Authorization: Bearer <CLAIM_LOG_SECRET>)
import { DurableObject } from "cloudflare:workers";
import { ClaimBook } from "./book.js";
import { claimBase, claimSheet } from "./lark-claims.js";
import { answer, handleRequest } from "./routes.js";

export class ClaimLogObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.book = new ClaimBook({ storage: ctx.storage, base: claimBase(env), sheet: claimSheet(env) });
  }
  ask(what, input) { return answer(this.book, what, input); }
  alarm() { return this.book.run(); }
}

export default { fetch: handleRequest };
