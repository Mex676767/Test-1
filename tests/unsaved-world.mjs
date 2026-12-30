// The widget's real save code, the site's real endpoints and the real claim database, on a fake Lark. Never calls anything real.
import { readFileSync } from "node:fs";
import { world } from "./claim-world.mjs";
import { handler as recordHandler } from "../functions/lark-record.js";
import { handler as staleHandler } from "../functions/lark-stale-records.js";
import { handler as claimHandler } from "../functions/claim-log.js";
import { UNSAVED_CODE } from "./unsaved-code.mjs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
export const fn = (name) => { const found = app.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}(?=\\n)`)); if (!found) throw new Error(name); return found[0]; };
const line = (name) => app.match(new RegExp(`^(?:function|const) ${name}\\b.*;?\\}?$`, "m"))[0];
const constant = (name) => app.match(new RegExp(`const ${name} = [\\s\\S]*?;\\n`))[0];
const NAMES = ["runLookup", "clearCaseInput", "parkRecordedCase", "submitRecord", "submitRecordOnce", "saveChangedCase", "resyncLoggedRecord", "writeLarkRecord", "scheduleRecordRetry", "clearRecordRetry", "shouldResumeInterruptedSave",
  "snapshotCase", "caseContentJson", "isCaseDirty", "getStaleLarkRecords", "getIncompleteChats", "fetchStaleRecords", "removeStaleRecordsForChat", "renderNeedsAttentionPanel", "reportClaim", "claimedBefore", "freeBonusGivenToday", "lookupSay"];

export const LINK = "https://my.livechatinc.com/chats/CHATA/THA";
export function unsavedWorld(t) {
  const w = world(t), inner = globalThis.fetch;
  w.lark = { down: false, writes: [], deleted: [] };
  w.hold = null; // a promise the next save waits for
  globalThis.fetch = async (url, options = {}) => {
    const one = String(url).match(/tables\/tblCustomer1\/records\/(\w+)(?:\?|$)/), method = options.method || "GET";
    if (!one || one[1] === "search") return inner(url, options);
    const answer = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const row = w.cases.get(one[1]);
    if (w.lark.down) return answer({ code: 99999, msg: "Lark is away" });
    if (!row) return answer({ code: 1254043, msg: "RecordIdNotFound" });
    if (method === "DELETE") { w.cases.delete(one[1]); w.lark.deleted.push(one[1]); return answer({ code: 0, data: {} }); }
    if (method === "PUT") {
      const { fields } = JSON.parse(options.body);
      w.lark.writes.push([one[1], fields]);
      if (w.hold) { const hold = w.hold; w.hold = null; await hold; }
      Object.assign(row.fields, fields);
    }
    return answer({ code: 0, data: { record: structuredClone(row) } });
  };
  w.empty = (id, username = "player1", over = {}) => w.row({ Username: username, Brand: "RM", "Agent Name": "Amy", Inquiry: [], Status: null, "Released amount": null, "Claim Secret": false, "VIP Status": "VVIP", link: { link: LINK, text: LINK }, ...over }, { id, table: w.cases, createdAt: w.now - 3_600_000 });
  w.saved = (id) => { const f = w.cases.get(id)?.fields; return f && [[].concat(f.Inquiry || []).join(), f.Status || "", Number(f["Released amount"]) || 0, f["Claim Secret"] === true, f.Username]; };
  const call = async (handler, body) => { const later = []; const r = await handler({ httpMethod: "POST", env: w.env, headers: {}, body: JSON.stringify(body), waitUntil: (p) => later.push(p) }); await Promise.all(later); return { status: r.statusCode, ...JSON.parse(r.body) }; };
  w.save = (body) => call(recordHandler, body);
  w.stale = (over = {}) => call(staleHandler, { agentName: "Amy", accountKey: "lc1", localRecordIds: [], ...over });
  w.site = { "/lark-record": recordHandler, "/lark-stale-records": staleHandler, "/claim-log": claimHandler };

  // One browser window. storage: give the same one again for a normal window that was closed and opened; a new one is incognito.
  w.browser = ({ storage = new Map() } = {}) => {
    const timers = [], status = [], sent = [], panel = { hidden: true }, elements = { needsAttentionPanel: { classList: { add: () => { panel.hidden = true; }, remove: () => { panel.hidden = false; } } }, needsAttentionCount: {}, needsAttentionList: {} };
    let lookup = null, open = true;
    const known = {
      state: JSON.parse(storage.get("state") || "{}"), activeChats: [{ chatId: "THA", link: LINK }], selectedAgent: "Amy", previewMode: false, currentLiveChatAccount: "lc1", IS_EMBEDDED_APP: true, AGENT_LOGIN_LIVE: false, BONUS_SHOWCASE_PREVIEW: false, showPreviewClosedChat: false,
      staleRecords: [], lookupControllers: new Map(), unknownTickQueue: new Map(), autoMissingLoggedFor: new Map(), recordSubmitInFlight: new Map(), recordRetryTimers: new Map(), recordRetryAttempts: new Map(), LOOKUP_LOCK_BEAT_MS: 1e9, DELETED_RECORD_HIDE_MS: 1, UNRECORDED_SHOWN_MAX: 25, BONUS_INQUIRY_MAP: { ltvTest: "TOP LTV", topPnl: "TOP P&L" }, FREE_BONUS_PROGRAMS: new Set(["ltvTest", "topPnl"]),
      chatListEl: { querySelector: () => null, querySelectorAll: () => [] }, document: { getElementById: (id) => elements[id] || null }, liveChatAgentTokens: () => ({}), isLoggingPaused: () => false, noLogNeeded: () => false, ownsCaseRecord: () => true, agentActed: () => true, agentTouchedChat: () => true, caseNeverLookedUp: () => false,
      normalizeInquiryOptions: (x) => x, isFocusedChat: () => true, deletedRecordAgeMs: () => Infinity, getUnrecordedChats: () => [], removalButtons: () => "", escapeHtml: String, archiveUrlFor: (id) => `https://my.livechatinc.com/archives/${id}`, formatAge: () => "1h ago",
      malaysiaDay: () => new Date(w.now + 8 * 3_600_000).toISOString().slice(0, 10), setStatus: (text, kind) => status.push([kind, text]), claimedProgramsFromSavedCase: () => ({}),
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
      saveState: () => { if (open) storage.set("state", JSON.stringify(known.state)); }, loadPersistedState: () => JSON.parse(storage.get("state") || "{}"),
      fetchBonusRow: async (username) => (typeof lookup === "function" ? lookup(username) : lookup),
      setTimeout: (run, ms) => { if (ms < 4_000) return setTimeout(run, 0); timers.push({ run, ms }); return timers.length; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
      fetch: async (path, options) => { if (!open) return new Promise(() => {}); const body = JSON.parse(options.body); sent.push([path, body]); const r = await w.site[path]({ httpMethod: "POST", env: w.env, headers: {}, body: options.body }); return new Response(r.body, { status: r.statusCode }); },
    };
    for (const name of ["Object", "Boolean", "JSON", "Math", "Date", "Map", "Set", "Promise", "String", "Number", "Array", "Error", "TypeError", "AbortController", "RegExp", "Infinity", "undefined", "Response", "encodeURIComponent"]) known[name] = globalThis[name];
    const scope = new Proxy(known, { has: (_, key) => key !== Symbol.unscopables && key !== "scope", get: (target, key) => (key === Symbol.unscopables ? undefined : key in target ? target[key] : () => undefined), set: (target, key, value) => { target[key] = value; return true; } });
    const api = new Function("scope", `with (scope) { ${["CASE_CONTENT_KEYS", "CASE_FEEDBACK_KEYS", "CASE_KEYS"].map(constant).join("")} ${line("casePlayerKey")} ${line("markCaseRecorded")} ${UNSAVED_CODE} ${NAMES.map(fn).join("\n")}
      return { ${NAMES.join(",")}, sendUnsavedCases, unsavedCases, getUnsavedCases, renderUnsavedBanner, claimNotRecorded }; }`)(scope);
    const b = { ...api, known, timers, status, sent, storage, elements,
      card: (id = "recCaseA", over = {}) => (known.state.THA = { username: "player1", lookedUpFor: "player1", casePlayer: "player1|RM", brand: "RM", caRecordId: id, chatUrl: LINK, chatOpen: true, logged: false, inquiry: [], status: "", claimedPrograms: {}, logs: [], releasedBonusAmount: "", releasedAmountRaw: "", claimSecret: false, loggedSnapshot: "", liveChatAccount: "lc1", agentName: "Amy", ...over }),
      get s() { return known.state.THA; },
      // What the claim button does once everything is checked.
      claim: (program = "ltvTest", inquiry = "TOP LTV", amount = "18") => { const s = known.state.THA; Object.assign(s, { claimedPrograms: { ...s.claimedPrograms, [program]: true }, inquiry: [inquiry], status: "Given", releasedBonusAmount: amount, releasedAmountRaw: amount, claimSecret: true }); api.reportClaim("THA", { program, label: "x", source: "x", inquiry, amount }); w.now += 1_000; return api.submitRecord("THA", { auto: true, reason: "Bonus claimed" }); },
      look: async (username, caRecordId, over = {}) => { lookup = { row: { customerName: "" }, otherBrands: [], lookupWarnings: [], caRecordId, notVip: false, ...over }; known.state.THA.username = username; await api.runLookup("THA", { username, brand: "RM", link: LINK }); },
      later: async () => { w.now += 61_000; for (const timer of timers.splice(0)) if (timer.ms < 45_000 || timer.ms === 60_000) await timer.run(); await api.sendUnsavedCases(); },
      panel: () => { api.renderNeedsAttentionPanel(); return panel.hidden ? "" : elements.needsAttentionList.innerHTML; },
      warning: () => `${known.state.THA?.autoRecordError || ""}${api.renderUnsavedBanner("THA")}`,
      close: () => { open = false; } };
    return b;
  };
  w.claims = () => w.short(w.lines());
  return w;
}
