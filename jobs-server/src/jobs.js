// What may run, with what, and what it may write. The work and all its rules are in the three scripts: nothing is repeated here.
import { oldClaims } from "../../scripts/old-claims.mjs";
import { EARLY } from "../../scripts/old-claims-early.mjs";
import { inquiryLeftOut } from "../../scripts/inquiry-left-out.mjs";
import { bonusDates } from "../../scripts/bonus-dates.mjs";

// The scripts want an address and a secret. Here both are only names: the calls go over the bindings and never leave Cloudflare.
export const CLAIMS = "https://claims.inside", PROFILE = "https://profile.inside";
const NO_SECRET = "no-secret-is-needed-inside-cloudflare";

// How each one is started. good: may an import follow on this dry run? may: lines that change by themselves within the hour,
// because agents go on working (how many profile rows there are); all other lines must be the same.
export const JOBS = {
  "april-june": {
    modes: { dry: "dry-run", import: "import", check: "check" }, good: (got) => got.matches === true, ok: (got) => got.matches === true, may: /^(Daily check, all|Players without a profile row)/,
    run: (mode, tools) => oldClaims({ ...tools, mode, early: true, env: { CLAIM_LOG_URL: CLAIMS, CLAIM_LOG_SECRET: NO_SECRET } }),
  },
  "left-out": {
    modes: { dry: "dry", import: "add" }, good: (got) => got.complete === true && got.missing.length > 0, ok: (got) => got.complete !== false && got.match !== false, may: null,
    run: (mode, tools) => inquiryLeftOut({ ...tools, mode, env: { PROFILE_SERVER_URL: PROFILE, PROFILE_SECRET: NO_SECRET, JUNE_TABLE: EARLY.find(({ name }) => name === "June").table } }),
  },
  // Only the dry run: the dates were saved on 31/12/2026.
  grace: { modes: { dry: "dry" }, good: () => false, ok: () => true, may: null, run: (mode, tools) => bonusDates({ ...tools, mode, url: PROFILE, secret: NO_SECRET }) },
};

// Everything the scripts may ask. WRITES: only during an import.
const READS = { [CLAIMS]: ["casescleaned", "log", "oldclaims", "oldlist", "oldcompare"], [PROFILE]: ["casescleaned", "switches", "scan", "inquirystatus", "inquirytabs", "inquirylines", "inquirycompare", "inquiryleftout", "datecolumns", "datesource", "datefill"] };
const WRITES = { [CLAIMS]: ["oldsetup", "oldsave", "oldsheet"], [PROFILE]: ["inquiryleftout"] };
export function mayAsk(place, what, input, importing) {
  const adds = input?.mode !== undefined && input.mode !== "check";
  return (!adds && !!READS[place]?.includes(what)) || (importing && !!WRITES[place]?.includes(what));
}
