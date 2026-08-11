import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const EXTERNAL_ID = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const CANARY_BRANCH = /^ari\/canary\/[a-z0-9][a-z0-9._-]{0,80}$/u;

export function evaluateForgeDisasterCanary(input) {
  const checks = [];
  const parsedOrigin = safeHttpsOrigin(input.baseUrl);
  checks.push(check("forge_kind", ["github", "gitlab"].includes(input.forgeKind)));
  checks.push(check("fixed_https_origin", Boolean(parsedOrigin)));
  checks.push(check("repository_external_id", EXTERNAL_ID.test(input.repositoryExternalId)));
  checks.push(check("source_sha", SHA.test(input.sourceSha)));
  checks.push(check("canary_branch", CANARY_BRANCH.test(input.canaryBranch)));
  checks.push(check("base_branch", input.baseBranch === "main"));
  checks.push(check("draft_only", input.reviewMode === "draft"));
  checks.push(check(
    "credential_recovery_plan",
    input.credentialRecoveryPlan === "user-revoke-then-replace",
  ));
  checks.push(check("synthetic_crash_baseline", input.syntheticCrashBaseline === true));
  checks.push(check("synthetic_revoke_baseline", input.syntheticRevokeBaseline === true));

  const plan = parsedOrigin ? {
    schemaVersion: 1,
    forgeKind: input.forgeKind,
    origin: parsedOrigin,
    repositoryExternalId: input.repositoryExternalId,
    sourceSha: input.sourceSha,
    baseBranch: input.baseBranch,
    canaryBranch: input.canaryBranch,
    reviewMode: input.reviewMode,
    crashPoint: "after-remote-write-before-local-applied",
    credentialRecoveryPlan: input.credentialRecoveryPlan,
  } : undefined;
  const ready = checks.every((item) => item.status === "pass");
  return Object.freeze({
    schemaVersion: 1,
    readyForExplicitApproval: ready,
    checks,
    ...(ready && plan
      ? { planHash: sha256(JSON.stringify(plan)), plan }
      : {}),
    networkCalls: 0,
    writesPerformed: false,
    credentialsRead: false,
  });
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new Error("Forge disaster canary preflight arguments are invalid.");
    }
    if (values.has(name)) throw new Error("Duplicate preflight argument.");
    values.set(name, value);
  }
  const exact = [
    "--forge-kind",
    "--base-url",
    "--repository",
    "--source-sha",
    "--base-branch",
    "--canary-branch",
  ];
  if (
    values.size !== exact.length ||
    exact.some((name) => !values.has(name))
  ) throw new Error("The exact non-secret canary plan is required.");
  return {
    forgeKind: values.get("--forge-kind"),
    baseUrl: values.get("--base-url"),
    repositoryExternalId: values.get("--repository"),
    sourceSha: values.get("--source-sha"),
    baseBranch: values.get("--base-branch"),
    canaryBranch: values.get("--canary-branch"),
    reviewMode: "draft",
    credentialRecoveryPlan: "user-revoke-then-replace",
    syntheticCrashBaseline: true,
    syntheticRevokeBaseline: true,
  };
}

function safeHttpsOrigin(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function check(id, passed) {
  return Object.freeze({ id, status: passed ? "pass" : "blocked" });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const result = evaluateForgeDisasterCanary(
      parseArguments(process.argv.slice(2)),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.readyForExplicitApproval) process.exitCode = 2;
  } catch {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      readyForExplicitApproval: false,
      code: "invalid_non_secret_plan",
      networkCalls: 0,
      writesPerformed: false,
      credentialsRead: false,
    })}\n`);
    process.exitCode = 2;
  }
}
