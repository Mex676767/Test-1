// What the profile Worker knows of cases that the clean-up (cleanup-server/) wants to delete from Customer Approaching. Only
// read, and only for the clean-up Worker: routes.js does not offer it on the internet.
import { inquiriesOf } from "../../functions/_lib/inquiry-groups.js";
import { COUNTED_UNTIL } from "./inquiries.js";
import { marks, minuteOf, parts, same } from "./inquiry-cells.js";

// cases: up to 100 of [{ caseId, player (its key), createdAt, inquiry (as in Lark), alone }]. alone: the player has no other case of
// the same minute. Answer:
//   syncedAt -> when both profile tables were last read to the end
//   profiles -> player -> [{ recordId, group }], the rows in the copy of the two tables
//   cases    -> case -> { player, inquiry }
//      player   whose claim it was, as kept for good; '' = not kept
//      inquiry  "same"      the same inquiries are counted for this case and this player
//               "old"       the old lines of this minute are exactly these inquiries, and only this case can be them
//               "none"      nothing is counted for it
//               "waits"     a save of it still waits
//               "different" something else is counted
export function cleanupFacts(hub, cases) {
  return hub.book.inLine(async () => {
    if (!Array.isArray(cases) || cases.length > 100) throw new Error("At most 100 cases at a time.");
    const ids = cases.map(({ caseId }) => caseId), counted = new Map(ids.map((id) => [id, []])), known = new Map(), owners = new Map(), waiting = new Set(), profiles = {};
    for (const some of parts(ids, 90)) {
      for (const row of hub.all(`SELECT case_id, player FROM case_players WHERE case_id IN (${marks(some)})`, ...some)) owners.set(row.case_id, row.player);
      for (const row of hub.all(`SELECT case_id, player FROM cases WHERE case_id IN (${marks(some)})`, ...some)) known.set(row.case_id, row.player);
      for (const row of hub.all(`SELECT case_id, player, inquiry FROM inquiries WHERE case_id IN (${marks(some)}) AND case_id <> '' AND count > 0`, ...some)) counted.get(row.case_id).push(row);
      for (const name of ["waiting", "held"]) for (const row of hub.all(`SELECT case_id FROM ${name} WHERE case_id IN (${marks(some)})`, ...some)) waiting.add(row.case_id);
    }
    for (const some of parts([...new Set(cases.map(({ player }) => player).filter(Boolean))], 90)) {
      for (const row of hub.all(`SELECT player, record_id, grp FROM rows WHERE player IN (${marks(some)}) AND gone_at = 0`, ...some)) (profiles[row.player] ||= []).push({ recordId: row.record_id, group: row.grp });
    }
    const equal = (rows, wanted) => rows.length === wanted.length && wanted.every(({ name }) => rows.filter((row) => same(row.inquiry, name)).length === 1);
    const look = ({ caseId, player, createdAt, inquiry, alone }) => {
      const wanted = inquiriesOf(inquiry), rows = counted.get(caseId);
      if (waiting.has(caseId)) return "waits";
      if (rows.length) return known.get(caseId) === player && rows.every((row) => row.player === player) && equal(rows, wanted) ? "same" : "different";
      if (known.has(caseId) || !wanted.length || !player || createdAt >= COUNTED_UNTIL || !hub.book.done || !alone) return "none";
      const old = hub.all("SELECT inquiry FROM inquiries INDEXED BY inquiries_player WHERE player = ? AND case_id = '' AND month_only = 0 AND count > 0 AND at = ?", player, minuteOf(createdAt) * 60_000);
      return !old.length ? "none" : equal(old, wanted) ? "old" : "different";
    };
    const counts = (await hub.storage.get("counts")) || {};
    return { syncedAt: Math.min(counts.TC?.at || 0, counts.ZYRA?.at || 0), profiles, cases: Object.fromEntries(cases.map((one) => [one.caseId, { player: owners.get(one.caseId) || "", inquiry: look(one) }])) };
  });
}
