import { adapt } from "./_lib/adapt.js";
import { signedInAdmin } from "./_lib/admin-login.js";
import { edit, getActiveMaintenance, logLine, MaintenanceInputError, newestState, publicState, readHistory, readLog, readState, saveEnded, saveLog, setSwitch, signState, turnOff, turnOn, writeState } from "./_lib/pg-maintenance.js";
import { fillAgents, rowsWithoutAgent, trackingSetup } from "./_lib/maintenance-tracking.js";

const reply = (statusCode, body) => ({ statusCode, headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });

// POST { accountKey, agentToken, action, ... } from the admin page. Every action needs a valid LiveChat login.
//   list | on | edit | off | switch | history | log | tracking (are the Lark tables for tickets and follow-ups ready?)
//   fill-agents (Agent Name on tracking rows made before that column was there)
// Changes carry the `rev` the page last saw, so a change made on top of an old state is refused instead of undoing
// somebody else's. `known` is the signed state the page last got (see newestState). `banner` in the answer is what the
// banner at the top of the admin page shows, so it does not have to wait for KV.
export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (_) { return reply(400, { ok: false, error: "The change could not be read." }); }
  const admin = await signedInAdmin(event.env, body);
  if (!admin.ok) return reply(admin.status, { ok: false, loginRequired: admin.status === 401, error: admin.error });
  const kv = event.env?.UNKNOWN_TICKS;
  if (!kv) return reply(503, { ok: false, error: "Saving is not set up (UNKNOWN_TICKS KV binding missing)." });
  const view = async (state, known, logged) => {
    const now = Date.now();
    return reply(200, {
      ok: true, you: admin.name, rev: state.rev, switches: state.switches, active: getActiveMaintenance(event.env, state),
      known: known || await signState(event.env, state, now), banner: { now, ...publicState(event.env, state, now, { preview: true }) },
      ...(logged ? { logged } : {}),
    });
  };
  // Saves the change and then its line in the toggle log. A log that cannot be saved does not undo the change.
  const save = async (before, next, now) => {
    const after = await writeState(kv, next);
    const line = logLine(body.action, body, before, after, admin.name, now);
    try { await saveLog(kv, line); } catch (_) { line.unsaved = true; }
    return view(after, null, line);
  };

  if (body.action === "tracking") {
    const [setup, noAgent] = await Promise.all([trackingSetup(), rowsWithoutAgent().then(({ rows }) => rows.length, () => 0)]);
    return reply(200, { ok: true, ...setup, noAgent });
  }
  if (body.action === "fill-agents") {
    try { return reply(200, { ok: true, ...(await fillAgents()) }); }
    catch (_) { return reply(502, { ok: false, error: "Lark could not be read. Try again: names already there are never changed." }); }
  }
  let state, known;
  try {
    if (body.action === "history") {
      const from = Number(body.fromMs), to = Number(body.toMs);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return reply(400, { ok: false, error: "Choose a first and a last day." });
      return reply(200, { ok: true, ...(await readHistory(kv, from, to, typeof body.cursor === "string" ? body.cursor : "")) });
    }
    if (body.action === "log") return reply(200, { ok: true, ...(await readLog(kv, typeof body.cursor === "string" ? body.cursor : "")) });
    ({ state, known } = await newestState(event.env, await readState(kv), body.known, Date.now()));
  } catch (_) {
    return reply(503, { ok: false, error: "The saved status could not be read. Nothing was changed; try again." });
  }
  if (body.action === "list") return view(state, known);

  try {
    if (Number(body.rev) !== state.rev) {
      return reply(409, { ok: false, conflict: true, error: "Somebody changed this since you opened the page, so nothing was saved. It was reloaded: check it and try again." });
    }
    const now = Date.now();
    if (body.action === "on") return await save(state, turnOn(state, body, admin.name, now, crypto.randomUUID()), now);
    if (body.action === "edit") return await save(state, edit(state, body, admin.name, now), now);
    if (body.action === "switch") return await save(state, setSwitch(state, body.feature, body.on, admin.name, now), now);
    if (body.action === "off") {
      const result = turnOff(state, body.id, admin.name, now);
      // The history first: if it cannot be saved, the maintenance stays ON and nothing is lost.
      await saveEnded(kv, result.ended);
      return await save(state, result.state, now);
    }
    return reply(400, { ok: false, error: "Unknown change." });
  } catch (err) {
    if (err instanceof MaintenanceInputError) return reply(err.extra.existingId || err.extra.gone ? 409 : 400, { ok: false, error: err.message, ...err.extra });
    return reply(502, { ok: false, error: "Could not save. Try again." });
  }
}

export const onRequest = adapt(handler);
