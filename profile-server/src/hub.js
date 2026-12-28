// What all players share: the two switches, the admin's problem list, the newest links and the backup copy of the two tables.
//
// Storage:
//   switches              -> { read, write: { on, by, at }, epoch }; epoch goes up each time the write switch is turned ON
//   log:<time>:<n>        -> one switch change
//   problem:<id>          -> what the admin page lists: a claim that could not be written, or two rows for one player
//   row:<BRAND|username>  -> the backup copy: [{ recordId, createdAt, fields, seenAt }]. Lark is the main copy.
//   pass, counts          -> the nightly reading of both tables, and how many rows each one had
//   link:<BRAND|username> -> { tg, lc: { url, at, saved } }; linkq:<...> -> a link that waits for the next batch
import { PF, pickRow, playerOf } from "../../functions/_lib/player-profile.js";
import { toDisplay } from "../../functions/_lib/lark.js";

export const LINKS_EVERY_MS = 5 * 60_000;
export const ROWS_WARNING = 18_000;
const PENDING_LISTED_MS = 10 * 60_000;
const LOG_KEEP = 100;
const DAY_MS = 86_400_000;
const COPY_AT_MS = 20.5 * 3_600_000; // 04:30 Malaysia time, in UTC
const COPY_KEEP_MS = 120 * DAY_MS;
const GROUPS = ["TC", "ZYRA"];
const OFF = { on: false, by: "", at: 0 };

export class ProfileHub {
  constructor({ storage, lark, wake = async () => {}, now = () => Date.now() }) { Object.assign(this, { storage, lark, wake, now }); this.line = Promise.resolve(); }
  inLine(job) { const turn = this.line.then(job); this.line = turn.catch(() => {}); return turn; }

  // ---- switches ----
  async state() { return { read: OFF, write: OFF, epoch: 0, ...(await this.storage.get("switches")) }; }
  async switches() { const s = await this.state(); return { read: s.read.on === true, write: s.write.on === true, epoch: s.epoch }; }
  async setSwitch({ name, on, by }) {
    if (!["read", "write"].includes(name) || typeof on !== "boolean") throw new Error("Unknown switch.");
    const state = await this.state();
    if (state[name].on !== on) {
      if (name === "write" && on && !(await this.storage.get("seeded"))) throw Object.assign(new Error("The old claims are not saved yet. Run the script with --save-old first."), { status: 400 });
      const at = this.now();
      // The first time a switch goes ON, the copy of both tables is made right away.
      if (on && !(await this.storage.get("counts"))) await this.storage.put("copying", at);
      const next = { ...state, [name]: { on, by, at }, epoch: state.epoch + (name === "write" && on ? 1 : 0) };
      await this.storage.put({ switches: next, [`log:${at}`]: { name, on, by, at } });
      const old = [...(await this.storage.list({ prefix: "log:" })).keys()].slice(0, -LOG_KEEP);
      if (old.length) await this.storage.delete(old.slice(0, 100));
      if (name === "write" && on) {
        const players = new Map([...(await this.storage.list({ prefix: "problem:" })).values()].map((item) => [item.player.key, item.player]));
        for (const player of players.values()) await this.wake(player).catch(() => {});
      }
      await this.plan();
    }
    return this.overview();
  }

  // ---- problems ----
  async report(item) { await this.storage.put(`problem:${item.id}`, item); return true; }
  async clear(id) { await this.storage.delete(`problem:${id}`); }
  async problem(id) { return (await this.storage.get(`problem:${id}`)) || null; }
  // The script saved every old claim as "already applied". Until then the write switch cannot go ON.
  async seeded({ claims }) { await this.storage.put("seeded", { at: this.now(), claims }); return {}; }
  async overview() {
    const [seeded, state, problems, log, counts] = await Promise.all([this.storage.get("seeded"), this.state(), this.storage.list({ prefix: "problem:" }), this.storage.list({ prefix: "log:" }), this.storage.get("counts")]);
    const now = this.now();
    return {
      switches: { read: state.read, write: state.write },
      seeded: seeded || null,
      problems: [...problems.values()].filter((item) => item.code !== "pending" || now - item.since > PENDING_LISTED_MS)
        .sort((a, b) => a.since - b.since).map(({ id, caseId, player, code, message, since }) => ({ id, claimId: caseId, brand: player.brand, code, reason: message, since })),
      log: [...log.values()].reverse().slice(0, 20),
      tables: GROUPS.map((group) => ({ group, rows: counts?.[group]?.rows ?? null, at: counts?.[group]?.at || 0, warning: (counts?.[group]?.rows || 0) > ROWS_WARNING })),
    };
  }

  // ---- backup copy ----
  keepRow(player, row) {
    return this.inLine(async () => {
      const key = `row:${player.key}`;
      const rows = (await this.storage.get(key)) || [];
      const known = rows.find((item) => item.recordId === row.recordId);
      await this.storage.put(key, [...rows.filter((item) => item !== known), { ...known, ...row, createdAt: row.createdAt || known?.createdAt || 0, fields: { ...known?.fields, ...row.fields }, seenAt: this.now() }]);
    });
  }
  // Lark has one row again: the others are taken out of the copy.
  only(player, recordId) {
    return this.inLine(async () => {
      const rows = (await this.storage.get(`row:${player.key}`)) || [];
      await this.storage.put(`row:${player.key}`, rows.filter((row) => row.recordId === recordId));
      await this.clear(`two:${player.key}`);
    });
  }
  async find(player) {
    const rows = (await this.storage.get(`row:${player.key}`)) || [];
    // A row the last complete reading did not see any more was removed in Lark.
    const lastPass = (await this.storage.get("counts"))?.[player.group]?.startedAt || 0;
    const { row, several } = pickRow(rows.filter((item) => item.seenAt >= lastPass).map((item) => ({ ...item, record_id: item.recordId })), player);
    return several ? { several: several.map((item) => item.recordId) } : row ? { recordId: row.recordId, createdAt: row.createdAt, fields: row.fields } : null;
  }
  // Reads one page of the two tables into the copy; { done } after the last one.
  copyStep({ restart = false } = {}) {
    return this.inLine(async () => {
      let pass = restart ? null : await this.storage.get("pass");
      pass ||= { group: GROUPS[0], pageToken: "", startedAt: this.now(), rows: 0 };
      const { rows, next } = await this.lark.page(pass.group, pass.pageToken);
      const byKey = new Map();
      for (const row of rows) {
        const player = playerOf(toDisplay(row.fields[PF.username]), toDisplay(row.fields[PF.brand]));
        if (player) byKey.set(player.key, { player, rows: [...(byKey.get(player.key)?.rows || []), row] });
      }
      const keys = [...byKey.keys()];
      for (let i = 0; i < keys.length; i += 100) {
        const part = keys.slice(i, i + 100);
        const kept = await this.storage.get(part.map((key) => `row:${key}`));
        const changes = {};
        for (const key of part) {
          const { player, rows: found } = byKey.get(key);
          const others = (kept.get(`row:${key}`) || []).filter((item) => !found.some((row) => row.recordId === item.recordId) && this.now() - item.seenAt < COPY_KEEP_MS);
          changes[`row:${key}`] = [...others, ...found.map((row) => ({ ...row, seenAt: this.now() }))];
          const names = changes[`row:${key}`].filter((item) => item.seenAt >= pass.startedAt).map((item) => toDisplay(item.fields[PF.username]).trim());
          if (new Set(names).size < names.length) await this.report({ id: `two:${key}`, caseId: "", player, since: this.now(), code: "duplicate", message: `There are 2 or more rows for this player. Rows: ${changes[`row:${key}`].map((item) => item.recordId).join(", ")}` });
        }
        await this.storage.put(changes);
      }
      pass = { ...pass, rows: pass.rows + rows.length, pageToken: next };
      if (!next) {
        const counts = (await this.storage.get("counts")) || {};
        await this.storage.put("counts", { ...counts, [pass.group]: { rows: pass.rows, at: this.now(), startedAt: pass.startedAt } });
        const group = GROUPS[GROUPS.indexOf(pass.group) + 1];
        pass = group ? { group, pageToken: "", startedAt: this.now(), rows: 0 } : null;
      }
      if (pass) await this.storage.put("pass", pass); else await this.storage.delete("pass");
      return { done: !pass };
    });
  }

  // ---- links: only the newest of each kind, one batch every 5 minutes ----
  async link({ player, telegram, url, at }) {
    if (!(await this.switches()).write || !(at > 0) || !/^https:\/\/my\.livechatinc\.com\//.test(url)) return {};
    return this.inLine(async () => {
      const kind = telegram ? "tg" : "lc";
      const kept = (await this.storage.get(`link:${player.key}`)) || {};
      if (kept[kind] && (at < kept[kind].at || url === kept[kind].url)) return {};
      await this.storage.put({ [`link:${player.key}`]: { ...kept, [kind]: { url, at, saved: false } }, [`linkq:${player.key}`]: player });
      if (!(await this.storage.get("linksAt"))) await this.storage.put("linksAt", this.now() + LINKS_EVERY_MS);
      await this.plan();
      return { queued: true };
    });
  }
  flushLinks() {
    return this.inLine(async () => {
      await this.storage.delete("linksAt");
      const waiting = await this.storage.list({ prefix: "linkq:", limit: 500 });
      const batches = { TC: [], ZYRA: [] };
      for (const [key, player] of waiting) {
        const links = (await this.storage.get(`link:${player.key}`)) || {};
        const row = await this.find(player);
        // Only a player with a profile row. The others are not stored anywhere in Lark.
        if (!row?.recordId) { await this.storage.delete([key, `link:${player.key}`]); continue; }
        const fields = {};
        for (const [kind, name] of [["tg", PF.tgLink], ["lc", PF.lcLink]]) {
          if (links[kind] && !links[kind].saved && row.fields?.[name]?.link !== links[kind].url) fields[name] = { link: links[kind].url, text: links[kind].url };
        }
        const done = { key, player, links, recordId: row.recordId, fields };
        if (Object.keys(fields).length) batches[player.group].push(done); else await this.linkSaved(done);
      }
      let failed = false;
      for (const group of GROUPS) {
        if (!batches[group].length) continue;
        try { await this.lark.updateMany(group, batches[group]); for (const item of batches[group]) await this.linkSaved(item); }
        catch (error) {
          // One bad row (removed in Lark, for example) must not hold back the others for ever.
          if (Number(error?.code) > 0 && !error.retryable && batches[group].length > 1) {
            for (const item of batches[group]) {
              try { await this.lark.updateMany(group, [item]); await this.linkSaved(item); }
              catch (one) { if (Number(one?.code) > 0 && !one.retryable) await this.storage.delete(item.key); else failed = true; }
            }
          } else if (Number(error?.code) > 0 && !error.retryable) await this.storage.delete(batches[group][0].key);
          else failed = true;
          console.warn("Profile links not saved", String(error?.message || error).slice(0, 120));
        }
      }
      if (failed || waiting.size === 500) await this.storage.put("linksAt", this.now() + LINKS_EVERY_MS);
    });
  }
  async linkSaved({ key, player, links, recordId, fields }) {
    await this.storage.put(`link:${player.key}`, Object.fromEntries(Object.entries(links).map(([kind, link]) => [kind, { ...link, saved: true }])));
    await this.storage.delete(key);
    const rows = (await this.storage.get(`row:${player.key}`)) || [];
    await this.storage.put(`row:${player.key}`, rows.map((row) => (row.recordId === recordId ? { ...row, fields: { ...row.fields, ...fields } } : row)));
  }

  // ---- the clock ----
  async plan() {
    const { read, write } = await this.switches();
    const times = [];
    const linksAt = await this.storage.get("linksAt");
    if (linksAt && write) times.push(linksAt);
    if (read || write) {
      const today = Math.floor(this.now() / DAY_MS) * DAY_MS + COPY_AT_MS;
      times.push((await this.storage.get("copying")) || (today > this.now() ? today : today + DAY_MS));
    }
    if (times.length) await this.storage.setAlarm(Math.max(this.now() + 1_000, Math.min(...times)));
    else await this.storage.deleteAlarm();
  }
  async alarm() {
    const { read, write } = await this.switches();
    const linksAt = await this.storage.get("linksAt");
    if (write && linksAt && linksAt <= this.now()) await this.flushLinks();
    const copying = await this.storage.get("copying");
    const sinceStart = (((this.now() - COPY_AT_MS) % DAY_MS) + DAY_MS) % DAY_MS;
    if ((read || write) && (copying ? copying <= this.now() : sinceStart < 5 * 60_000)) {
      try {
        // One page at a time, a few seconds apart, so agents' lookups are never held up.
        const { done } = await this.copyStep({ restart: !copying });
        if (done) await this.storage.delete("copying"); else await this.storage.put("copying", this.now() + 5_000);
      } catch (error) {
        console.warn("Profile copy stopped", String(error?.message || error).slice(0, 120));
        // Tried again after 10 minutes, but not for longer than an hour.
        if (sinceStart < 3_600_000) await this.storage.put("copying", this.now() + 10 * 60_000); else await this.storage.delete("copying");
      }
      if (!(await this.storage.get("copying"))) { await this.storage.setAlarm(this.now() + 6 * 60_000); return; }
    }
    await this.plan();
  }
}
