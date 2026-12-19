// QA rule: a bonus, credit, gift or compensation above this amount (RM) is confirmed with an ATL in the same shift.
// The widget keeps the same number in app.js (ATL_APPROVAL_LIMIT); tests/atl-approval.test.mjs checks they agree.
export const ATL_APPROVAL_LIMIT = 300;
// Optional text column in the Bonus Claim Log: the ATL the agent named for a claim above the limit.
export const CLAIM_ATL_FIELD = 'ATL Approved By';
export const ATL_NAME_MAX = 80;

export const atlName = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, ATL_NAME_MAX);
export const overAtlLimit = (amount) => Number.isFinite(Number(amount)) && Number(amount) > ATL_APPROVAL_LIMIT;
