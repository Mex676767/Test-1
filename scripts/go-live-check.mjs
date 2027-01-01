// The last check before a go-live script writes and turns something ON (owner rule, 28/12/2026): there must be a dry run of
// the last 60 minutes, its numbers are shown again, and the person at the keyboard types YES.
// The dry run is remembered in one small file in the computer's temporary folder: the time, the table IDs and the numbers.
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRY_RUN_MS = 60 * 60_000;
const file = (part) => join(tmpdir(), `rtn-go-live-${part}.json`);
export const dryRunFile = {
  read(part) { try { return JSON.parse(readFileSync(file(part), "utf8")); } catch (_) { return null; } },
  write(part, dryRun) { writeFileSync(file(part), JSON.stringify(dryRun)); },
};
// No answer (the window was closed) is not a yes.
export const askPerson = (text) => new Promise((resolve) => {
  const line = createInterface({ input: process.stdin, output: process.stdout });
  line.once("close", () => resolve(""));
  line.question(text, (answer) => { resolve(answer); line.close(); });
});

const clock = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(11, 16);
const indent = (lines) => lines.map((line) => `  ${line}`).join("\n");

export function goLiveCheck({ part, url, tables, dryRuns = dryRunFile, question = askPerson, now = () => Date.now(), log = console.log }) {
  const place = JSON.stringify([url.replace(/\/+$/, ""), tables]);
  return {
    remember(numbers) {
      dryRuns.write(part, { at: now(), place, numbers });
      log(`\nThis dry run is good for 60 minutes, until ${clock(now() + DRY_RUN_MS)}.`);
    },
    // Called before anything else is done.
    dryRun() {
      const dryRun = dryRuns.read(part), age = now() - (dryRun?.at || 0);
      if (!Array.isArray(dryRun?.numbers) || !(age >= 0 && age <= DRY_RUN_MS)) throw new Error("There was no dry run in the last 60 minutes. Run the same script without an option first. Nothing was written and nothing was turned ON.");
      if (dryRun.place !== place) throw new Error("The last dry run used other tables or another address. Do the dry run again. Nothing was written and nothing was turned ON.");
      return dryRun;
    },
    async confirm(dryRun, numbers, what) {
      log(`\nDry run of ${clock(dryRun.at)}:\n${indent(dryRun.numbers)}`);
      const same = JSON.stringify(numbers) === JSON.stringify(dryRun.numbers);
      log(same ? "Read again just now: the same numbers." : `CHANGED since the dry run. The numbers now:\n${indent(numbers)}`);
      log(`\n${what}`);
      if (String(await question("Type YES to go on: ", { numbers, before: dryRun.numbers })).trim() !== "YES") throw new Error("Not confirmed. Nothing was written and nothing was turned ON.");
    },
  };
}

// The writing itself. When it stops, the message says whether something is ON.
export async function writeThenTurnOn({ write, turnOn, isOn }) {
  const again = "Run the same command again: nothing counts twice.";
  const before = await isOn();
  try { await write(); } catch (error) { throw new Error(`${error.message}\nStopped halfway. ${before ? "It was ON already, and stays ON." : "Nothing was turned ON."} ${again}`); }
  try { await turnOn(); } catch (error) {
    // The request may have arrived although the answer did not.
    const now = await isOn().catch(() => null);
    if (now === null) throw new Error(`${error.message}\nThe server does not answer, so it is not certain if it is ON. ${again}`);
    if (!now) throw new Error(`${error.message}\nNothing was turned ON. ${again}`);
  }
}
