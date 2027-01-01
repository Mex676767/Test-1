// Runs a script in short turns. A turn is at most a few minutes; a script needs longer, and a deploy can end it at any moment. So
// every answer it gets is written down. In the next turn the script starts from the top, gets the same answers out of the notes in
// no time, and goes on where it was. When it ends, the notes are deleted: player names are in them.
//
// The setting RUN_JOB starts a run ("<job> <dry|import|check> <number>"). Each text runs once. "off" stops a run that is going on.
// No run works between 14:30 and 17:30 Malaysia time: a dry run starts again after it, an import goes on after it.
//
// An import needs the number of the last dry run of the same job. That dry run must have ended well, not more than 60 minutes ago,
// and what the script reads now must be the same. Otherwise nothing is written.
//
// SQL table notes: one answer, in parts. Storage: run -> what is going on; last -> the last result; used -> the texts that ran;
// dry:<job> -> the number of the last good dry run; kept -> what the scripts remember between two runs.
import { JOBS, mayAsk } from "./jobs.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const TURN_MS = 5 * MINUTE, LONG_PAUSE_MS = 90_000, DRY_RUN_MS = HOUR, SHOWN_MS = 24 * HOUR;
const TRIES = 5, PART = 400_000, BLOCK = 40;
const clock = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 16).replace("T", " ");
const minuteOf = (ms) => Math.floor((ms + 8 * HOUR) % (24 * HOUR) / MINUTE);
// The end of the quiet time, or 0.
export const quietUntil = (ms) => { const at = minuteOf(ms); return at >= 870 && at < 1_050 ? ms - (ms % MINUTE) + (1_050 - at) * MINUTE : 0; };
// An import must be done before the quiet time.
const tooLate = (ms) => { const at = minuteOf(ms); return at >= 810 && at < 1_050; };
// Short, and only to see that the script asks the same as the time before.
function printOf(text) { let hash = 2_166_136_261; for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16_777_619); return `${text.length}.${(hash >>> 0).toString(36)}`; }
export function parse(setting) {
  const [, job, mode, number] = /^([a-z-]+) (dry|import|check) (\d{1,6})$/.exec(String(setting || "").trim()) || [];
  return Object.hasOwn(JOBS, job || "") && JOBS[job].modes[mode] ? { job, mode, number } : null;
}

export class JobRunner {
  constructor({ storage, setting, profile, claims, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), print = console.log, number = () => String(1_000 + crypto.getRandomValues(new Uint16Array(1))[0] % 9_000) }) {
    Object.assign(this, { storage, setting: String(setting || "").trim(), profile, claims, now, sleep, print, number, busy: false, round: 0 });
    storage.sql.exec("CREATE TABLE IF NOT EXISTS notes (n INTEGER NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (n, part))");
  }

  // ---- every 5 minutes ----
  async tick() {
    const run = await this.storage.get("run"), wanted = this.setting === "off" || !this.setting ? "" : this.setting;
    if (run && run.setting !== wanted) { await this.finish(run, { ok: false, problem: "Stopped by the setting RUN_JOB." }); return this.show(); }
    if (run) { if (!this.busy && !(await this.storage.getAlarm())) await this.storage.setAlarm(this.now() + 1_000); return this.show(); }
    if (wanted && !((await this.storage.get("used")) || []).includes(wanted)) await this.begin(wanted);
    return this.show();
  }
  async begin(setting) {
    const asked = parse(setting), at = this.now(), no = (problem) => this.finish({ setting, startedAt: at }, { ok: false, problem: `${problem} Nothing was written.` });
    if (!asked) return no("RUN_JOB is not one of the texts in wrangler.jsonc.");
    if (asked.mode === "import") {
      const dry = await this.storage.get(`dry:${asked.job}`);
      if (tooLate(at)) return no("An import does not start between 13:30 and 17:30. Do the dry run again after that.");
      if (!dry || dry.number !== asked.number) return no("This is not the number of the last good dry run. Do the dry run again.");
      if (!(at - dry.at >= 0 && at - dry.at <= DRY_RUN_MS)) return no("The dry run is older than 60 minutes. Do it again.");
      await this.storage.delete(`dry:${asked.job}`); // good for one import
    } else if (quietUntil(at)) return this.print(`"${setting}" waits until 17:30.`);
    await this.forget();
    await this.storage.put("run", { setting, ...asked, startedAt: at, tries: 0, step: 0, line: "" });
    await this.storage.setAlarm(at + 1_000);
  }

  // ---- one turn, from the alarm ----
  async turn() {
    if (this.busy) return;
    const run = await this.storage.get("run");
    if (!run) return;
    const quiet = quietUntil(this.now());
    // Started again and again without one step more: something ends it each time (too much memory, for example).
    const notes = this.noted();
    run.stuck = run.seen === notes ? (run.stuck || 0) + 1 : 0; run.seen = notes;
    if (run.stuck > TRIES) { await this.finish(run, { ok: false, problem: "It was ended several times at the same place. Send this to Claude." }); return this.show(); }
    await this.storage.put("run", run);
    if (run.setting !== this.setting || quiet) { if (quiet) await this.rest(run, quiet); return; } // another setting: the next tick ends it
    this.busy = true;
    try {
      const got = await this.play(run);
      if (got.later) return await this.rest(run, got.later);
      if (got.broken) {
        if (++run.tries < TRIES) { await this.storage.put("run", run); return await this.storage.setAlarm(this.now() + run.tries * MINUTE); }
        return await this.finish(run, { ok: false, problem: got.broken, lines: got.lines });
      }
      await this.finish(run, got);
    } finally { this.busy = false; }
    await this.show();
  }
  // What a dry run has read is old after the quiet time, so it starts again.
  async rest(run, at) {
    run.stuck = 0; run.seen = -1;
    if (run.mode !== "import" && quietUntil(this.now())) { await this.forget(); run.step = 0; }
    await this.storage.put("run", { ...run, tries: 0 });
    await this.storage.setAlarm(Math.max(at, this.now() + 1_000));
  }

  async play(run) {
    const job = JOBS[run.job], importing = run.mode === "import", began = this.now(), kept = (await this.storage.get("kept")) || {}, lines = [], round = this.round;
    let step = 0, stop, stopped = false;
    const halt = new Promise((resolve) => { stop = (how) => { stopped = true; resolve(how); }; }), never = () => new Promise(() => {}); // the script just waits; it is not told
    const last = this.noted();
    const ask = async (key, live) => {
      if (stopped) return never();
      const n = step += 1;
      try {
        if (n <= last) {
          const note = this.note(n);
          if (note.key !== key) { stop({ broken: "The run cannot go on: the script asked something else than before. Start it again.", final: true }); return never(); }
          return note.answer;
        }
        const now = this.now(), quiet = quietUntil(now);
        if (quiet || now - began > TURN_MS) { stop({ later: quiet || now }); return never(); }
        const answer = await live();
        if (stopped) return never();
        if (round !== this.round) { stop({ gone: true }); return never(); } // ended from outside: nothing may come into the notes of the next run
        this.keep(n, { key, answer }); run.step = n;
        return answer;
      } catch (error) { stop({ broken: `The notes could not be used: ${String(error?.message || error).slice(0, 200)}` }); return never(); }
    };
    const fetcher = async (address, { body } = {}) => {
      const url = new URL(address), what = url.pathname.slice(1), input = JSON.parse(body || "{}"), reply = ({ status, body: data }) => ({ status, ok: status === 200, json: async () => data });
      if (!mayAsk(url.origin, what, input, importing)) return reply({ status: 400, body: { ok: false, error: `"${what}" is not allowed in this run.` } });
      return reply(await ask(`${url.hostname} ${what} ${printOf(body || "")}`, async () => {
        try {
          if (url.hostname.startsWith("profile")) return await this.profile.ask(what, input);
          const { status = 200, ...data } = await this.claims(what, input);
          return { status: data.ok ? 200 : /is not a function/.test(data.error) ? 404 : status, body: data }; // 404: the Worker is older than this question
        } catch (error) { return { status: 502, body: { ok: false, error: `no answer (${String(error?.message || error).slice(0, 120)})` } }; }
      }));
    };
    const lark = async (key, live) => {
      const got = await ask(key, async () => { try { return await live(); } catch (error) { return { error: { message: String(error?.message || error).slice(0, 200) } }; } });
      if (got.error) throw Object.assign(new Error(got.error.message), got.error);
      return got;
    };
    const tools = {
      fetcher, log: (text) => { lines.push(String(text)); },
      reader: {
        listFields: async (table) => (await lark(`fields ${table}`, () => this.profile.fields(table))).fields,
        searchPage: (table, conditions, query = {}) => { if (conditions?.length) throw new Error("Only whole tables are read here."); return lark(`page ${table} ${printOf(JSON.stringify(query))}`, () => this.profile.page(table, query)); },
      },
      // A short pause is waited for. A long one ends the turn; the alarm goes on after it.
      pause: async (ms) => {
        if (step < last && ms < LONG_PAUSE_MS) return;
        if (ms < LONG_PAUSE_MS) { if (stopped) return never(); return this.sleep(ms); }
        if (stopped) return never();
        const n = step += 1;
        if (n <= last) return;
        this.keep(n, { key: "pause", answer: null }); run.step = n;
        stop({ later: this.now() + ms });
        return never();
      },
      // An import can go on after the quiet time; its dry run was looked at when it began.
      now: () => (importing ? run.startedAt : this.now()),
      dryRuns: { read: (part) => kept[part] || null, write: (part, value) => { kept[part] = structuredClone(value); } },
      // The yes was given with the number. Here it only counts when the script reads the same now as in the dry run.
      question: async (_text, { numbers = [], before = [] } = {}) => {
        const fixed = (list) => JSON.stringify(list.filter((line) => !job.may?.test(line)));
        return importing && numbers.length && fixed(numbers) === fixed(before) ? "YES" : "";
      },
    };
    const ended = job.run(job.modes[run.mode], tools).then((got) => ({ ok: job.ok(got), good: run.mode === "dry" && job.good(got), lines }), (error) => ({ ok: false, problem: String(error?.message || error).slice(0, 1_000), lines }));
    const got = await Promise.race([ended, halt]);
    run.line = lines.filter((line) => line.trim()).at(-1)?.trim().slice(0, 200) || "";
    if (got.gone) return { ok: false, gone: true };
    if (got.broken) { if (got.final) run.tries = TRIES; return { ...got, lines }; }
    if (!got.later) await this.storage.put("kept", kept);
    return got;
  }

  // ---- the end ----
  async finish(run, { ok, good = false, problem = "", lines = [], gone = false }) {
    if (gone) return; // it was ended from outside
    this.round += 1;
    const at = this.now(), used = (await this.storage.get("used")) || [];
    let number = "";
    while (good && (!number || used.includes(`${run.job} import ${number}`))) number = this.number(); // a text that ran cannot run again
    if (run.mode === "dry") { if (good) await this.storage.put(`dry:${run.job}`, { number, at }); else await this.storage.delete(`dry:${run.job}`); }
    await this.storage.put("last", { setting: run.setting, mode: run.mode || "", job: run.job || "", startedAt: run.startedAt, at, ok, problem, number, lines });
    await this.storage.put("used", [...used.slice(-200), run.setting]);
    await this.storage.delete("run");
    await this.forget();
  }

  // ---- what can be read with wrangler tail ----
  async show() {
    const run = await this.storage.get("run"), last = await this.storage.get("last"), at = this.now();
    if (run) { const alarm = await this.storage.getAlarm(); return this.print(`RUNNING "${run.setting}" since ${clock(run.startedAt)}: ${run.step} steps.${run.line ? ` ${run.line}` : ""}${!this.busy && alarm > at + MINUTE ? ` It goes on at ${clock(alarm)}.` : ""}`); }
    if (!last) return this.print(`RUN_JOB is "${this.setting || "off"}". Nothing ran yet.`);
    const head = `${last.ok ? "FINISHED" : last.problem ? "STOPPED" : "FINISHED, BUT LOOK"}: "${last.setting}", ${clock(last.startedAt)} to ${clock(last.at)}.`;
    if (at - last.at > SHOWN_MS) return this.print(`${head} Nothing is running.`);
    for (let i = 0; i < last.lines.length; i += BLOCK) this.print(last.lines.slice(i, i + BLOCK).join("\n"));
    const until = last.at + DRY_RUN_MS;
    return this.print(`${head}${last.problem ? ` ${last.problem}` : ""}${last.number ? (at < until ? ` The import is "${last.job} import ${last.number}", until ${clock(until)}. Only after the owner's yes.` : " The 60 minutes are over: an import needs a new dry run.") : last.mode === "dry" && last.job !== "grace" ? " No import can follow on this dry run." : ""} Nothing is running.`);
  }

  // ---- the notes ----
  noted() { return this.storage.sql.exec("SELECT MAX(n) AS n FROM notes").toArray()[0]?.n || 0; }
  note(n) { return JSON.parse(this.storage.sql.exec("SELECT text FROM notes WHERE n = ? ORDER BY part", n).toArray().map(({ text }) => text).join("")); }
  keep(n, value) { const text = JSON.stringify(value); for (let part = 0; part * PART < text.length; part++) this.storage.sql.exec("INSERT INTO notes (n, part, text) VALUES (?, ?, ?)", n, part, text.slice(part * PART, (part + 1) * PART)); }
  async forget() { this.storage.sql.exec("DELETE FROM notes"); }
}
