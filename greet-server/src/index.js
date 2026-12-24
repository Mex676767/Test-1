// Worker "rtn-auto-greet": receives LiveChat's webhooks and greets new chats (see greeter.js).
//   POST /hook/lc1|lc2        LiveChat's webhooks (checked by the secret LiveChat sends with each one)
//   POST /sync|claim/lc1|lc2  the widget's server only (Authorization: Bearer <GREET_SECRET>)
//   GET  /health              is it receiving webhooks? No names, messages or logins.
import { DurableObject } from "cloudflare:workers";
import { AccountGreeter, sameText, webhookSecret } from "./greeter.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export class GreetAccount extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.greeter = new AccountGreeter({ storage: ctx.storage, secret: env.GREET_SECRET, fetch: (url, init) => fetch(url, init), ...(env.LIVECHAT_API ? { api: env.LIVECHAT_API } : {}) });
  }
  hook(action, payload) { return this.greeter.hook(action, payload); }
  sync(input) { return this.greeter.sync(input); }
  claim(input) { return this.greeter.claim(input); }
  health() { return this.greeter.health(); }
  alarm() { return this.greeter.alarm(); }
}

let hookSecret = null;

export default {
  async fetch(request, env) {
    if (String(env.GREET_SECRET || "").length < 32) return json(503, { ok: false, error: "GREET_SECRET is not set (32 characters or more)." });
    const account = (key) => env.GREET_ACCOUNT.get(env.GREET_ACCOUNT.idFromName(key));
    const [, what, key] = new URL(request.url).pathname.split("/");
    try {
      if (what === "health" && request.method === "GET") return json(200, { ok: true, lc1: await account("lc1").health(), lc2: await account("lc2").health() });
      if (request.method !== "POST" || !/^lc[12]$/.test(key || "")) return json(404, { ok: false });
      if (what === "hook") {
        const body = await request.json().catch(() => null);
        hookSecret ||= webhookSecret(env.GREET_SECRET);
        if (!body || !sameText(body.secret_key, await hookSecret)) return json(401, { ok: false });
        await account(key).hook(String(body.action || ""), body.payload || {});
        return json(200, { ok: true });
      }
      if (what === "sync" || what === "claim") {
        if (!sameText(request.headers.get("Authorization"), `Bearer ${env.GREET_SECRET}`)) return json(401, { ok: false });
        const body = await request.json().catch(() => null);
        if (!body?.login || (what === "sync" ? !body.token : !body.threadId)) return json(400, { ok: false });
        return json(200, { ok: true, ...(await account(key)[what](body)) });
      }
      return json(404, { ok: false });
    } catch (error) {
      console.error(what, key, error?.message);
      return json(500, { ok: false });
    }
  },
};
