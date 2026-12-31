import { isPositiveBonusStatus, isUnavailableBonusStatus } from "./_lib/bonus-status.js";
import { saveCaseContext, vipSnapshot } from "./_lib/case-context.js";
import { clearExclusion } from "./_lib/exclusions.js";
import { handler as unknownTick } from "./unknown-tick.js";
import { adapt } from "./_lib/adapt.js";
import {
  searchRecords, createRecord, getRecord, toDisplay, getFieldOptionMap, findOldestClaimableRow, expiryEpoch, runWithRequestStart, noteCounter,
  TABLE_CUSTOMER_APPROACHING, TABLE_REDEEM_CODE, TABLE_PNL,
  TABLE_GRACE_PERIOD, TABLE_TOP_PNL_NIGHT, TABLE_LTV_DAY, TABLE_RISK_PLAYER,
  TABLE_SPECIAL_RELOAD, TABLE_VIP_BOOSTER,
  TABLE_TELEGRAM28, TABLE_MOONCAKE, TABLE_CHRISTMAS, TABLE_VS96_FEEDBACK, TABLE_HALLOWEEN, TABLE_BIRTHDAY,
} from "./_lib/lark.js";
import { summarizeRow, parseChatLink } from "./_lib/ca-row.js";
import { isConfiguredBonusEligible, listBonusConfigs } from "./_lib/bonus-config.js";
import { halloweenStatus, malaysiaToday, dayNumber, brandKey, testDateFor } from "./_lib/halloween.js";
import { readHalloweenRow, readOptionMaps } from "./_lib/halloween-io.js";
import { birthdayGivenThisYearFrom, readBirthdayClaimHistory, epochOf, malaysiaDateOf } from "./_lib/birthday.js";
import { lookupChatAccess } from "./_lib/chat-access.js";
import { isTrainingPlayer, trainingLookupBody } from "./_lib/training.js";
import { claimsOnCases } from "./_lib/case-claims.js";
import { afterLookup, profileForWidget, profileServerOn, readProfile } from "./_lib/profile-server.js";

const FIRST_PASS_TIMEOUT_MS = 22_000;
const RETRY_MIN_MS = 3_000;
const RETRY_MAX_MS = 14_000;
const LOOKUP_BUDGET_MS = 36_000;
const CASE_SEARCH_TIMEOUT_MS = 20_000;
const PROFILE_EXTRA_MS = 1_000;

const F = {
  username: "Username",
  usernameUid: "Username/UID",
  brand: "Brand",
  agentName: "Agent Name",
  tier: "Tier",
  titleName: "Title name",
  titleNameOld: "Tittle name",
  status: "Status",
  inquiry: "Inquiry",
  birthday: "Birthday",
  swCheck: "SW Check",
  swChecker: "SW Checker",
  claimedCopy: "Claimed Copy",
  bonusAmount: "Bonus Amount",
  graceExpiry: "Expired",
  graceExpiryOld: "Expried",
  riskExpiry: "Date Expired",
  uid: "UID",
  inspection: "Time of Inspection",
};

// Free-bonus daily limit: this player's Customer Approaching rows for this brand that were created today
// (Malaysia time) and have Status "Given". The widget decides which of their inquiries are free bonuses.
export function claimsTodayFrom(rows, brand, today) {
  const wanted = String(brand || "").trim().toUpperCase();
  return (rows || [])
    .filter((r) => toDisplay(r.fields?.[F.brand]).trim().toUpperCase() === wanted)
    .filter((r) => /^given$/i.test(toDisplay(r.fields?.[F.status]).trim()))
    .filter((r) => Number(r.created_time) > 0 && malaysiaToday(Number(r.created_time)) === today)
    .map((r) => ({
      recordId: r.record_id,
      inquiry: [].concat(r.fields?.[F.inquiry] ?? []).map((value) => toDisplay(value)).filter(Boolean),
    }));
}

// The same limit from the claim log: a claim made today counts, also when its row stayed empty or was made on another day.
// logged: from the claim log, so the widget counts it on the chat's own row too when the card does not show the claim.
export function withLoggedClaims(claimsToday, claims, today) {
  const all = [...claimsToday];
  for (const [recordId, { open }] of Object.entries(claims)) for (const { inquiry, at } of open) {
    if (!inquiry || malaysiaToday(at) !== today || all.some((one) => one.recordId === recordId && one.inquiry.includes(inquiry))) continue;
    all.push({ recordId, inquiry: [inquiry], logged: true });
  }
  return all;
}
const LIMIT_ROWS = 200, LIMIT_WAIT_MS = 4_000;

// /queue-stats timing: the Customer Approaching player search (other brands + today's free-bonus claims) against
// the other lookup searches, first pass only. Average = lookupMs:<name> / lookupN:<name>. lookupSlowest:caSearch
// counts lookups where that search was the slowest of all (out of lookupN:all).
export function noteLookupTimings(tasks, note = noteCounter) {
  const timed = (tasks || []).filter((task) => Number.isFinite(task?.ms));
  if (!timed.length) return;
  const ca = timed.find((task) => task.label === "Other-brand check");
  note("lookupN:all");
  if (ca) {
    note("lookupMs:caSearch", Math.max(1, Math.round(ca.ms)));
    note("lookupN:caSearch");
  }
  for (const task of timed) {
    if (task === ca) continue;
    note("lookupMs:others", Math.max(1, Math.round(task.ms)));
    note("lookupN:others");
  }
  const slowest = timed.reduce((a, b) => (b.ms > a.ms ? b : a));
  if (ca && slowest === ca) note("lookupSlowest:caSearch");
}

function isLinkFieldRejection(error) {
  if (error?.rateLimited) return false;
  const message = String(error?.message || "");
  if (!/^Lark create failed/i.test(message)) return false;
  if (/timed? ?out|rate.?limit|too ?many|could not be matched|internal|temporar|busy|server error/i.test(message)) return false;
  return Number(error?.code) === 1254068
    || /FieldConvFail/i.test(String(error?.larkMsg || "") + " " + message)
    || /\blink\b/i.test(message);
}

async function reusableBlankCase(agent, username, brand, link, timeoutMs = CASE_SEARCH_TIMEOUT_MS, defer = (promise) => { promise.catch(() => {}); }) {
  const exactLink = String(link || "").trim().replace(/\/$/, "");
  if (!parseChatLink(exactLink).threadId) return null;
  const rows = await searchRecords(TABLE_CUSTOMER_APPROACHING, [
    { field_name: F.agentName, operator: "is", value: [agent] },
    { field_name: F.username, operator: "is", value: [username] },
    { field_name: F.brand, operator: "is", value: [brand] },
    { field_name: "Inquiry", operator: "isEmpty", value: [] },
    { field_name: "Status", operator: "isEmpty", value: [] },
  ], undefined, {
    pageSize: 100, automaticFields: true, timeoutMs,
    fieldNames: [F.agentName, F.username, F.brand, "Inquiry", "Status", "link"],
  });
  const matches = rows.map(summarizeRow)
    .filter((row) => row.agent === agent && row.username === username && row.brand === brand
      && String(row.link || "").trim().replace(/\/$/, "") === exactLink
      && !row.inquiry.length && !row.status)
    .sort((a, b) => (a.createdAt - b.createdAt) || a.recordId.localeCompare(b.recordId));
  if (!matches.length) return null;
  // Reuse the oldest matching row, but retain every logged case until maintenance expiry.
  return matches[0].recordId;
}

// The same choice as reusableBlankCase, made from this player's Customer Approaching rows the lookup has already read
// (the "Other-brand check" search), so a lookup does not search the table a second time just for this.
export function blankCaseIn(rows, agent, username, brand, link) {
  const exactLink = String(link || "").trim().replace(/\/$/, "");
  if (!parseChatLink(exactLink).threadId) return null;
  const matches = (rows || []).map(summarizeRow)
    .filter((row) => row.agent === agent && row.username === username && row.brand === brand
      && String(row.link || "").trim().replace(/\/$/, "") === exactLink
      && !row.inquiry.length && !row.status)
    .sort((a, b) => (a.createdAt - b.createdAt) || a.recordId.localeCompare(b.recordId));
  return matches.length ? matches[0].recordId : null;
}
// Look up pressed again on a case the widget has already recorded: that row is kept, and no empty row is made next to it.
const isRecordedCase = (row, recordId, agent, username, brand) => row.recordId === recordId && row.agent === agent
  && row.username.toLowerCase() === username && row.brand.toUpperCase() === brand.toUpperCase();
const SHARED_CASE_ROWS_WAIT_MS = 6_000;

// Lark refuses new rows when the table has reached its record limit (code text RecordExceedLimit).
export const isTableFull = (error) => /RecordExceedLimit|exceed.{0,20}limit|record.{0,15}limit/i.test(`${error?.larkMsg || ""} ${error?.message || ""}`);
export const TABLE_FULL_MESSAGE = "The Customer Approaching table is full, so this chat cannot be recorded. Tell your admin to start a new table. (The lookup results below are still valid.)";

function hidden(v) {
  return isUnavailableBonusStatus(v);
}

const HARD_DEADLINE_MS = 40_000;

export function handler(event) { return runWithRequestStart(() => lookupWithDeadline(event)); }

async function lookupWithDeadline(event) {
  const hardMs = Number(event.env?.LOOKUP_HARD_DEADLINE_MS) || HARD_DEADLINE_MS;
  let timer;
  const hardStop = new Promise((resolve) => {
    timer = setTimeout(() => { noteCounter("lookupHardDeadline"); resolve({
      statusCode: 504,
      body: JSON.stringify({ ok: false, error: "The lookup took too long. Press Look Up again.", hardDeadline: true }),
    }); }, hardMs);
  });
  try { return await Promise.race([lookupHandler(event, Date.now() + hardMs), hardStop]); }
  finally { clearTimeout(timer); }
}

async function lookupHandler(event, hardEnd) {
  try {
    const lookupBody = JSON.parse(event.body || "{}");
    const { username, brand, picName, previousRecordId, recordedRecordId, link, preview, chatAccess } = lookupBody;
    if (!username || !brand) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "username and brand are required" }) };
    }
    const uname = username.trim().toLowerCase();
    const brandVal = brand.trim();
    const agentVal = (picName || "").trim();
    const chatLink = String(link || "").trim();
    // Training player: sample bonuses only. No Lark reads, no case row, no LiveChat role check.
    if (isTrainingPlayer(uname, brandVal)) return { statusCode: 200, body: JSON.stringify(trainingLookupBody()) };
    // Start role checks before the bonus reads contend for outgoing connections.
    const accessP = !preview && chatAccess !== undefined
      ? lookupChatAccess(event.env, chatAccess, chatLink)
      : Promise.resolve({ readOnly: !!preview, reason: "" });
    const lookupWarnings = [];
    const startedAt = Date.now();
    const firstPassMs = Number(event.env?.LOOKUP_FIRST_PASS_MS) || FIRST_PASS_TIMEOUT_MS;
    const lookupBudgetMs = Number(event.env?.LOOKUP_BUDGET_MS) || LOOKUP_BUDGET_MS;
    const retryMinMs = Number(event.env?.LOOKUP_RETRY_MIN_MS) || RETRY_MIN_MS;
    const budget = { searchMs: firstPassMs };
    const defer = (promise) => {
      const safe = Promise.resolve(promise).catch((error) => console.warn("Deferred cleanup failed", String(error?.message || error).slice(0, 160)));
      if (typeof event.waitUntil === "function") event.waitUntil(safe);
    };
    const search = (table, conditions, base, opts = {}) => searchRecords(table, conditions, base, { ...opts, timeoutMs: budget.searchMs });
    // Oldest eligible row. Owner decision, 29 Dec 2026: the status decides. Neither a row's age nor a passed expiry date hides
    // it (no notBefore or requireUnexpired here); only an inspection date still in the future does.
    // Owner decision, 31 Dec 2026, every bonus: a player can have several Pass rows, so one that has not expired goes before an
    // older expired one (preferUnexpired). An expired row is still shown when there is no other.
    // Read all columns on these player-scoped searches: expiry column names vary by bonus table (the cards show the date).
    const findRow = (table, name, brandName, isClaimable, base, opts = {}) =>
      findOldestClaimableRow(table, name, brandName, isClaimable, base, { preferUnexpired: true, ...opts, fieldNames: undefined, timeoutMs: budget.searchMs });
    const guard = (promise, ms, label) => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${label} did not answer within ${Math.round(ms / 1000)} seconds.`), { retryable: true })), ms);
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };
    const optionalLookup = (label, read, fallback = null) => {
      const startedMs = Date.now();
      return Promise.resolve()
        .then(() => guard(read(), firstPassMs + 2_000, label))
        .then(
          (value) => ({ label, read, fallback, value, error: null, ms: Date.now() - startedMs }),
          (error) => ({ label, read, fallback, value: fallback, error, ms: Date.now() - startedMs }),
        );
    };
    const resolveLookup = async (task) => {
      if (!task.error) return task.value;
      let error = task.error;
      if (error.retryable !== false) {
        try {
          return await guard(task.read(), budget.searchMs + 1_000, task.label);
        } catch (retryError) {
          error = retryError;
        }
      }
      console.warn("Lark lookup source unavailable", task.label, String(error?.message || error).slice(0, 180));
      lookupWarnings.push(task.label);
      return task.fallback;
    };
    const resolveLookups = async (tasks) => {
      return Promise.all(tasks.map(async (task) => {
        if (!task.error) return task.value;
        if (task.error.retryable !== false) {
          try {
            return await guard(task.read(), budget.searchMs + 1_000, task.label);
          } catch (error) {
            console.warn("Lark lookup source unavailable", task.label, String(error?.message || error).slice(0, 180));
          }
        }
        if (task.error.retryable === false) {
          console.warn("Lark lookup source unavailable", task.label, String(task.error.message || task.error).slice(0, 180));
        }
        lookupWarnings.push(task.label);
        return task.fallback;
      }));
    };

    const configuredBonusConfigsP = optionalLookup(
      "Custom bonuses",
      () => listBonusConfigs({ fresh: !!preview }),
      [],
    );
    const configuredBonusLookupsP = configuredBonusConfigsP.then(async (task) => {
      const configs = await resolveLookup(task);
      const lookups = await Promise.all(configs.map((config) => optionalLookup(
        `Custom bonus ${config.key}`,
        () => findRow(
          config.sourceTableId,
          uname,
          brandVal,
          (fields) => isConfiguredBonusEligible(config, toDisplay(fields[config.displayField])),
          config.sourceBaseToken || undefined,
          {
            usernameField: config.usernameField,
            brandField: config.brandField,
            dateField: config.dateField,
            newest: false,
            fieldNames: [config.displayField, config.dateField || "Time of Inspection"],
          }
        ).then((row) => row ? { display: toDisplay(row.fields[config.displayField]) } : null),
        null,
      )));
      return { configs, lookups };
    });

    const caseMinMs = Number(event.env?.LOOKUP_CASE_MIN_MS) || 2_000;
    const caseGraceMs = Number(event.env?.LOOKUP_CASE_GRACE_MS) || 6_000;
    const caseBudgetMs = () => Math.max(caseMinMs, Math.min(CASE_SEARCH_TIMEOUT_MS, startedAt + lookupBudgetMs - Date.now()));
    const wantCase = !preview && !!chatLink;
    const readCase = wantCase || (!preview && !!recordedRecordId);
    const otherBrandsTaskP = optionalLookup("Other-brand check", async () => {
      // The same search also lists today's claims for the free-bonus daily limit and finds this chat's blank case row
      // (no extra Lark call for either).
      const caUsernameOnly = await search(TABLE_CUSTOMER_APPROACHING, [
        { field_name: F.username, operator: "is", value: [uname] },
      ], undefined, { fieldNames: readCase ? [F.brand, F.inquiry, F.status, F.username, F.agentName, "link"] : [F.brand, F.inquiry, F.status], automaticFields: true });
      return {
        rows: caUsernameOnly,
        otherBrands: [...new Set(
          caUsernameOnly
            .map((r) => toDisplay(r.fields[F.brand]))
            .filter((b) => b && b.toUpperCase() !== brandVal.toUpperCase())
        )],
        claimsToday: claimsTodayFrom(caUsernameOnly, brandVal, malaysiaToday(Date.now())),
        birthdayGivenThisYear: birthdayGivenThisYearFrom(caUsernameOnly, brandVal, malaysiaToday(Date.now()).slice(0, 4)),
      };
    }, { otherBrands: [], claimsToday: null, birthdayGivenThisYear: false });
    const claimsOf = (rows) => claimsOnCases(event.env, rows.filter((r) => toDisplay(r.fields?.[F.brand]).trim().toUpperCase() === brandVal.toUpperCase())
      .sort((a, b) => (Number(b.created_time) || 0) - (Number(a.created_time) || 0)).slice(0, LIMIT_ROWS).map((r) => r.record_id), { timeout: Math.max(500, Math.min(LIMIT_WAIT_MS, hardEnd - 2_500 - Date.now())) }).catch(() => null);
    const loggedClaimsP = otherBrandsTaskP.then((task) => (task.error || !task.value?.rows ? undefined : claimsOf(task.value.rows)));
    const pnlTaskP = optionalLookup("P&L tier", async () => {
      if (!TABLE_PNL) return { tier: "", customerName: "", notVip: false };
      const pnlMatches = await search(TABLE_PNL, [
        { field_name: F.username, operator: "is", value: [uname] },
        { field_name: F.brand, operator: "is", value: [brandVal] },
      ]);
      if (!pnlMatches.length) return { tier: "", customerName: "", notVip: true };
      const tierMap = await getFieldOptionMap(TABLE_PNL, F.tier);
      return {
        tier: toDisplay(pnlMatches[0].fields[F.tier], tierMap),
        customerName: toDisplay(pnlMatches[0].fields[F.titleName]) || toDisplay(pnlMatches[0].fields[F.titleNameOld]),
        pnlRecordId: pnlMatches[0].record_id,
        birthday: malaysiaDateOf(epochOf(pnlMatches[0].fields[F.birthday])),
        notVip: false,
      };
    }, { tier: "", customerName: "", notVip: false });
    // The name from the Player Profile. Null (switch OFF, not found, not readable) = as before.
    const profileP = profileServerOn(event.env)
      ? readProfile(event.env, { username: uname, brand: brandVal, search }).catch((error) => { console.warn("Player Profile not read", String(error?.message || error).slice(0, 120)); return null; })
      : null;
    const caseRecordP = (async () => {
      const access = await accessP;
      if (access.readOnly) return { recordId: null, created: false };
      let recordId = null;
      let searched = false;
      if (readCase) {
        // Normally the player's rows are already on their way; only a failed or very slow read falls back to its own search.
        let sharedTimer;
        const shared = await Promise.race([
          otherBrandsTaskP,
          new Promise((resolve) => { sharedTimer = setTimeout(() => resolve(null), SHARED_CASE_ROWS_WAIT_MS); }),
        ]).finally(() => clearTimeout(sharedTimer));
        if (shared && !shared.error && Array.isArray(shared.value?.rows)) {
          const recorded = recordedRecordId && shared.value.rows.map(summarizeRow).find((row) => isRecordedCase(row, recordedRecordId, agentVal, uname, brandVal));
          recordId = recorded ? recorded.recordId : blankCaseIn(shared.value.rows, agentVal, uname, brandVal, chatLink);
          searched = true;
        } else if (recordedRecordId) {
          const row = summarizeRow(await getRecord(TABLE_CUSTOMER_APPROACHING, recordedRecordId));
          if (isRecordedCase({ ...row, recordId: recordedRecordId }, recordedRecordId, agentVal, uname, brandVal)) return { recordId: recordedRecordId, created: false };
        }
      }
      if (wantCase && !searched) {
        for (let attempt = 0; ; attempt++) {
          try { recordId = await reusableBlankCase(agentVal, uname, brandVal, chatLink, caseBudgetMs(), defer); break; }
          catch (error) {
            if (attempt >= 1 || (error.retryable === false && !error.rateLimited)) throw error;
            await new Promise((resolve) => setTimeout(resolve, 400 + Math.floor(Math.random() * 300)));
          }
        }
      }

      // Existing incomplete cases are retained until the 90-day maintenance expiry.

      let created = false;
      if (!preview && !recordId) {
        if (startedAt + lookupBudgetMs - Date.now() < caseMinMs) {
          throw Object.assign(new Error("Case row skipped: the lookup time budget was already used up."), { retryable: true });
        }
        const baseFields = { [F.username]: uname, [F.brand]: brandVal, [F.agentName]: agentVal };
        let result;
        if (chatLink) {
          try {
            result = await createRecord(TABLE_CUSTOMER_APPROACHING, { ...baseFields, link: { link: chatLink, text: chatLink } });
          } catch (error) {
            if (!isLinkFieldRejection(error)) throw error;
            result = await createRecord(TABLE_CUSTOMER_APPROACHING, baseFields);
          }
        } else {
          result = await createRecord(TABLE_CUSTOMER_APPROACHING, baseFields);
        }
        recordId = result.record_id;
        created = true;
      }
      return { recordId, created };
    })();
    const caseSafeP = caseRecordP.then(
      (value) => ({ ...value, error: null }),
      (error) => {
        console.warn("Case row not saved", String(error?.message || error).slice(0, 160));
        return { recordId: null, created: false, error };
      },
    );

    // A row this request created is blank and owned by this agent, so its chat details and VIP snapshot are written in one
    // update without reading the row first, and that update runs while the remaining bonus searches are still going.
    const freshPrior = { [F.username]: uname, [F.agentName]: agentVal };
    const notVipExcluded = (info) => info?.notVip === true && (lookupBody.forceVip === false || lookupBody.forceVip === undefined);
    const earlyContextP = Promise.all([caseSafeP, pnlTaskP]).then(([state, task]) => {
      if (!state.created || !state.recordId || task.error || notVipExcluded(task.value)) return null;
      return saveCaseContext({ ...lookupBody, recordId: state.recordId, agentName: agentVal },
        { snapshot: vipSnapshot(task.value), customerGaveId: "Yes", prior: freshPrior })
        .then((warnings) => ({ recordId: state.recordId, warnings }));
    }).catch(() => null);

    const [
      otherBrandsTask,
      pnlTask,
      topPnlTask,
      ltvTask,
      graceTask,
      riskTask,
      vipTask,
      specialReloadTask,
      telegram28Task,
      redeemTask,
      mooncakeTask,
      vs96Task,
      halloweenTask,
      birthdayTask,
      christmasTask,
    ] = await Promise.all([
      otherBrandsTaskP,
      pnlTaskP,

      optionalLookup("Top 10 P&L", () => findRow(
        TABLE_TOP_PNL_NIGHT, uname, brandVal,
        (fields) => {
          const display = toDisplay(fields[F.swCheck]).trim();
          return fields[F.claimedCopy] !== true && !!display && !hidden(display);
        },
        undefined,
        { fieldNames: [F.swCheck, F.claimedCopy, "Time of Inspection"] }
      )),

      optionalLookup("LTV", () => findRow(
        TABLE_LTV_DAY, uname, brandVal,
        (fields) => {
          const display = toDisplay(fields[F.swChecker]).trim();
          return isPositiveBonusStatus(display);
        },
        undefined,
        { fieldNames: [F.swChecker, "Time of Inspection"] }
      )),

      optionalLookup("Grace Period", () => findRow(
        TABLE_GRACE_PERIOD, uname, brandVal,
        (fields) => {
          const status = toDisplay(fields[F.swCheck]).trim();
          const zeroBonusPass = /\bpass\s*-\s*(?:rm\s*)?0(?:\.0+)?\s*$/i.test(status);
          return !!status && !hidden(status) && !zeroBonusPass;
        },
        undefined,
        { newest: false }
      )),

      optionalLookup("Risk Player", () => findRow(
        TABLE_RISK_PLAYER, uname, brandVal,
        (fields) => {
          const status = String(toDisplay(fields[F.status]) || "").trim();
          return !!status && !/no bonus/i.test(status) && !hidden(status);
        },
        undefined,
        { usernameField: "Username", dateField: "Date", fieldNames: [F.status, F.riskExpiry, "Date"] }
      )),

      optionalLookup("12h VIP Booster", () => findRow(
        TABLE_VIP_BOOSTER, uname, brandVal,
        (fields) => isPositiveBonusStatus(toDisplay(fields[F.status])),
        undefined,
        { fieldNames: [F.status, F.inspection] }
      )),

      optionalLookup("Special Reload", () => findRow(
        TABLE_SPECIAL_RELOAD, uname, brandVal,
        (fields) => isPositiveBonusStatus(toDisplay(fields[F.status])),
        undefined,
        { fieldNames: [F.status, F.inspection] }
      )),

      optionalLookup("Telegram RM28", () => findRow(
        TABLE_TELEGRAM28, uname, brandVal,
        (fields) => isPositiveBonusStatus(toDisplay(fields[F.status])),
        undefined,
        { fieldNames: [F.status, F.bonusAmount, F.inspection] }
      )),

      optionalLookup("Redeem Code", () => findRow(
        TABLE_REDEEM_CODE, uname, brandVal,
        (fields) => !!toDisplay(fields[F.status]).trim() && !hidden(toDisplay(fields[F.status])),
        undefined,
        { usernameField: F.usernameUid, fieldNames: [F.status, F.inspection] }
      )),

      optionalLookup("Mooncake", () => findRow(
        TABLE_MOONCAKE, uname, brandVal,
        (fields) => !hidden(toDisplay(fields[F.status])) && !!toDisplay(fields[F.status]),
        undefined,
        { usernameField: F.uid, fieldNames: [F.status, "Time of Inspection"] }
      )),

      optionalLookup("VS96 Feedback", () => findRow(
        TABLE_VS96_FEEDBACK, uname, brandVal,
        (fields) => {
          const status = toDisplay(fields[F.status]).trim();
          return !!status && !hidden(status);
        },
        undefined,
        { fieldNames: [F.status, "Time of Inspection"] }
      )),

      optionalLookup("Halloween", async () => {
        const today = malaysiaToday(Date.now(), testDateFor(event.env, event.headers));
        if (!TABLE_HALLOWEEN || !dayNumber(brandVal, today)) return null;
        const row = await readHalloweenRow(uname, brandKey(brandVal), { timeoutMs: budget.searchMs });
        return { row, today, maps: row ? await readOptionMaps() : {} };
      }, { failed: true }),
      optionalLookup("Birthday claim history", () => readBirthdayClaimHistory(uname, brandVal, search), { claimed: false, unavailable: true }),

      // Same rules as Redeem Code. LARK_TABLE_CHRISTMAS unset = no Christmas bonus and no Lark call.
      optionalLookup("Christmas Bonus", () => TABLE_CHRISTMAS ? findRow(
        TABLE_CHRISTMAS, uname, brandVal,
        (fields) => !!toDisplay(fields[F.status]).trim() && !hidden(toDisplay(fields[F.status])),
        undefined,
        { usernameField: F.usernameUid, fieldNames: [F.status, F.inspection] }
      ) : null),
    ]);
    noteLookupTimings([
      otherBrandsTask, pnlTask, topPnlTask, ltvTask, graceTask, riskTask, vipTask,
      specialReloadTask, telegram28Task, redeemTask, mooncakeTask, vs96Task, halloweenTask, birthdayTask,
      ...(TABLE_CHRISTMAS ? [christmasTask] : []),
    ]);
    const { configs: configuredBonusConfigs, lookups: configuredBonusTasks } = await configuredBonusLookupsP;
    const [
      playerCases,
      pnlInfo,
      topPnlRow,
      ltvRow,
      graceRow,
      riskRow,
      vipRow,
      specialReloadRow,
      telegram28Row,
      redeemRow,
      mooncakeRow,
      vs96Row,
      halloweenRead,
      birthdayHistory,
      christmasRow,
      ...configuredBonusValues
    ] = await (async () => {
      budget.searchMs = Math.max(retryMinMs, Math.min(RETRY_MAX_MS, startedAt + lookupBudgetMs - Date.now()));
      return resolveLookups([
      otherBrandsTask,
      pnlTask,
      topPnlTask,
      ltvTask,
      graceTask,
      riskTask,
      vipTask,
      specialReloadTask,
      telegram28Task,
      redeemTask,
      mooncakeTask,
      vs96Task,
      halloweenTask,
      birthdayTask,
      christmasTask,
      ...configuredBonusTasks,
      ]);
    })();
    const { tier, customerName, notVip, birthday: pnlBirthday = "" } = pnlInfo;
    const otherBrands = playerCases?.otherBrands || [];
    let claimsToday = playerCases?.claimsToday ?? null, loggedClaims = null;
    if (claimsToday) {
      let logged = await loggedClaimsP;
      if (logged === undefined) logged = await claimsOf(playerCases.rows || []);
      loggedClaims = logged;
      if (logged) claimsToday = withLoggedClaims(claimsToday, logged, malaysiaToday(Date.now()));
      else lookupWarnings.push("Free bonus limit (claim log)");
    }
    const birthdayGivenThisYear = !!playerCases?.birthdayGivenThisYear || !!birthdayHistory?.claimed;
    const halloween = halloweenRead?.failed
      ? { state: "closed", failed: true, message: "Halloween progress could not be read. Press Look Up again." }
      : halloweenRead
        ? halloweenStatus({ brand: brandVal, tierText: tier, row: halloweenRead.row, today: halloweenRead.today, maps: halloweenRead.maps })
        : null;
    const configuredBonuses = Object.fromEntries(configuredBonusConfigs.map((config, index) => [
      config.key,
      configuredBonusValues[index]?.display || "",
    ]));
    const caseWaitMs = Math.max(0, Math.min(startedAt + lookupBudgetMs + caseGraceMs, hardEnd - 1_500) - Date.now());
    let caseTimer;
    const caseRecordState = await Promise.race([
      caseSafeP,
      new Promise((resolve) => { caseTimer = setTimeout(() => resolve({
        recordId: null, created: false,
        error: new Error("Case row did not finish inside the lookup time budget."),
      }), caseWaitMs); }),
    ]).finally(() => clearTimeout(caseTimer));
    let caRecordId = caseRecordState.recordId;
    const caseTableFull = !!caseRecordState.error && isTableFull(caseRecordState.error);
    const caseRowError = caseRecordState.error
      ? (caseTableFull ? TABLE_FULL_MESSAGE : "Case row not saved — press Look Up again (the results below are still valid).")
      : undefined;

    const dedupeRemainingMs = Math.min(startedAt + lookupBudgetMs, hardEnd - 1_000) - Date.now();
    if (!preview && link && caseRecordState.created && dedupeRemainingMs >= 3_000) {
      let dedupeTimer;
      const found = await Promise.race([
        reusableBlankCase(agentVal, uname, brandVal, link, Math.min(CASE_SEARCH_TIMEOUT_MS, dedupeRemainingMs), defer).catch(() => null),
        new Promise((resolve) => { dedupeTimer = setTimeout(() => resolve(null), dedupeRemainingMs); }),
      ]).finally(() => clearTimeout(dedupeTimer));
      caRecordId = found || caRecordId;
    }

    if (caseRowError) noteCounter("caseRowError");
    if (caseTableFull) noteCounter("caseTableFull");
    for (const source of new Set(lookupWarnings)) noteCounter(`lookupWarning:${source}`);
    const access = await accessP;
    // forceVip === false: the widget will tick Unknown on this confirmed no-match, which removes the fresh row and writes a
    // KV exclusion record, so nothing is written here. A widget not yet refreshed sends no forceVip: the server then does the
    // same tick itself, so a Non-VVIP chat never stays in the CA table whatever widget version the agent runs.
    const legacyNotVip = notVip === true && lookupBody.forceVip === undefined;
    const excludedNotVip = notVip === true && (lookupBody.forceVip === false || legacyNotVip);
    if (legacyNotVip && !preview && !access.readOnly && caRecordId && event.env?.UNKNOWN_TICKS) {
      const ids = parseChatLink(chatLink);
      try {
        await unknownTick({ env: event.env, body: JSON.stringify({ threadId: ids.threadId, chatId: ids.chatId, agentName: agentVal, recordId: caRecordId,
          source: "auto", reason: "Non-VVIP", accountKey: chatAccess?.accountKey, brand: brandVal, username: uname }) });
      } catch (error) { console.warn("Non-VVIP row not removed", String(error?.message || error).slice(0, 160)); }
    }
    // This chat now keeps a CA row (VVIP, Unknown or forced), so it is no longer an exclusion. Runs alongside the context write.
    const exclusionClearedP = !preview && !access.readOnly && caRecordId && !excludedNotVip && event.env?.UNKNOWN_TICKS
      ? Promise.resolve().then(() => clearExclusion(event.env.UNKNOWN_TICKS, parseChatLink(chatLink)))
        .catch((error) => console.warn("Exclusion record not cleared", String(error?.message || error).slice(0, 160)))
      : null;
    let contextWarnings = [];
    if (!access.readOnly && caRecordId && !excludedNotVip) {
      const ownFreshRow = caseRecordState.created && caRecordId === caseRecordState.recordId;
      const early = ownFreshRow ? await earlyContextP : null;
      contextWarnings = early && early.recordId === caRecordId
        ? early.warnings
        : await saveCaseContext({ ...lookupBody, recordId: caRecordId, agentName: agentVal },
          { snapshot: vipSnapshot(pnlInfo), customerGaveId: "Yes", ...(ownFreshRow ? { prior: freshPrior } : {}) });
    }
    lookupWarnings.push(...contextWarnings);
    await exclusionClearedP;
    let profile = null;
    if (profileP) {
      // Everything else is ready: the profile gets one more second, never more.
      let profileTimer;
      profile = await Promise.race([profileP, new Promise((resolve) => { profileTimer = setTimeout(() => resolve(null), PROFILE_EXTRA_MS); })]).finally(() => clearTimeout(profileTimer));
      if (!preview) event.waitUntil?.(afterLookup(event.env, { username: uname, brand: brandVal, profile, chat: access.readOnly ? null : access.chat }));
    }
    const profileView = profile ? profileForWidget(profile) : null;
    return {
      statusCode: 200,
      body: JSON.stringify({
        ok: true,
        otherBrands,
        lookupWarnings: [...new Set(lookupWarnings)],
        justCreated: !access.readOnly && !caseRowError,
        readOnly: !preview && access.readOnly,
        readOnlyReason: access.reason,
        readOnlyCode: access.code || "",
        loginRequired: !!access.loginRequired,
        notVip,
        caRecordId,
        ...(caseRowError ? { caseRowError } : {}),
        ...(caseTableFull ? { caseTableFull: true } : {}),
        row: {
          tier,
          customerName: profileView?.name || customerName,
          ...(profileView ? { profile: profileView } : {}),
          pnlRecordId: pnlInfo.pnlRecordId || "",
          claimsToday,
          // Claims of any day on this chat's own row, so a row whose save failed cannot be claimed a second time.
          claimedHere: (loggedClaims?.[caRecordId]?.open || []).map(({ program, inquiry }) => ({ program, inquiry })),
          claimsDay: malaysiaToday(Date.now()),
          pnlBirthday,
          birthdayEnabled: !!TABLE_BIRTHDAY,
          birthdayGivenThisYear,
          birthdayHistoryUnavailable: !!birthdayHistory?.unavailable,
          topPnl: topPnlRow ? toDisplay(topPnlRow.fields[F.swCheck]) : "",
          ltvTest: ltvRow ? toDisplay(ltvRow.fields[F.swChecker]) : "",
          gracePeriod: graceRow ? toDisplay(graceRow.fields[F.swCheck]) : "",
          graceExpiryMs: graceRow ? expiryEpoch(graceRow.fields) : null,
          riskPlayer: riskRow ? toDisplay(riskRow.fields[F.status]) : "",
          riskExpiryMs: riskRow ? expiryEpoch(riskRow.fields) : null,
          vipBooster: vipRow ? "Eligible" : "",
          specialReload: specialReloadRow
            ? { recordId: specialReloadRow.record_id, status: toDisplay(specialReloadRow.fields[F.status]) }
            : null,
          telegram28: telegram28Row
            ? (() => {
                const status = toDisplay(telegram28Row.fields[F.status]);
                const amount = toDisplay(telegram28Row.fields[F.bonusAmount]);
                return { recordId: telegram28Row.record_id, status: amount ? `${status} — RM${amount}` : status };
              })()
            : null,
          redeemCode: redeemRow
            ? { recordId: redeemRow.record_id, status: toDisplay(redeemRow.fields[F.status]) }
            : null,
          christmas: christmasRow
            ? { recordId: christmasRow.record_id, status: toDisplay(christmasRow.fields[F.status]) }
            : null,
          mooncake: mooncakeRow ? toDisplay(mooncakeRow.fields[F.status]) : "",
          vs96Feedback: vs96Row ? toDisplay(vs96Row.fields[F.status]) : "",
          ...(halloween ? { halloween } : {}),
          ...configuredBonuses,
        },
      }),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: err.message }) };
  }
}

export const onRequest = adapt(handler);
