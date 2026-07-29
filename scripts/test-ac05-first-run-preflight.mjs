import assert from "node:assert/strict";

import { evaluateAc05FirstRun } from "./ac05-first-run-preflight.mjs";

const ready = fixture();
const passing = evaluateAc05FirstRun(ready);
assert.equal(passing.ready, true);
assert.equal(
  passing.selected.agents.researcher.providerKind,
  "openai-compatible",
);
assert.equal(passing.selected.agents.coder.runtimeKind, "codex-cli");
assert.equal(passing.selected.forge.kind, "gitlab");

const mismatch = fixture();
mismatch.agentDefinitions.find((item) =>
  item.roles.includes("researcher"),
).modelSelector.allowedModelIds = ["model:antigravity"];
mismatch.agentDefinitions.find((item) =>
  item.roles.includes("coder"),
).modelSelector.allowedModelIds = ["model:research"];
const blocked = evaluateAc05FirstRun(mismatch);
assert.equal(blocked.ready, false);
assert.ok(
  blocked.checks.some(
    (item) =>
      item.code === "research_provider_binding" &&
      item.status === "block",
  ),
);
assert.ok(
  blocked.checks.some(
    (item) =>
      item.code === "coder_codex_binding" &&
      item.status === "block",
  ),
);

const githubOnly = fixture();
githubOnly.forgeConnections[0].kind = "github";
assert.equal(evaluateAc05FirstRun(githubOnly).ready, false);
assert.equal(
  evaluateAc05FirstRun(githubOnly, { forgeKind: "github" }).ready,
  true,
);

const secretCanary = fixture();
secretCanary.forgeConnections[0].secretRef = {
  kind: "windows-dpapi",
  reference: "must-not-appear",
};
secretCanary.providerConnections[0].credential = "must-not-appear";
assert.equal(
  JSON.stringify(evaluateAc05FirstRun(secretCanary)).includes(
    "must-not-appear",
  ),
  false,
);

const readOnlyCoder = fixture();
readOnlyCoder.agentDefinitions.find((item) =>
  item.roles.includes("coder"),
).workspaceAccess = "read";
const readOnlyCoderResult = evaluateAc05FirstRun(readOnlyCoder);
assert.equal(readOnlyCoderResult.ready, false);
assert.ok(
  readOnlyCoderResult.checks.some(
    (item) =>
      item.code === "coder_codex_binding" &&
      item.status === "block",
  ),
);

const missingSourceWorkspace = fixture();
missingSourceWorkspace.workspaceBindings =
  missingSourceWorkspace.workspaceBindings.filter(
    (item) => item.kind === "managed",
  );
const missingSourceResult = evaluateAc05FirstRun(
  missingSourceWorkspace,
);
assert.equal(missingSourceResult.ready, false);
assert.ok(
  missingSourceResult.checks.some(
    (item) =>
      item.code === "coder_workspace_bindings" &&
      item.status === "block",
  ),
);

console.log(
  JSON.stringify({
    schemaVersion: 1,
    cases: 6,
    passed: true,
    externalCalls: 0,
    remoteWrites: 0,
  }),
);

function fixture() {
  return {
    version: 4,
    providerConnections: [
      {
        id: "provider:research",
        revision: 1,
        kind: "openai-compatible",
        enabled: true,
        health: "ready",
        secretConfigured: true,
      },
    ],
    runtimeProfiles: [
      {
        id: "runtime:codex",
        revision: 1,
        kind: "codex-cli",
        enabled: true,
        availability: "ready",
      },
      {
        id: "runtime:antigravity",
        revision: 1,
        kind: "antigravity-cli",
        enabled: true,
        availability: "ready",
      },
    ],
    modelProfiles: [
      {
        id: "model:research",
        revision: 1,
        providerConnectionId: "provider:research",
        modelId: "research-model",
        enabled: true,
        availability: "verified",
        usageSource: "provider",
      },
      {
        id: "model:codex",
        revision: 1,
        runtimeProfileId: "runtime:codex",
        modelId: "gpt-codex",
        enabled: true,
        availability: "verified",
        usageSource: "runtime",
      },
      {
        id: "model:antigravity",
        revision: 1,
        runtimeProfileId: "runtime:antigravity",
        modelId: "gemini",
        enabled: true,
        availability: "verified",
        usageSource: "runtime",
      },
    ],
    agentDefinitions: [
      agent("main", "model:codex", "runtime:codex"),
      agent("researcher", "model:research"),
      agent("coder", "model:codex", "runtime:codex"),
      agent("verifier", "model:codex", "runtime:codex"),
    ],
    workspaceBindings: [
      {
        id: "workspace:managed",
        revision: 1,
        projectId: "project-one",
        kind: "managed",
        managedBy: "system",
        access: "write",
        enabled: true,
        status: "ready",
      },
      {
        id: "workspace:source",
        revision: 1,
        projectId: "project-one",
        kind: "linked-folder",
        managedBy: "user",
        access: "read",
        enabled: true,
        status: "ready",
      },
    ],
    forgeConnections: [
      {
        id: "forge:gitlab",
        revision: 1,
        kind: "gitlab",
        enabled: true,
        health: "ready",
        secretConfigured: true,
      },
    ],
  };
}

function agent(role, modelId, runtimeId) {
  return {
    id: `agent:${role}`,
    revision: 1,
    managedBy: "user",
    enabled: true,
    isCurrent: true,
    roles: [role],
    modelSelector: {
      mode: "manual",
      allowedModelIds: [modelId],
    },
    runtimeSelector: {
      allowedRuntimeIds: runtimeId ? [runtimeId] : [],
      allowedKinds: runtimeId ? [] : ["direct-llm"],
    },
    workspaceAccess: role === "coder" ? "git-worktree" : "read",
  };
}
