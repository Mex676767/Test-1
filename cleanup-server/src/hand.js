// A run by hand, started with the setting CLEANUP_RUN in wrangler.jsonc, so nobody needs a key or an address:
//   "off"          nothing is started
//   "dry 1"        a dry run. For another one: "dry 2", "dry 3", ...
//   "delete 4821"  deletes at most 500 rows. 4821 = the number that the last good dry run gave, for 60 minutes. Only after the
//                  owner's yes, and only when CASE_CLEANUP is "dry" or "on"
// Each text runs once, however often the Worker is deployed. Another text (also "off") stops a run that was started here. The
// result is in the Worker's log every 5 minutes for a day (npx wrangler tail rtn-case-cleanup): numbers and record IDs, no names.
// Storage: hand -> { used, text, kind, id, problem, at, number, good, goodAt }; good = the number that a delete needs
import { HAND_ROWS } from "./cleanup.js";

const HOUR_MS = 3_600_000, GOOD_MS = HOUR_MS, SHOWN_MS = 24 * HOUR_MS, SHOWN_IDS = 20, BLOCK = 20;
const n = (value) => Number(value || 0).toLocaleString("en-US");
const time = (ms) => (ms ? new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 16).replace("T", " ") : "-");
const PHASES = { list: "reading the table", check: "checking the rows", verify: "reading the copies back", delete: "deleting" };
export const parseRun = (setting) => { const [, kind, number] = /^(dry|delete) (\d{1,6})$/.exec(String(setting || "").trim()) || []; return kind ? { kind, number } : null; };

export class Hand {
  constructor({ cleanup, setting, print = console.log, number = () => String(1_000 + crypto.getRandomValues(new Uint32Array(1))[0] % 9_000) }) {
    Object.assign(this, { cleanup, print, number, setting: String(setting || "").trim() || "off" });
  }
  kept() { return this.cleanup.storage.get("hand").then((kept) => kept || { used: [], text: "" }); }
  save(kept) { return this.cleanup.storage.put("hand", kept); }

  async tick() {
    const { cleanup, setting } = this;
    let kept = await this.kept();
    const run = await cleanup.storage.get("run");
    if (run && run.id === kept.id && kept.text !== setting) await cleanup.stop();
    await this.ended(kept);
    kept = await this.kept();
    if (setting !== "off" && !kept.used.includes(setting)) { const waits = await this.begin(kept); if (waits) this.print(`"${setting}" waits: ${waits}`); }
    await this.show();
  }
  // A good dry run that was started here gives the number for one delete.
  async ended(kept) {
    const done = kept.id && kept.kind === "dry" && kept.good === undefined ? ((await this.cleanup.storage.get("last")) || {}).dry : null;
    if (done?.id !== kept.id || !done) return;
    let good = "";
    while (done.ok && done.free && (!good || kept.used.includes(`delete ${good}`))) good = this.number(); // a text that ran cannot run again
    await this.save({ ...kept, good, goodAt: done.at });
  }
  // -> why it has to wait, or nothing
  async begin(kept) {
    const { cleanup, setting } = this, asked = parseRun(setting), now = cleanup.now(), used = [...kept.used.slice(-200), setting];
    const no = (problem) => this.save({ ...kept, used, text: setting, kind: "", id: "", problem: `${problem} Nothing was deleted.`, at: now });
    if (!asked) return void await no("CLEANUP_RUN is not one of the texts in wrangler.jsonc.");
    if (asked.kind === "delete") {
      if (!kept.good || kept.good !== asked.number) return void await no("This is not the number of the last good dry run. Do a dry run again.");
      if (!(now - kept.goodAt >= 0 && now - kept.goodAt <= GOOD_MS)) return void await no("The dry run is older than 60 minutes. Do it again.");
    }
    try {
      const { id } = await cleanup.start({ kind: asked.kind, ...(asked.kind === "delete" ? { limit: HAND_ROWS } : {}), by: "by hand" });
      // A new dry run, and a delete, use up the number before it.
      await this.save({ used, text: setting, kind: asked.kind, id, problem: "", at: now, ...(asked.kind === "delete" ? { good: "" } : {}) });
    } catch (error) {
      if (error.waits) return error.message;
      await no(String(error?.message || error).slice(0, 200));
    }
  }

  async show() {
    const kept = await this.kept(), status = await this.cleanup.status(), { run, last } = status, done = kept.id ? last[kept.kind] : null, now = this.cleanup.now(), lines = [];
    lines.push(`CASE_CLEANUP: "${status.mode}". CLEANUP_RUN: "${this.setting}". Customer Approaching: ${status.rows === null ? "not counted yet" : `${n(status.rows)} rows, counted ${time(status.countedAt)}`}. Deleted in all: ${n(status.deleted)}.`);
    for (const warning of status.warnings) lines.push(`LOOK: ${warning}`);
    if (run) lines.push(`RUNNING since ${time(run.startedAt)}: ${run.kind}, ${PHASES[run.phase]}. ${n(run.looked)} looked at, ${n(run.free)} free, ${n(run.deleted)} deleted.${run.problem ? ` It tries again: ${run.problem}` : ""}`);
    if (!kept.id && kept.problem && now - kept.at < SHOWN_MS) lines.push(`STOPPED: "${kept.text}". ${kept.problem}`);
    if (done?.id === kept.id && done && now - done.at < SHOWN_MS) {
      lines.push(`Rows in the table: ${n(done.rows)}`, `Can be deleted: ${n(done.free)}, made from ${time(done.oldest)} to ${time(done.newest)}`, `Looked at, and stay: ${n(done.stayed)}`);
      for (const { reason, rows, ids } of this.cleanup.staysOf(done.id)) lines.push(`  ${n(rows).padStart(7)}  ${reason}: ${ids.slice(0, SHOWN_IDS).join(", ")}${rows > SHOWN_IDS ? " ..." : ""}`);
      lines.push(`${done.ok ? "FINISHED" : "STOPPED"}: "${kept.text}", ${time(done.startedAt)} to ${time(done.at)}.${done.problem ? ` ${done.problem}` : ""}`);
      if (kept.kind === "dry") lines.push("DRY RUN: nothing was copied and nothing was deleted.", kept.good && now - kept.goodAt <= GOOD_MS ? `The delete of the ${n(Math.min(HAND_ROWS, done.free))} oldest of these rows is "delete ${kept.good}", until ${time(kept.goodAt + GOOD_MS)}. Only after the owner's yes. It cannot be undone.` : "No delete can follow on this dry run. Do it again for that.");
      else lines.push(`${n(done.deleted)} rows deleted, ${n(done.copied)} copied, ${n(done.elsewhere)} were already gone. Rows in the table now: ${done.left === null ? "could not be counted" : n(done.left)}.`);
    }
    for (let i = 0; i < lines.length; i += BLOCK) this.print(lines.slice(i, i + BLOCK).join("\n"));
  }
}
