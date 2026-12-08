import test from "node:test";
import assert from "node:assert/strict";
import { isConfiguredBonusEligible, normalizeBonusConfig } from "./_lib/bonus-config.js";

const base = {
  key: "weekend-reload",
  label: "Weekend Reload",
  sourceTableId: "tbl123",
  inquiry: "Weekend Reload",
};

test("normalizes a regular bonus configuration", () => {
  const config = normalizeBonusConfig({ ...base, usernameField: "", displayField: "", selection: "NEWEST" });
  assert.equal(config.usernameField, "Username/UID");
  assert.equal(config.displayField, "Status");
  assert.equal(config.selection, "oldest");
});

test("generic eligibility rules always reject terminal statuses", () => {
  const config = normalizeBonusConfig({ ...base, rule: "starts_with", ruleValue: "Pass" });
  assert.equal(isConfiguredBonusEligible(config, "Pass RM18"), true);
  assert.equal(isConfiguredBonusEligible(config, "Pass - Claimed RM18"), false);
  assert.equal(isConfiguredBonusEligible(config, "Failed"), false);
  assert.equal(isConfiguredBonusEligible(config, ""), false);
});

test("explicit Pass remains eligible for custom rules while terminal statuses are rejected", () => {
  const config = normalizeBonusConfig({ ...base, rule: "equals", ruleValue: "Eligible" });
  assert.equal(isConfiguredBonusEligible(config, "Pass RM38"), true);
  for (const value of ["Pass - Claimed", "Pass - Failed", "Pass - Expired", "Not eligible"]) assert.equal(isConfiguredBonusEligible(config, value), false);
});
