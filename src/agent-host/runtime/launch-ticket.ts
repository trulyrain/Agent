import { createHash } from "node:crypto";
import path from "node:path";
import { inspect } from "node:util";

import { AgentHostError } from "../errors";
import type {
  RuntimeCanonicalWorkspaceProof,
  SafeRuntimeLaunchSpec,
} from "./supervisor";

const DEFAULT_MAX_ENTRIES = 128;
const HARD_MAX_ENTRIES = 1_024;
const DEFAULT_TTL_MS = 30_000;
const HARD_MAX_TTL_MS = 60_000;
const MAX_CANONICAL_WORKSPACE_BYTES = 32 * 1024;
const RUNTIME_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SAFE_WORKTREE_ATTEMPT_ID =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

type Clock = () => number;
type RealpathResolver = (candidate: string) => Promise<string> | string;
type GitWorktreeAuthorizer = (
  binding: RuntimeGitWorktreeAuthorization,
) => Promise<boolean> | boolean;

export interface RuntimeGitWorktreeBinding {
  runId: string;
  taskId: string;
  attemptId: string;
}

export interface RuntimeGitWorktreeAuthorization
  extends RuntimeGitWorktreeBinding {
  projectId: string;
}

export interface RuntimeLaunchTicketRegistryOptions {
  canonicalWorkspaceRoot: string;
  realpath: RealpathResolver;
  authorizeGitWorktree?: GitWorktreeAuthorizer;
  clock?: Clock;
  maxEntries?: number;
  ttlMs?: number;
}

export interface IssueRuntimeLaunchTicketInput {
  launch: SafeRuntimeLaunchSpec;
  projectId: string;
  workspacePath: string;
  gitWorktree?: RuntimeGitWorktreeBinding;
}

export interface RuntimeLaunchTicketReceipt {
  schemaVersion: 2;
  sessionId: string;
  generation: number;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
  expiresAtMs: number;
}

interface RuntimeLaunchBinding {
  sessionId: string;
  generation: number;
  runtimeKind: SafeRuntimeLaunchSpec["runtimeKind"];
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  toolGrant?: readonly "web-search"[];
  effectiveSandbox: SafeRuntimeLaunchSpec["effectiveSandbox"];
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: SafeRuntimeLaunchSpec["requestedReasoning"];
  resolvedReasoning: SafeRuntimeLaunchSpec["resolvedReasoning"];
  promptHash: string;
  promptByteCount: number;
}

interface RuntimeLaunchTicketEntry {
  binding: RuntimeLaunchBinding;
  projectId: string;
  gitWorktree?: RuntimeGitWorktreeBinding;
  canonicalWorkspace?: string;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
  expiresAtMs: number;
  state: "issued" | "consuming" | "consumed";
}

/**
 * Internal hand-off for a canonical workspace.
 *
 * The typed proof is deliberately held in a private field, is omitted from
 * JSON, and can be taken only once. Callers should pass it directly to the
 * process supervisor and must not include its canonical path in RPC responses
 * or logs.
 */
export class RuntimeLaunchTicketClaim {
  #workspace: RuntimeCanonicalWorkspaceProof | undefined;

  constructor(workspace: RuntimeCanonicalWorkspaceProof) {
    this.#workspace = new OpaqueRuntimeCanonicalWorkspaceProof(
      workspace,
    );
  }

  takeCanonicalWorkspace(): RuntimeCanonicalWorkspaceProof {
    const workspace = this.#workspace;
    if (!workspace) {
      throw ticketError(
        "runtime_launch_ticket_consumed",
        "The runtime launch ticket has already been consumed.",
        409,
      );
    }
    this.#workspace = undefined;
    return workspace;
  }

  toJSON(): Record<string, never> {
    return {};
  }
}

class OpaqueRuntimeCanonicalWorkspaceProof
  implements RuntimeCanonicalWorkspaceProof
{
  readonly #proof: RuntimeCanonicalWorkspaceProof;

  constructor(proof: RuntimeCanonicalWorkspaceProof) {
    this.#proof = Object.freeze({
      sessionId: proof.sessionId,
      generation: proof.generation,
      canonicalWorkspace: proof.canonicalWorkspace,
      canonicalWorkspaceHash: proof.canonicalWorkspaceHash,
      canonicalWorkspaceByteCount:
        proof.canonicalWorkspaceByteCount,
    });
    Object.freeze(this);
  }

  get sessionId(): string {
    return this.#proof.sessionId;
  }

  get generation(): number {
    return this.#proof.generation;
  }

  get canonicalWorkspace(): string {
    return this.#proof.canonicalWorkspace;
  }

  get canonicalWorkspaceHash(): string {
    return this.#proof.canonicalWorkspaceHash;
  }

  get canonicalWorkspaceByteCount(): number {
    return this.#proof.canonicalWorkspaceByteCount;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "RuntimeCanonicalWorkspaceProof {}";
  }
}

/**
 * Bounded, short-lived, memory-only bridge between server-side workspace
 * resolution and a Host-owned runtime launch.
 *
 * It intentionally copies only the non-secret launch binding required to
 * compare a SafeRuntimeLaunchSpec. Prompt content, commands, executable paths,
 * environment, and credentials are never retained. Only the prompt hash and
 * byte count are retained as immutable provenance.
 * The first managed Runtime slice accepts only the exact canonical
 * `<workspace-root>/projects/<projectId>` directory, never another path that
 * merely happens to be inside the managed root.
 */
export class RuntimeLaunchTicketRegistry {
  readonly #canonicalWorkspaceRoot: string;
  readonly #realpath: RealpathResolver;
  readonly #authorizeGitWorktree?: GitWorktreeAuthorizer;
  readonly #clock: Clock;
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #entries = new Map<string, RuntimeLaunchTicketEntry>();

  constructor(options: RuntimeLaunchTicketRegistryOptions) {
    assertSafeAbsolutePath(options.canonicalWorkspaceRoot);
    assertBoundedInteger(
      options.maxEntries ?? DEFAULT_MAX_ENTRIES,
      1,
      HARD_MAX_ENTRIES,
    );
    assertBoundedInteger(
      options.ttlMs ?? DEFAULT_TTL_MS,
      1,
      HARD_MAX_TTL_MS,
    );
    if (typeof options.realpath !== "function") {
      throw ticketError(
        "runtime_launch_ticket_config_invalid",
        "The runtime launch ticket registry is not configured correctly.",
        500,
      );
    }

    this.#canonicalWorkspaceRoot = options.canonicalWorkspaceRoot;
    this.#realpath = options.realpath;
    this.#authorizeGitWorktree = options.authorizeGitWorktree;
    this.#clock = options.clock ?? Date.now;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  get size(): number {
    this.#pruneExpired(this.#now());
    return this.#entries.size;
  }

  async issue(input: IssueRuntimeLaunchTicketInput): Promise<void> {
    await this.issueWithReceipt(input);
  }

  async issueWithReceipt(
    input: IssueRuntimeLaunchTicketInput,
  ): Promise<RuntimeLaunchTicketReceipt> {
    const now = this.#now();
    this.#pruneExpired(now);
    if (this.#entries.has(input.launch.sessionId)) {
      throw ticketError(
        "runtime_launch_ticket_duplicate",
        "A runtime launch ticket already exists for this session.",
        409,
      );
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw ticketError(
        "runtime_launch_ticket_capacity",
        "The runtime launch ticket registry is at capacity.",
        503,
      );
    }

    assertSafeProjectId(input.projectId);
    assertSafeAbsolutePath(input.workspacePath);
    const canonicalRoot = await this.#resolveCanonical(
      this.#canonicalWorkspaceRoot,
    );
    const canonicalWorkspace = await this.#resolveCanonical(input.workspacePath);
    assertInsideCanonicalRoot(canonicalRoot, canonicalWorkspace);
    await this.#assertAuthorizedWorkspace(
      canonicalRoot,
      canonicalWorkspace,
      input.projectId,
      input.gitWorktree,
    );

    // Resolution is asynchronous; repeat duplicate and capacity checks before
    // committing so concurrent issuers cannot overwrite a session ticket.
    const committedAt = this.#now();
    this.#pruneExpired(committedAt);
    if (this.#entries.has(input.launch.sessionId)) {
      throw ticketError(
        "runtime_launch_ticket_duplicate",
        "A runtime launch ticket already exists for this session.",
        409,
      );
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw ticketError(
        "runtime_launch_ticket_capacity",
        "The runtime launch ticket registry is at capacity.",
        503,
      );
    }

    const expiresAtMs = this.#expirationFrom(committedAt);
    const workspaceProof = canonicalWorkspaceProof(
      input.launch,
      canonicalWorkspace,
    );
    this.#entries.set(input.launch.sessionId, {
      binding: runtimeLaunchBinding(input.launch),
      projectId: input.projectId,
      gitWorktree: input.gitWorktree
        ? Object.freeze({ ...input.gitWorktree })
        : undefined,
      canonicalWorkspace,
      canonicalWorkspaceHash: workspaceProof.canonicalWorkspaceHash,
      canonicalWorkspaceByteCount:
        workspaceProof.canonicalWorkspaceByteCount,
      expiresAtMs,
      state: "issued",
    });
    return Object.freeze({
      schemaVersion: 2,
      sessionId: input.launch.sessionId,
      generation: input.launch.generation,
      canonicalWorkspaceHash: workspaceProof.canonicalWorkspaceHash,
      canonicalWorkspaceByteCount:
        workspaceProof.canonicalWorkspaceByteCount,
      expiresAtMs,
    });
  }

  /**
   * Removes only an issued, exact launch. Consuming/consumed tickets stay
   * retired so a cleanup race cannot make a process launch reusable.
   */
  discard(launch: SafeRuntimeLaunchSpec): boolean {
    const now = this.#now();
    this.#pruneExpired(now);
    const entry = this.#entries.get(launch.sessionId);
    if (!entry || entry.state !== "issued" || !entry.canonicalWorkspace) {
      return false;
    }
    if (!sameRuntimeLaunchBinding(entry.binding, launch)) {
      throw ticketError(
        "runtime_launch_ticket_mismatch",
        "The runtime launch ticket does not match this session launch.",
        409,
      );
    }
    this.#entries.delete(launch.sessionId);
    entry.canonicalWorkspace = undefined;
    return true;
  }

  async consume(
    launch: SafeRuntimeLaunchSpec,
  ): Promise<RuntimeLaunchTicketClaim> {
    const entry = this.#entries.get(launch.sessionId);
    if (!entry) {
      throw ticketError(
        "runtime_launch_ticket_missing",
        "No runtime launch ticket exists for this session.",
        404,
      );
    }

    const now = this.#now();
    if (entry.expiresAtMs <= now) {
      this.#entries.delete(launch.sessionId);
      throw ticketError(
        "runtime_launch_ticket_expired",
        "The runtime launch ticket has expired.",
        410,
      );
    }
    if (entry.state !== "issued" || !entry.canonicalWorkspace) {
      throw ticketError(
        "runtime_launch_ticket_consumed",
        "The runtime launch ticket has already been consumed.",
        409,
      );
    }
    if (!sameRuntimeLaunchBinding(entry.binding, launch)) {
      throw ticketError(
        "runtime_launch_ticket_mismatch",
        "The runtime launch ticket does not match this session launch.",
        409,
      );
    }

    // Reserve before awaiting realpath so concurrent consumers cannot both
    // claim the same ticket. A failed verification burns the ticket.
    entry.state = "consuming";
    const issuedWorkspace = entry.canonicalWorkspace;
    try {
      const canonicalRoot = await this.#resolveCanonical(
        this.#canonicalWorkspaceRoot,
      );
      const canonicalWorkspace = await this.#resolveCanonical(issuedWorkspace);
      assertInsideCanonicalRoot(canonicalRoot, canonicalWorkspace);
      if (!sameCanonicalPath(issuedWorkspace, canonicalWorkspace)) {
        throw ticketError(
          "runtime_workspace_changed",
          "The runtime workspace changed after ticket issuance.",
          409,
        );
      }
      await this.#assertAuthorizedWorkspace(
        canonicalRoot,
        canonicalWorkspace,
        entry.projectId,
        entry.gitWorktree,
      );
      const workspaceProof = canonicalWorkspaceProof(
        launch,
        canonicalWorkspace,
      );
      if (
        workspaceProof.canonicalWorkspaceHash !==
          entry.canonicalWorkspaceHash ||
        workspaceProof.canonicalWorkspaceByteCount !==
          entry.canonicalWorkspaceByteCount
      ) {
        throw ticketError(
          "runtime_workspace_changed",
          "The runtime workspace changed after ticket issuance.",
          409,
        );
      }
      if (entry.expiresAtMs <= this.#now()) {
        throw ticketError(
          "runtime_launch_ticket_expired",
          "The runtime launch ticket has expired.",
          410,
        );
      }
      if (this.#entries.get(launch.sessionId) !== entry) {
        throw ticketError(
          "runtime_launch_ticket_missing",
          "No runtime launch ticket exists for this session.",
          404,
        );
      }

      entry.state = "consumed";
      entry.canonicalWorkspace = undefined;
      return new RuntimeLaunchTicketClaim(workspaceProof);
    } catch (error) {
      entry.state = "consumed";
      entry.canonicalWorkspace = undefined;
      if (error instanceof AgentHostError) throw error;
      throw ticketError(
        "runtime_workspace_invalid",
        "The runtime workspace could not be verified.",
        400,
      );
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  async #assertAuthorizedWorkspace(
    canonicalRoot: string,
    canonicalWorkspace: string,
    projectId: string,
    gitWorktree: RuntimeGitWorktreeBinding | undefined,
  ): Promise<void> {
    const projectWorkspace = path.join(
      canonicalRoot,
      "projects",
      projectId,
    );
    if (sameCanonicalPath(projectWorkspace, canonicalWorkspace)) return;

    if (
      !gitWorktree ||
      !this.#authorizeGitWorktree ||
      !RUNTIME_IDENTIFIER.test(gitWorktree.runId) ||
      !RUNTIME_IDENTIFIER.test(gitWorktree.taskId) ||
      !SAFE_WORKTREE_ATTEMPT_ID.test(gitWorktree.attemptId)
    ) {
      throw projectWorkspaceMismatch();
    }
    const expectedWorktree = path.join(
      projectWorkspace,
      "worktrees",
      "attempts",
      gitWorktree.attemptId,
    );
    if (
      !sameCanonicalPath(expectedWorktree, canonicalWorkspace) ||
      !(await this.#authorizeGitWorktree({
        projectId,
        ...gitWorktree,
      }))
    ) {
      throw projectWorkspaceMismatch();
    }
  }

  toJSON(): { kind: "runtime-launch-ticket-registry"; size: number } {
    return {
      kind: "runtime-launch-ticket-registry",
      size: this.size,
    };
  }

  async #resolveCanonical(candidate: string): Promise<string> {
    let canonical: string;
    try {
      canonical = await this.#realpath(candidate);
    } catch {
      throw ticketError(
        "runtime_workspace_invalid",
        "The runtime workspace could not be verified.",
        400,
      );
    }
    assertSafeAbsolutePath(canonical);
    return canonical;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw ticketError(
        "runtime_launch_ticket_config_invalid",
        "The runtime launch ticket registry clock is invalid.",
        500,
      );
    }
    return now;
  }

  #expirationFrom(now: number): number {
    const expiresAtMs = now + this.#ttlMs;
    if (!Number.isSafeInteger(expiresAtMs)) {
      throw ticketError(
        "runtime_launch_ticket_config_invalid",
        "The runtime launch ticket registry clock is invalid.",
        500,
      );
    }
    return expiresAtMs;
  }

  #pruneExpired(now: number): void {
    for (const [sessionId, entry] of this.#entries) {
      if (entry.expiresAtMs <= now) this.#entries.delete(sessionId);
    }
  }
}

function runtimeLaunchBinding(
  launch: SafeRuntimeLaunchSpec,
): RuntimeLaunchBinding {
  return {
    sessionId: launch.sessionId,
    generation: launch.generation,
    runtimeKind: launch.runtimeKind,
    runtimeProfileId: launch.runtimeProfileId,
    runtimeProfileRevision: launch.runtimeProfileRevision,
    modelProfileId: launch.modelProfileId,
    modelProfileRevision: launch.modelProfileRevision,
    workspaceBindingId: launch.workspaceBindingId,
    permissionPolicyId: launch.permissionPolicyId,
    permissionPolicyHash: launch.permissionPolicyHash,
    ...(launch.toolGrant?.length
      ? { toolGrant: Object.freeze([...launch.toolGrant]) }
      : {}),
    effectiveSandbox: launch.effectiveSandbox,
    requestedModel: launch.requestedModel,
    resolvedModel: launch.resolvedModel,
    requestedReasoning: launch.requestedReasoning,
    resolvedReasoning: launch.resolvedReasoning,
    promptHash: launch.promptHash,
    promptByteCount: launch.promptByteCount,
  };
}

function sameRuntimeLaunchBinding(
  binding: RuntimeLaunchBinding,
  launch: SafeRuntimeLaunchSpec,
): boolean {
  return (
    binding.sessionId === launch.sessionId &&
    binding.generation === launch.generation &&
    binding.runtimeKind === launch.runtimeKind &&
    binding.runtimeProfileId === launch.runtimeProfileId &&
    binding.runtimeProfileRevision === launch.runtimeProfileRevision &&
    binding.modelProfileId === launch.modelProfileId &&
    binding.modelProfileRevision === launch.modelProfileRevision &&
    binding.workspaceBindingId === launch.workspaceBindingId &&
    binding.permissionPolicyId === launch.permissionPolicyId &&
    binding.permissionPolicyHash === launch.permissionPolicyHash &&
    sameToolGrant(binding.toolGrant, launch.toolGrant) &&
    binding.effectiveSandbox === launch.effectiveSandbox &&
    binding.requestedModel === launch.requestedModel &&
    binding.resolvedModel === launch.resolvedModel &&
    binding.requestedReasoning === launch.requestedReasoning &&
    binding.resolvedReasoning === launch.resolvedReasoning &&
    binding.promptHash === launch.promptHash &&
    binding.promptByteCount === launch.promptByteCount
  );
}

function sameToolGrant(
  left: RuntimeLaunchBinding["toolGrant"],
  right: SafeRuntimeLaunchSpec["toolGrant"],
): boolean {
  const normalizedLeft = left ?? [];
  const normalizedRight = right ?? [];
  return normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((item, index) => item === normalizedRight[index]);
}

function assertSafeAbsolutePath(candidate: string): void {
  if (
    typeof candidate !== "string" ||
    !path.isAbsolute(candidate) ||
    /[\0\r\n]/u.test(candidate) ||
    Buffer.byteLength(candidate, "utf8") > MAX_CANONICAL_WORKSPACE_BYTES ||
    Buffer.from(candidate, "utf8").toString("utf8") !== candidate
  ) {
    throw ticketError(
      "runtime_workspace_invalid",
      "The runtime workspace path is invalid.",
      400,
    );
  }
}

function canonicalWorkspaceProof(
  launch: SafeRuntimeLaunchSpec,
  canonicalWorkspace: string,
): RuntimeCanonicalWorkspaceProof {
  assertSafeAbsolutePath(canonicalWorkspace);
  const canonicalWorkspaceByteCount = Buffer.byteLength(
    canonicalWorkspace,
    "utf8",
  );
  return {
    sessionId: launch.sessionId,
    generation: launch.generation,
    canonicalWorkspace,
    canonicalWorkspaceHash: createHash("sha256")
      .update(canonicalWorkspace, "utf8")
      .digest("hex"),
    canonicalWorkspaceByteCount,
  };
}

function assertSafeProjectId(projectId: string): void {
  if (
    typeof projectId !== "string" ||
    !RUNTIME_IDENTIFIER.test(projectId)
  ) {
    throw ticketError(
      "runtime_workspace_invalid",
      "The runtime workspace binding is invalid.",
      400,
    );
  }
}

function assertInsideCanonicalRoot(
  canonicalRoot: string,
  canonicalWorkspace: string,
): void {
  const relative = path.relative(canonicalRoot, canonicalWorkspace);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw ticketError(
      "runtime_workspace_outside_root",
      "The runtime workspace is outside the configured workspace root.",
      403,
    );
  }
}

function projectWorkspaceMismatch(): AgentHostError {
  return ticketError(
    "runtime_workspace_project_mismatch",
    "The runtime workspace is not an authorized managed project workspace.",
    403,
  );
}

function sameCanonicalPath(left: string, right: string): boolean {
  return path.relative(left, right) === "";
}

function assertBoundedInteger(value: number, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw ticketError(
      "runtime_launch_ticket_config_invalid",
      "The runtime launch ticket registry is not configured correctly.",
      500,
    );
  }
}

function ticketError(
  code: string,
  message: string,
  status: number,
): AgentHostError {
  return new AgentHostError(code, message, status);
}
