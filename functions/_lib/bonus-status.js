// Status eligibility is checked separately from inspection and expiry dates.
export function isUnavailableBonusStatus(value) {
  return /\b(claimed|redeemed|expired|fail(?:ed|ure)?|rejected|cancelled|canceled|ineligible|invalid|unavailable|unqualified|disqualified|inactive|no\s+bonus|not\s+(?:eligible|approved|qualified|valid|available|ready|active|pass(?:ed)?))\b/i.test(String(value || ""));
}

export function isPositiveBonusStatus(value) {
  const text = String(value || "").trim();
  return !isUnavailableBonusStatus(text)
    && /^(?:pass(?:ed)?|eligible|approved|qualified|valid|available|ready|active)\b/i.test(text);
}
