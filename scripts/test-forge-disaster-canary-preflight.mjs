import assert from "node:assert/strict";

import { evaluateForgeDisasterCanary } from
  "./preflight-forge-disaster-canary.mjs";

const valid = {
  forgeKind: "gitlab",
  baseUrl: "https://gitlab.example.test/",
  repositoryExternalId: "team/ari-canary",
  sourceSha: "a".repeat(40),
  baseBranch: "main",
  canaryBranch: "ari/canary/host-crash-revoke-01",
  reviewMode: "draft",
  credentialRecoveryPlan: "user-revoke-then-replace",
  syntheticCrashBaseline: true,
  syntheticRevokeBaseline: true,
};

const first = evaluateForgeDisasterCanary(valid);
const replay = evaluateForgeDisasterCanary(structuredClone(valid));
const embeddedCredentialUrl = [
  "https://user",
  ":",
  "secret",
  "@gitlab.example.test/",
].join("");
assert.equal(first.readyForExplicitApproval, true);
assert.equal(first.planHash, replay.planHash);
assert.equal(first.networkCalls, 0);
assert.equal(first.writesPerformed, false);
assert.equal(first.credentialsRead, false);

for (const invalid of [
  { ...valid, baseUrl: "http://gitlab.example.test/" },
  { ...valid, baseUrl: embeddedCredentialUrl },
  { ...valid, canaryBranch: "main" },
  { ...valid, reviewMode: "ready" },
  { ...valid, syntheticRevokeBaseline: false },
]) {
  const result = evaluateForgeDisasterCanary(invalid);
  assert.equal(result.readyForExplicitApproval, false);
  assert.equal(result.planHash, undefined);
  assert.equal(result.networkCalls, 0);
}

assert.equal(JSON.stringify(first).includes("secret"), false);
assert.equal(JSON.stringify(first).includes("credential"), true);

process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  cases: 7,
  deterministicPlanHash: true,
  networkCalls: 0,
  writesPerformed: false,
  credentialsRead: false,
})}\n`);
