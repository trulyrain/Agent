import { timingSafeEqual } from "node:crypto";

import { sha256 } from "../../agent-host/canonical";
import {
  approvalModeForDefaultPermissionPolicy,
  canonicalizePermissionPolicySnapshot,
  defaultPermissionPolicyIdSchema,
  permissionPolicySnapshotSchema,
  type AgentDefinition,
  type DefaultPermissionPolicyId,
  type PermissionPolicySnapshot,
} from "../../core/registry";

const SAFE_RUNTIME_IDENTIFIER =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const POLICY_PROOF_KEYS = new Set([
  "permissionPolicyHash",
  "snapshot",
]);

export type ReadOnlyChatRuntimeAgentPolicySource = Pick<
  AgentDefinition,
  | "id"
  | "revision"
  | "permissionPolicyId"
  | "workspaceAccess"
  | "toolAllowlist"
>;

export interface ReadOnlyChatRuntimePolicyProof {
  snapshot: PermissionPolicySnapshot;
  permissionPolicyHash: string;
}

export interface ReadOnlyWorkRuntimePolicySnapshot {
  schemaVersion: 1;
  scope: "work-runtime";
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  permissionPolicyId: DefaultPermissionPolicyId;
  approvalMode: ReturnType<typeof approvalModeForDefaultPermissionPolicy>;
  workspaceAccess: "none" | "read" | "git-worktree";
  toolAllowlist: "web-search"[];
  effectiveSandbox: "read-only";
}

export interface ReadOnlyWorkRuntimePolicyProof {
  snapshot: ReadOnlyWorkRuntimePolicySnapshot;
  permissionPolicyHash: string;
}

/**
 * Builds the immutable, non-secret authorization proof for an AC-03A Chat
 * Runtime. This slice has no classified Ari tool registry, so any explicit
 * tool grant fails closed even if its name appears read-only.
 */
export function createReadOnlyChatRuntimePolicy(
  agentDefinition: ReadOnlyChatRuntimeAgentPolicySource,
): ReadOnlyChatRuntimePolicyProof {
  assertPolicySource(agentDefinition);

  const permissionPolicyId =
    agentDefinition.permissionPolicyId as DefaultPermissionPolicyId;
  const snapshot = parseReadOnlyChatRuntimePolicySnapshot({
    schemaVersion: 1,
    scope: "chat-runtime",
    agentDefinitionId: agentDefinition.id,
    agentDefinitionRevision: agentDefinition.revision,
    permissionPolicyId,
    approvalMode: approvalModeForDefaultPermissionPolicy(permissionPolicyId),
    workspaceAccess: agentDefinition.workspaceAccess,
    toolAllowlist: [],
    effectiveSandbox: "read-only",
  });
  const proof = {
    snapshot,
    permissionPolicyHash: hashReadOnlyChatRuntimePolicy(snapshot),
  };

  Object.freeze(snapshot.toolAllowlist);
  Object.freeze(snapshot);
  return Object.freeze(proof);
}

/**
 * Builds the bounded AC-03A Work policy used by a Host-owned Codex child
 * Runtime. Only the classified web-search capability can cross this boundary;
 * shell, file writes and arbitrary Agent tool names fail closed.
 */
export function createReadOnlyWorkRuntimePolicy(
  agentDefinition: ReadOnlyChatRuntimeAgentPolicySource,
): ReadOnlyWorkRuntimePolicyProof {
  assertWorkPolicySource(agentDefinition);
  const permissionPolicyId =
    agentDefinition.permissionPolicyId as DefaultPermissionPolicyId;
  const snapshot: ReadOnlyWorkRuntimePolicySnapshot = {
    schemaVersion: 1,
    scope: "work-runtime",
    agentDefinitionId: agentDefinition.id,
    agentDefinitionRevision: agentDefinition.revision,
    permissionPolicyId,
    approvalMode: approvalModeForDefaultPermissionPolicy(permissionPolicyId),
    workspaceAccess: agentDefinition.workspaceAccess,
    toolAllowlist: [...agentDefinition.toolAllowlist] as "web-search"[],
    effectiveSandbox: "read-only",
  };
  const proof = {
    snapshot,
    permissionPolicyHash: sha256(canonicalizeWorkRuntimePolicy(snapshot)),
  };
  Object.freeze(snapshot.toolAllowlist);
  Object.freeze(snapshot);
  return Object.freeze(proof);
}

export function canonicalizeWorkRuntimePolicy(
  value: ReadOnlyWorkRuntimePolicySnapshot,
): string {
  assertWorkPolicySnapshot(value);
  return JSON.stringify({
    schemaVersion: value.schemaVersion,
    scope: value.scope,
    agentDefinitionId: value.agentDefinitionId,
    agentDefinitionRevision: value.agentDefinitionRevision,
    permissionPolicyId: value.permissionPolicyId,
    approvalMode: value.approvalMode,
    workspaceAccess: value.workspaceAccess,
    toolAllowlist: [...value.toolAllowlist].sort(),
    effectiveSandbox: value.effectiveSandbox,
  });
}

/**
 * Returns SHA-256 over the one canonical JSON representation exported by the
 * shared Registry contract. Unknown keys, write grants and unclassified tools
 * are rejected before hashing.
 */
export function hashReadOnlyChatRuntimePolicy(snapshot: unknown): string {
  const parsed = parseReadOnlyChatRuntimePolicySnapshot(snapshot);
  return sha256(canonicalizePermissionPolicySnapshot(parsed));
}

/**
 * Recreates the canonical policy from an immutable AgentDefinition revision
 * and compares it with the hash retained by Chat AgentSession/Runtime binding.
 * Chat v2 also retains the safe snapshot so terminal and cancellation checks
 * remain reproducible if a system-managed definition advances in place.
 */
export function verifyReadOnlyChatRuntimePolicyHash(
  permissionPolicyHash: unknown,
  capturedAgentDefinition: ReadOnlyChatRuntimeAgentPolicySource,
): boolean {
  if (
    typeof permissionPolicyHash !== "string" ||
    !SHA256_HEX.test(permissionPolicyHash)
  ) {
    return false;
  }
  try {
    const expected =
      createReadOnlyChatRuntimePolicy(capturedAgentDefinition);
    return safeHashEquals(
      expected.permissionPolicyHash,
      permissionPolicyHash,
    );
  } catch {
    return false;
  }
}

/**
 * Verifies both the presented digest and the exact captured AgentDefinition
 * revision. A self-consistent proof for another definition is not sufficient.
 *
 * The proof envelope and snapshot are positive-whitelist inputs. This keeps
 * prompt, path, credential and arbitrary passthrough material outside the
 * authorization boundary.
 */
export function verifyReadOnlyChatRuntimePolicy(
  proof: unknown,
  capturedAgentDefinition: ReadOnlyChatRuntimeAgentPolicySource,
): proof is ReadOnlyChatRuntimePolicyProof {
  try {
    if (!isExactPolicyProof(proof)) return false;
    if (
      typeof proof.permissionPolicyHash !== "string" ||
      !SHA256_HEX.test(proof.permissionPolicyHash)
    ) {
      return false;
    }
    const presentedSnapshot =
      parseReadOnlyChatRuntimePolicySnapshot(proof.snapshot);
    const presentedHash =
      hashReadOnlyChatRuntimePolicy(presentedSnapshot);
    const expected =
      createReadOnlyChatRuntimePolicy(capturedAgentDefinition);

    return (
      safeHashEquals(presentedHash, proof.permissionPolicyHash) &&
      verifyReadOnlyChatRuntimePolicyHash(
        proof.permissionPolicyHash,
        capturedAgentDefinition,
      ) &&
      canonicalizePermissionPolicySnapshot(presentedSnapshot) ===
        canonicalizePermissionPolicySnapshot(expected.snapshot)
    );
  } catch {
    return false;
  }
}

function parseReadOnlyChatRuntimePolicySnapshot(
  value: unknown,
): PermissionPolicySnapshot {
  const parsed = permissionPolicySnapshotSchema.parse(value);
  if (
    !SAFE_RUNTIME_IDENTIFIER.test(parsed.agentDefinitionId) ||
    !Number.isSafeInteger(parsed.agentDefinitionRevision) ||
    parsed.toolAllowlist.length !== 0
  ) {
    throw invalidPolicy();
  }
  return parsed;
}

function assertPolicySource(
  value: ReadOnlyChatRuntimeAgentPolicySource,
): void {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.id !== "string" ||
    !SAFE_RUNTIME_IDENTIFIER.test(value.id) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !defaultPermissionPolicyIdSchema.safeParse(
      value.permissionPolicyId,
    ).success ||
    (value.workspaceAccess !== "none" && value.workspaceAccess !== "read") ||
    !Array.isArray(value.toolAllowlist) ||
    value.toolAllowlist.length !== 0
  ) {
    throw invalidPolicy();
  }
}

function assertWorkPolicySource(
  value: ReadOnlyChatRuntimeAgentPolicySource,
): asserts value is ReadOnlyChatRuntimeAgentPolicySource & {
  workspaceAccess: "none" | "read" | "git-worktree";
} {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.id !== "string" ||
    !SAFE_RUNTIME_IDENTIFIER.test(value.id) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !defaultPermissionPolicyIdSchema.safeParse(value.permissionPolicyId).success ||
    (value.workspaceAccess !== "none" &&
      value.workspaceAccess !== "read" &&
      value.workspaceAccess !== "git-worktree") ||
    !Array.isArray(value.toolAllowlist) ||
    value.toolAllowlist.length > 1 ||
    value.toolAllowlist.some((tool) => tool !== "web-search") ||
    new Set(value.toolAllowlist).size !== value.toolAllowlist.length
  ) {
    throw new TypeError("The read-only Work Runtime permission policy is invalid.");
  }
}

function assertWorkPolicySnapshot(
  value: ReadOnlyWorkRuntimePolicySnapshot,
): void {
  if (
    !value ||
    value.schemaVersion !== 1 ||
    value.scope !== "work-runtime" ||
    value.effectiveSandbox !== "read-only" ||
    value.agentDefinitionId.length === 0 ||
    !SAFE_RUNTIME_IDENTIFIER.test(value.agentDefinitionId) ||
    !Number.isSafeInteger(value.agentDefinitionRevision) ||
    value.agentDefinitionRevision < 1 ||
    !defaultPermissionPolicyIdSchema.safeParse(value.permissionPolicyId).success ||
    value.approvalMode !==
      approvalModeForDefaultPermissionPolicy(value.permissionPolicyId) ||
    (value.workspaceAccess !== "none" &&
      value.workspaceAccess !== "read" &&
      value.workspaceAccess !== "git-worktree") ||
    !Array.isArray(value.toolAllowlist) ||
    value.toolAllowlist.length > 1 ||
    value.toolAllowlist.some((tool) => tool !== "web-search")
  ) {
    throw new TypeError("The read-only Work Runtime permission policy is invalid.");
  }
}

function isExactPolicyProof(
  value: unknown,
): value is {
  snapshot: unknown;
  permissionPolicyHash: unknown;
} {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return false;
  }
  return (
    Object.keys(value).every((key) => POLICY_PROOF_KEYS.has(key)) &&
    Object.keys(value).length === POLICY_PROOF_KEYS.size &&
    Object.hasOwn(value, "snapshot") &&
    Object.hasOwn(value, "permissionPolicyHash")
  );
}

function safeHashEquals(left: string, right: string): boolean {
  if (!SHA256_HEX.test(left) || !SHA256_HEX.test(right)) return false;
  return timingSafeEqual(
    Buffer.from(left, "hex"),
    Buffer.from(right, "hex"),
  );
}

function invalidPolicy(): TypeError {
  return new TypeError(
    "The read-only Chat Runtime permission policy is invalid.",
  );
}
