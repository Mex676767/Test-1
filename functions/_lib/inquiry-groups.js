// The one place that says which of the 30 columns of the "Player Inquiry" table an inquiry belongs to.
// Capital letters are ignored. An internal bonus keeps its own name (in the sheet, the report and "Last Inquiry"); every
// other inquiry is shown with the name of its column.
//
// WHEN THE JANUARY INQUIRY LIST GOES LIVE: functions/_lib/inquiries.js and normalizeInquiryOptions in app.js still rename
// "Unclear Inquiries", "Others" and "Unrelated" to "Unknown", and "Angpao request" to "Reload - Ang Pao", before a case is
// saved. The saved name is counted. Remove those renames then, so "Unclear inquiry" is counted under its own name.
import { toDisplay } from "./lark.js";

export const INTERNAL = "Internal bonus";
const NAMES = {
  "Deposit not credited": ["Deposit issue"],
  "Withdrawal pending or rejected": [],
  "WD/DP problem": [], // the old name: which of the two it was is not guessed
  "Withdrawal limit": [],
  "Bank or payment method": ["Bank problem"],
  "PG Maintenance": [],
  "Turnover question": [],
  "Turnover not updated": ["TO NOT UPDATED"],
  "Bonus check": ["Bonus Checking", "Ask free credit", "Angpao request", "Free Spin Request"],
  "Promotion question": ["Promotion"],
  "Website bonus": ["Rescue Bonus", "Plinko", "Lucky Wheel", "Lucky Draw", "LuckyDraw", "Cashback", "Rebate", "Referral Bonus", "VIP Salary", "Game Bonus", "Goal321"],
  "Game tips": [],
  "Game maintenance": [],
  "Unable to access game": [],
  "Betting or sportsbook": ["Betting inquiries", "Sportsbook"],
  "Missing Fund": [],
  "Unable to log in": ["Unable Log In"],
  "Forgot password": [],
  "OTP failure": [],
  "KYC": [],
  "Account inquiries": ["Forgot Username"],
  "Unable to access website": [],
  "Website or app question": ["Website Inquiries", "Apps Download"],
  "Technical issue": ["System Problem"],
  "Complaint": ["Complain", "VVIP Complaint"],
  "Others": ["Unknown", "Unrelated", "Maintenance"],
  "Follow-up on open case": [],
  "Unclear inquiry": ["Unclear Inquiries"],
  "Feedback": [],
  [INTERNAL]: [],
};
export const INQUIRY_COLUMNS = Object.keys(NAMES);

// Bonus names the app knows. Any other name also counts as an internal bonus, but an admin is told about it.
const BONUSES = ["TOP P&L", "TOP LTV", "TOP Deposit", "Grace Period", "Birthday", "Redeem Code", "Reload - Ang Pao", "Reload - Free Spin", "Free Spin", "Telegram RM28",
  "Telegram Transition Message", "VIP SMS", "12hour VIP Deposit Booster", "Deposit Challenge", "RAYA PROMOTION", "Moon Bonus", "VS96 Feedback bonus", "Halloween Day 1",
  "Halloween Day 2", "Halloween Day 3", "Christmas Promotion"];
const RENAMED = { "deposit challange": "Deposit Challenge", "ang pao": "Reload - Ang Pao", "12hour vip deposit boost": "12hour VIP Deposit Booster" };
const NOT_COUNTED = "no inquiry";

const keyOf = (name) => String(name ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const known = new Map([
  ...Object.entries(NAMES).flatMap(([column, names]) => [column, ...names].map((name) => [keyOf(name), { name: column, column, known: true }])),
  ...BONUSES.map((name) => [keyOf(name), { name, column: INTERNAL, known: true }]),
  ...Object.entries(RENAMED).map(([key, name]) => [key, { name, column: INTERNAL, known: true }]),
]);

// { name, column, known }, or null when it is not counted ("No Inquiry", or nothing).
export function inquiryOf(value) {
  const name = toDisplay(value).replace(/\s+/g, " ").trim(), key = name.toLowerCase();
  if (!key || key === NOT_COUNTED) return null;
  if (/^\d{1,2}d$/.test(key)) return { name: key.toUpperCase(), column: INTERNAL, known: true };
  return known.get(key) || { name: name.slice(0, 100), column: INTERNAL, known: false };
}

const listOf = (values) => [].concat(values ?? []).filter((value) => toDisplay(value).trim());
// Nothing chosen (a new case, or a claim that was undone) is not the same as "No Inquiry": it changes no count.
export const nothingChosen = (values) => !listOf(values).length;
// The inquiries of one case. Two options that become the same name count once.
export function inquiriesOf(values) {
  const found = new Map();
  for (const value of listOf(values)) { const item = inquiryOf(value); if (item && !found.has(keyOf(item.name))) found.set(keyOf(item.name), item); }
  return [...found.values()];
}
