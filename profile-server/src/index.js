// Worker "rtn-player-profile": the only place that writes to the two Player Profile tables (see ledger.js and hub.js).
// Every widget server must use this one Worker, or a claim could be counted twice.
//   GET  /health   is it running? No player data.
//   POST /<what>   the widget's server only (Authorization: Bearer <PROFILE_SECRET>)
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { PlayerLedger } from "./ledger.js";
import { ProfileHub } from "./hub.js";
import { profileLark } from "./lark-profile.js";
import { inquirySheet, inquiryTable } from "./lark-inquiry.js";
import { dailyOf } from "./daily-check.js";
import { claimSource } from "./start-total.js";
import { datesOn } from "./date-check.js";
import { caseLark } from "./lark-cases.js";
import { askInside, handleRequest, hubOf, ledgerOf } from "./routes.js";
import { larkInside } from "./inside.js";

export class ProfilePlayer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const hub = hubOf(env);
    this.ledger = new PlayerLedger({
      storage: ctx.storage, lark: profileLark(env), claims: claimSource(env), background: (promise) => ctx.waitUntil(promise.catch((error) => console.error("ledger", error?.message))),
      bonusDates: datesOn(env),
      hub: { switches: () => hub.switches(), find: (player) => hub.find(player), keepRow: (player, row) => hub.keepRow(player, row), report: (item) => hub.report(item).catch(() => false), clear: (id) => hub.clear(id), only: (player, id) => hub.only(player, id), knowCases: (player, ids) => hub.knowCases(player, ids) },
    });
  }
  async ask(what, input) { return this.ledger[what](input); }
  async alarm() { await this.ledger.run(); }
}

export class ProfileHubObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hub = new ProfileHub({
      storage: ctx.storage, lark: profileLark(env), inquiries: { table: inquiryTable(env), sheet: inquirySheet(env) }, daily: dailyOf(env), wake: (player) => ledgerOf(env, player).ask("run"), datesOf: (player) => ledgerOf(env, player).ask("dateLook", { player, what: "look", wake: true }),
      background: (promise) => ctx.waitUntil(promise.catch((error) => console.error("inquiries", error?.message))),
    });
  }
  switches() { return this.hub.switches(); }
  goLive(input) { return this.hub.goLive(input); }
  overview() { return this.hub.overview(); }
  toppedUp(input) { return this.hub.toppedUp(input); }
  note(line) { return this.hub.note(line); }
  problem(id) { return this.hub.problem(id); }
  report(item) { return this.hub.report(item); }
  clear(id) { return this.hub.clear(id); }
  find(player) { return this.hub.find(player); }
  only(player, recordId) { return this.hub.only(player, recordId); }
  knowCases(player, ids) { return this.hub.knowCases(player, ids); }
  datesFilled(input) { return this.hub.datesFilled(input); }
  lastUser(input) { return this.hub.lastUser(input); }
  cleanupFacts(cases) { return this.hub.cleanupFacts(cases); }
  cleaned(input) { return this.hub.cleaned(input); }
  casesCleaned() { return this.hub.casesCleaned(); }
  keepRow(player, row, how) { return this.hub.keepRow(player, row, how); }
  players(query) { return this.hub.players(query); }
  player(id) { return this.hub.player(id); }
  refresh() { return this.hub.refresh(); }
  link(input) { return this.hub.link(input); }
  // Inquiries: saved cases, the report, and the script's steps. A refusal is an answer here too.
  async inquiries(what, ...input) { try { return await this.hub.book[what](...input); } catch (error) { if (error?.status === 400) return { refused: error.message }; throw error; } }
  async inquiriesGoLive(input) { try { return await this.hub.inquiriesGoLive(input); } catch (error) { if (error?.status === 400) return { refused: error.message }; throw error; } }
  async checkStart(mode) { try { return await this.hub.daily.start(mode); } catch (error) { if (error?.status === 400) return { refused: error.message }; throw error; } }
  checkResult(id) { return this.hub.daily.result(id); }
  checkResolve(id, how) { return this.hub.daily.resolve(id, how); }
  inquiriesAdded(input) { return this.hub.inquiriesAdded(input); }
  inquiryReport(query) { return this.hub.reportOf(query); }
  inquiryDetail(query, how) { return this.hub.detail(query, how); }
  inquiryOptions() { return this.hub.options(); }
  alarm() { return this.hub.alarm(); }
}

// For the clean-up Worker only, which has no Lark keys (lark-cases.js). Not on the internet.
export class LarkCases extends WorkerEntrypoint {
  count() { return caseLark(this.env).count(); }
  list(pageToken) { return caseLark(this.env).list(pageToken); }
  get(ids) { return caseLark(this.env).get(ids); }
  profiles(group, ids) { return caseLark(this.env).profiles(group, ids); }
  remove(ids) { return caseLark(this.env).remove(ids); }
}

// Only for the jobs Worker (jobs-server/), through its service binding: there is no address for it. Take it out with that Worker.
export class InsideJobs extends WorkerEntrypoint {
  ask(what, input) { return askInside(this.env, what, input); }
  fields(table) { return larkInside(this.env).fields(table); }
  page(table, query) { return larkInside(this.env).page(table, query); }
}

export default { fetch: handleRequest };
