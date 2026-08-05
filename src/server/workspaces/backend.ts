import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import type { WorkspaceBinding } from "@/core/registry";
import type { AriJsonStore } from "../store";
import {
  StoreConflictError,
  StoreNotFoundError,
  StoreValidationError,
  workspaceBindingIdForOperation,
} from "../store";

const TEXT_PREVIEW_LIMIT = 1024 * 1024;
const BINARY_PREVIEW_LIMIT = 10 * 1024 * 1024;
const DOWNLOAD_LIMIT = 50 * 1024 * 1024;
const SEARCH_FILE_LIMIT = 500;
const SEARCH_RESULT_LIMIT = 100;
const TREE_PAGE_LIMIT = 200;
const RUNTIME_WORKSPACE_IDENTIFIER =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MANAGED_RUNTIME_WORKSPACE_CLAIM_TOKEN = Symbol(
  "managed-runtime-workspace-claim",
);
const MANAGED_RUNTIME_WORKSPACE_INPUT_KEYS = new Set([
  "workspaceId",
  "revision",
  "projectId",
]);
const GIT_REPOSITORY_WORKSPACE_INPUT_KEYS = new Set([
  ...MANAGED_RUNTIME_WORKSPACE_INPUT_KEYS,
  "relativePath",
]);

export type PreviewKind = "text" | "markdown" | "json" | "image" | "pdf" | "unsupported";

export interface PublicWorkspaceBinding {
  id: string;
  projectId: string;
  displayName: string;
  kind: WorkspaceBinding["kind"];
  access: WorkspaceBinding["access"];
  status: WorkspaceBinding["status"];
  enabled: boolean;
  managedBy: WorkspaceBinding["managedBy"];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  symlink: boolean;
  size?: number;
  modifiedAt?: string;
  mime?: string;
  previewKind?: PreviewKind;
}

export interface WorkspaceFileMetadata {
  workspaceId: string;
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  modifiedAt: string;
  mime: string;
  previewKind: PreviewKind;
  readOnly: true;
}

export class WorkspaceHttpError extends Error {
  constructor(
    readonly status: 403 | 413 | 415 | 503,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceHttpError";
  }
}

export interface ManagedRuntimeWorkspaceRequest {
  workspaceId: string;
  revision: number;
  projectId: string;
}

export interface GitRepositoryWorkspaceRequest
  extends ManagedRuntimeWorkspaceRequest {
  relativePath: string;
}

/**
 * Server-only, one-shot access to a verified managed workspace root.
 *
 * The raw path lives only in a private field and is omitted from JSON, object
 * spread and Node inspection. Runtime dispatch must take it once and pass it
 * directly to the Host stage boundary without logging or returning it.
 */
export class ManagedRuntimeWorkspaceClaim {
  #canonicalRoot: string | undefined;

  constructor(
    token: typeof MANAGED_RUNTIME_WORKSPACE_CLAIM_TOKEN,
    canonicalRoot: string,
  ) {
    if (
      token !== MANAGED_RUNTIME_WORKSPACE_CLAIM_TOKEN ||
      typeof canonicalRoot !== "string" ||
      !path.isAbsolute(canonicalRoot)
    ) {
      throw managedRuntimeWorkspaceError();
    }
    this.#canonicalRoot = canonicalRoot;
  }

  takeCanonicalRoot(): string {
    const canonicalRoot = this.#canonicalRoot;
    if (!canonicalRoot) {
      throw new StoreConflictError(
        "The managed Runtime workspace claim is no longer available.",
      );
    }
    this.#canonicalRoot = undefined;
    return canonicalRoot;
  }

  toJSON(): {
    kind: "managed-runtime-workspace-claim";
    available: boolean;
  } {
    return {
      kind: "managed-runtime-workspace-claim",
      available: this.#canonicalRoot !== undefined,
    };
  }

  [inspect.custom](): ReturnType<ManagedRuntimeWorkspaceClaim["toJSON"]> {
    return this.toJSON();
  }
}

export interface WorkspaceBackend {
  list(projectId?: string): Promise<PublicWorkspaceBinding[]>;
  bindProject(input: {
    projectId: string;
    kind: "managed" | "linked-folder";
    linkedRoot?: string;
    replace?: boolean;
  }): Promise<PublicWorkspaceBinding>;
  prepareProjectBinding(input: {
    operationId: string;
    projectId: string;
    kind: "managed" | "linked-folder";
    linkedRoot?: string;
    replace?: boolean;
  }): Promise<PreparedProjectWorkspaceBinding>;
  findPreparedProjectBinding(input: {
    operationId: string;
    projectId: string;
    kind: "managed" | "linked-folder";
    replace?: boolean;
  }): Promise<PreparedProjectWorkspaceBinding | undefined>;
  commitPreparedProjectBinding(input: {
    operationId: string;
    expectedProjectUpdatedAt: string;
    prepared: PreparedProjectWorkspaceBinding;
  }): Promise<PublicWorkspaceBinding>;
  tree(workspaceId: string, relativePath: string, cursor?: number): Promise<{ entries: WorkspaceTreeEntry[]; nextCursor?: number }>;
  metadata(workspaceId: string, relativePath: string): Promise<WorkspaceFileMetadata>;
  textContent(workspaceId: string, relativePath: string): Promise<{ metadata: WorkspaceFileMetadata; content: string }>;
  preview(workspaceId: string, relativePath: string): Promise<
    | { type: "structured"; metadata: WorkspaceFileMetadata; content: string }
    | { type: "binary"; metadata: WorkspaceFileMetadata; bytes: Uint8Array }
  >;
  download(workspaceId: string, relativePath: string): Promise<{ metadata: WorkspaceFileMetadata; bytes: Uint8Array }>;
  search(workspaceId: string, query: string, relativePath: string): Promise<Array<{ path: string; name: string; previewKind: PreviewKind; snippet?: string }>>;
}

/** Server-only binding material; callers must never return `binding.rootPath`. */
export interface PreparedProjectWorkspaceBinding {
  binding: WorkspaceBinding;
  replace: boolean;
}

export class LocalWorkspaceBackend implements WorkspaceBackend {
  private readonly configuredRoot: string;

  constructor(
    private readonly store: AriJsonStore,
    options: { workspaceRoot?: string } = {},
  ) {
    const configuredRoot =
      options.workspaceRoot ??
      (process.env.ARI_WORKSPACE_ROOT?.trim() ||
        path.join(os.homedir(), ".ari", "workspaces"));
    this.configuredRoot = path.resolve(
      /*turbopackIgnore: true*/ configuredRoot,
    );
  }

  async list(projectId?: string): Promise<PublicWorkspaceBinding[]> {
    const registry = await this.store.registrySnapshot();
    return registry.workspaceBindings
      .filter(
        (item) =>
          item.enabled &&
          !item.userDisabled &&
          (!projectId || item.projectId === projectId),
      )
      .map(toPublicWorkspaceBinding)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async bindProject(input: {
    projectId: string;
    kind: "managed" | "linked-folder";
    linkedRoot?: string;
    replace?: boolean;
  }): Promise<PublicWorkspaceBinding> {
    const binding = await this.buildProjectBinding(
      input,
      `workspace:${randomUUID()}`,
    );
    return toPublicWorkspaceBinding(
      await this.store.bindProjectWorkspace({
        binding,
        replace: input.replace ?? false,
      }),
    );
  }

  async prepareProjectBinding(input: {
    operationId: string;
    projectId: string;
    kind: "managed" | "linked-folder";
    linkedRoot?: string;
    replace?: boolean;
  }): Promise<PreparedProjectWorkspaceBinding> {
    return {
      binding: await this.buildProjectBinding(
        input,
        workspaceBindingIdForOperation(input.operationId),
      ),
      replace: input.replace ?? false,
    };
  }

  async findPreparedProjectBinding(input: {
    operationId: string;
    projectId: string;
    kind: "managed" | "linked-folder";
    replace?: boolean;
  }): Promise<PreparedProjectWorkspaceBinding | undefined> {
    const id = workspaceBindingIdForOperation(input.operationId);
    const binding = (await this.store.registrySnapshot()).workspaceBindings
      .find((item) => item.id === id);
    if (!binding) return undefined;
    if (
      binding.projectId !== input.projectId ||
      binding.kind !== input.kind
    ) {
      throw new StoreConflictError(
        "The workspace binding operation ID was already used for another mutation.",
      );
    }
    return {
      binding,
      replace: input.replace ?? false,
    };
  }

  async commitPreparedProjectBinding(input: {
    operationId: string;
    expectedProjectUpdatedAt: string;
    prepared: PreparedProjectWorkspaceBinding;
  }): Promise<PublicWorkspaceBinding> {
    return toPublicWorkspaceBinding(
      await this.store.bindProjectWorkspace({
        binding: input.prepared.binding,
        replace: input.prepared.replace,
        cas: {
          operationId: input.operationId,
          expectedProjectUpdatedAt: input.expectedProjectUpdatedAt,
        },
      }),
    );
  }

  private async buildProjectBinding(
    input: {
      projectId: string;
      kind: "managed" | "linked-folder";
      linkedRoot?: string;
    },
    bindingId: string,
  ): Promise<WorkspaceBinding> {
    const now = new Date().toISOString();
    const project = await this.store.getProject(input.projectId);
    if (!project) throw new StoreNotFoundError("Project", input.projectId);
    let rootPath: string;
    let displayName: string;
    let access: WorkspaceBinding["access"];
    try {
      if (input.kind === "managed") {
        const workspaceRoot = await this.ensureManagedRoot();
        const projectRoot = path.join(workspaceRoot, "projects", input.projectId);
        await Promise.all([
          mkdir(path.join(projectRoot, "files"), { recursive: true }),
          mkdir(path.join(projectRoot, "artifacts"), { recursive: true }),
          mkdir(path.join(projectRoot, "runs"), { recursive: true }),
          mkdir(path.join(projectRoot, "worktrees"), { recursive: true }),
        ]);
        rootPath = await realpath(projectRoot);
        assertInside(workspaceRoot, rootPath);
        displayName = "Managed workspace";
        access = "write";
      } else {
        rootPath = await validateLinkedRoot(input.linkedRoot);
        displayName = path.basename(rootPath) || "Linked folder";
        access = "read";
      }
    } catch (error) {
      if (
        error instanceof StoreConflictError ||
        error instanceof StoreNotFoundError ||
        error instanceof StoreValidationError ||
        error instanceof WorkspaceHttpError
      ) {
        throw error;
      }
      throw new WorkspaceHttpError(
        503,
        "The server workspace could not be prepared.",
      );
    }
    return {
      schemaVersion: 1,
      id: bindingId,
      revision: 1,
      displayName,
      enabled: true,
      managedBy: input.kind === "managed" ? "system" : "user",
      projectId: input.projectId,
      kind: input.kind,
      rootPath,
      access,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
  }

  async tree(workspaceId: string, relativePath: string, cursor = 0) {
    const resolved = await this.resolve(workspaceId, relativePath, "directory");
    const items = await readdir(resolved.candidate, { withFileTypes: true });
    const sorted = items.sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
      return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
    });
    const entries: WorkspaceTreeEntry[] = [];
    for (const item of sorted.slice(cursor, cursor + TREE_PAGE_LIMIT)) {
      const relative = joinRelative(resolved.relativePath, item.name);
      try {
        const child = await this.resolve(workspaceId, relative);
        const info = await stat(child.candidate);
        const isDirectory = info.isDirectory();
        const fileType = classifyFile(item.name);
        entries.push({
          name: item.name,
          path: relative,
          type: isDirectory ? "directory" : "file",
          symlink: item.isSymbolicLink(),
          ...(!isDirectory ? { size: info.size, mime: fileType.mime, previewKind: fileType.previewKind } : {}),
          modifiedAt: info.mtime.toISOString(),
        });
      } catch (error) {
        if (error instanceof WorkspaceHttpError || error instanceof StoreValidationError) continue;
        throw error;
      }
    }
    const next = cursor + TREE_PAGE_LIMIT;
    return { entries, ...(next < sorted.length ? { nextCursor: next } : {}) };
  }

  async metadata(workspaceId: string, relativePath: string): Promise<WorkspaceFileMetadata> {
    const resolved = await this.resolve(workspaceId, relativePath);
    const info = await stat(resolved.candidate);
    const isDirectory = info.isDirectory();
    const fileType = classifyFile(path.basename(resolved.candidate));
    return {
      workspaceId,
      name: path.basename(resolved.candidate) || "Workspace",
      path: resolved.relativePath,
      type: isDirectory ? "directory" : "file",
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
      mime: isDirectory ? "inode/directory" : fileType.mime,
      previewKind: isDirectory ? "unsupported" : fileType.previewKind,
      readOnly: true,
    };
  }

  async textContent(workspaceId: string, relativePath: string) {
    const metadata = await this.metadata(workspaceId, relativePath);
    if (metadata.type !== "file" || !["text", "markdown", "json"].includes(metadata.previewKind)) {
      throw new WorkspaceHttpError(415, "This file type cannot be returned as text.");
    }
    enforceSize(metadata.size, TEXT_PREVIEW_LIMIT);
    const resolved = await this.resolve(workspaceId, relativePath, "file");
    const bytes = await readFile(resolved.candidate);
    return { metadata, content: decodeUtf8(bytes) };
  }

  async preview(workspaceId: string, relativePath: string) {
    const metadata = await this.metadata(workspaceId, relativePath);
    if (["text", "markdown", "json"].includes(metadata.previewKind)) {
      const content = await this.textContent(workspaceId, relativePath);
      return { type: "structured" as const, ...content };
    }
    if (metadata.previewKind !== "image" && metadata.previewKind !== "pdf") {
      throw new WorkspaceHttpError(415, "Preview is not available for this file type.");
    }
    enforceSize(metadata.size, BINARY_PREVIEW_LIMIT);
    const resolved = await this.resolve(workspaceId, relativePath, "file");
    const bytes = await readFile(resolved.candidate);
    assertBinarySignature(metadata.mime, bytes);
    return { type: "binary" as const, metadata, bytes };
  }

  async download(workspaceId: string, relativePath: string) {
    const metadata = await this.metadata(workspaceId, relativePath);
    if (metadata.type !== "file") throw new StoreValidationError("Only files can be downloaded.");
    enforceSize(metadata.size, DOWNLOAD_LIMIT);
    const resolved = await this.resolve(workspaceId, relativePath, "file");
    return { metadata, bytes: await readFile(resolved.candidate) };
  }

  async search(workspaceId: string, query: string, relativePath: string) {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    if (!normalizedQuery) throw new StoreValidationError("Search query is required.");
    const start = await this.resolve(workspaceId, relativePath, "directory");
    const queue = [{ absolute: start.candidate, relative: start.relativePath }];
    const visited = new Set<string>();
    const results: Array<{ path: string; name: string; previewKind: PreviewKind; snippet?: string }> = [];
    let scanned = 0;
    while (queue.length && scanned < SEARCH_FILE_LIMIT && results.length < SEARCH_RESULT_LIMIT) {
      const directory = queue.shift()!;
      const canonicalDirectory = await realpath(directory.absolute);
      if (visited.has(canonicalDirectory)) continue;
      visited.add(canonicalDirectory);
      for (const item of await readdir(directory.absolute, { withFileTypes: true })) {
        if (scanned >= SEARCH_FILE_LIMIT || results.length >= SEARCH_RESULT_LIMIT) break;
        const childRelative = joinRelative(directory.relative, item.name);
        let child: Awaited<ReturnType<LocalWorkspaceBackend["resolve"]>>;
        try {
          child = await this.resolve(workspaceId, childRelative);
        } catch (error) {
          if (error instanceof WorkspaceHttpError || error instanceof StoreValidationError) continue;
          throw error;
        }
        const info = await stat(child.candidate);
        if (info.isDirectory()) {
          queue.push({ absolute: child.candidate, relative: childRelative });
          continue;
        }
        scanned += 1;
        const fileType = classifyFile(item.name);
        const nameMatch = item.name.toLocaleLowerCase().includes(normalizedQuery);
        let snippet: string | undefined;
        if (!nameMatch && ["text", "markdown", "json"].includes(fileType.previewKind) && info.size <= 256 * 1024) {
          try {
            const content = decodeUtf8(await readFile(child.candidate));
            const index = content.toLocaleLowerCase().indexOf(normalizedQuery);
            if (index >= 0) snippet = content.slice(Math.max(0, index - 60), index + normalizedQuery.length + 100).replace(/\s+/g, " ");
          } catch {
            // Invalid UTF-8 files are metadata-only and never fail the whole search.
          }
        }
        if (nameMatch || snippet) results.push({ path: childRelative, name: item.name, previewKind: fileType.previewKind, ...(snippet ? { snippet } : {}) });
      }
    }
    return results;
  }

  /**
   * Resolves only an exact, current managed binding for Host Runtime staging.
   * This is intentionally absent from the public WorkspaceBackend interface.
   */
  async resolveManagedRuntimeWorkspace(
    input: ManagedRuntimeWorkspaceRequest,
  ): Promise<ManagedRuntimeWorkspaceClaim> {
    const request = parseManagedRuntimeWorkspaceRequest(input);
    const registry = await this.store.registrySnapshot();
    const binding = registry.workspaceBindings.find(
      (item) => item.id === request.workspaceId,
    );
    if (
      !binding ||
      binding.revision !== request.revision ||
      binding.projectId !== request.projectId ||
      !binding.enabled ||
      binding.userDisabled ||
      binding.status !== "ready" ||
      binding.kind !== "managed" ||
      binding.managedBy !== "system" ||
      !path.isAbsolute(binding.rootPath)
    ) {
      throw managedRuntimeWorkspaceError();
    }

    let canonicalManagedRoot: string;
    let canonicalBindingRoot: string;
    try {
      [canonicalManagedRoot, canonicalBindingRoot] = await Promise.all([
        realpath(this.configuredRoot),
        realpath(binding.rootPath),
      ]);
      const [managedRootInfo, bindingRootInfo] = await Promise.all([
        stat(canonicalManagedRoot),
        stat(canonicalBindingRoot),
      ]);
      if (!managedRootInfo.isDirectory() || !bindingRootInfo.isDirectory()) {
        throw managedRuntimeWorkspaceError();
      }
    } catch {
      throw managedRuntimeWorkspaceError();
    }

    const relative = path.relative(
      canonicalManagedRoot,
      canonicalBindingRoot,
    );
    const expectedRelative = path.join("projects", request.projectId);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      runtimePathComparisonKey(relative) !==
        runtimePathComparisonKey(expectedRelative)
    ) {
      throw managedRuntimeWorkspaceError();
    }

    return new ManagedRuntimeWorkspaceClaim(
      MANAGED_RUNTIME_WORKSPACE_CLAIM_TOKEN,
      canonicalBindingRoot,
    );
  }

  /**
   * Resolves one user-selected workspace-relative repository for the private
   * Host Git push stage. The browser supplies only binding identity and a
   * safe relative path; the absolute path remains inside this one-shot claim.
   */
  async resolveGitRepositoryWorkspace(
    input: GitRepositoryWorkspaceRequest,
  ): Promise<ManagedRuntimeWorkspaceClaim> {
    const request = parseGitRepositoryWorkspaceRequest(input);
    const registry = await this.store.registrySnapshot();
    const binding = registry.workspaceBindings.find(
      (item) => item.id === request.workspaceId,
    );
    if (
      !binding ||
      binding.revision !== request.revision ||
      binding.projectId !== request.projectId ||
      !binding.enabled ||
      binding.userDisabled ||
      binding.status !== "ready" ||
      !["managed", "linked-folder", "git-worktree"].includes(
        binding.kind,
      ) ||
      !path.isAbsolute(binding.rootPath)
    ) {
      throw managedRuntimeWorkspaceError();
    }
    let canonicalRoot: string;
    let canonicalRepository: string;
    try {
      canonicalRoot = await realpath(binding.rootPath);
      canonicalRepository = await realpath(
        path.join(
          canonicalRoot,
          ...request.relativePath.split("/").filter(Boolean),
        ),
      );
      assertInside(canonicalRoot, canonicalRepository);
      if (!(await stat(canonicalRepository)).isDirectory()) {
        throw managedRuntimeWorkspaceError();
      }
      if (binding.kind === "managed") {
        const canonicalManagedRoot = await realpath(this.configuredRoot);
        assertInside(canonicalManagedRoot, canonicalRoot);
      }
    } catch {
      throw managedRuntimeWorkspaceError();
    }
    return new ManagedRuntimeWorkspaceClaim(
      MANAGED_RUNTIME_WORKSPACE_CLAIM_TOKEN,
      canonicalRepository,
    );
  }

  private async ensureManagedRoot() {
    await mkdir(this.configuredRoot, { recursive: true });
    const root = await realpath(this.configuredRoot);
    await Promise.all([mkdir(path.join(root, "projects"), { recursive: true }), mkdir(path.join(root, "cache"), { recursive: true }), mkdir(path.join(root, "trash"), { recursive: true })]);
    return root;
  }

  private async resolve(workspaceId: string, inputPath: string, expected?: "file" | "directory") {
    const binding = await this.binding(workspaceId);
    const relativePath = validateRelativePath(inputPath);
    let realRoot: string;
    let candidate: string;
    try {
      realRoot = await realpath(binding.rootPath);
      candidate = await realpath(path.join(realRoot, ...relativePath.split("/").filter(Boolean)));
    } catch {
      throw new StoreNotFoundError("Workspace resource", workspaceId);
    }
    assertInside(realRoot, candidate);
    const info = await stat(candidate);
    if (expected === "file" && !info.isFile()) throw new StoreValidationError("The requested workspace path is not a file.");
    if (expected === "directory" && !info.isDirectory()) throw new StoreValidationError("The requested workspace path is not a directory.");
    return { binding, realRoot, candidate, relativePath };
  }

  private async binding(workspaceId: string) {
    const registry = await this.store.registrySnapshot();
    const binding = registry.workspaceBindings.find((item) => item.id === workspaceId && item.enabled);
    if (!binding) throw new StoreNotFoundError("Workspace", workspaceId);
    if (binding.access !== "read" && binding.access !== "write") throw new WorkspaceHttpError(403, "Workspace read access is not allowed.");
    return binding;
  }
}

export function createWorkspaceBackend(store: AriJsonStore, options: { workspaceRoot?: string } = {}) {
  return new LocalWorkspaceBackend(store, options);
}

export function validateRelativePath(value: string) {
  const normalized = value.trim();
  if (!normalized) return "";
  if (normalized.includes("\0") || normalized.includes("\\") || normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || normalized.includes(":")) {
    throw new StoreValidationError("Workspace paths must be safe relative paths.");
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    const stem = segment.split(".")[0]?.toLocaleUpperCase();
    if (!segment || segment === "." || segment === ".." || segment.endsWith(".") || segment.endsWith(" ") || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
      throw new StoreValidationError("Workspace paths contain a forbidden segment.");
    }
  }
  return segments.join("/");
}

export function toPublicWorkspaceBinding(binding: WorkspaceBinding): PublicWorkspaceBinding {
  return {
    id: binding.id,
    projectId: binding.projectId,
    displayName: binding.displayName,
    kind: binding.kind,
    access: binding.access,
    status: binding.status,
    enabled: binding.enabled && !binding.userDisabled,
    managedBy: binding.managedBy,
    revision: binding.revision,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

async function validateLinkedRoot(value?: string) {
  const input = value?.trim();
  if (!input || input.includes("\0") || /^(?:\\\\|\/\/|\\\\\?\\|\\\\\.\\)/.test(input)) {
    throw new StoreValidationError("A local absolute folder path is required; UNC and device paths are not allowed.");
  }
  if (!path.isAbsolute(input)) throw new StoreValidationError("The linked folder must be an absolute local path.");
  const withoutDrive = /^[a-z]:/i.test(input) ? input.slice(2) : input;
  if (withoutDrive.includes(":")) throw new StoreValidationError("Alternate data stream paths are not allowed.");
  let canonical: string;
  try {
    canonical = await realpath(input);
  } catch {
    throw new StoreNotFoundError("Linked folder", "selected path");
  }
  let info;
  try {
    info = await stat(canonical);
  } catch {
    throw new StoreNotFoundError("Linked folder", "selected path");
  }
  if (!info.isDirectory()) throw new StoreValidationError("The linked path must be a folder.");
  return canonical;
}

function assertInside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  if (relative === "") return;
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new WorkspaceHttpError(403, "The requested workspace path is outside the allowed root.");
  }
}

function parseManagedRuntimeWorkspaceRequest(
  value: unknown,
): ManagedRuntimeWorkspaceRequest {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !==
      MANAGED_RUNTIME_WORKSPACE_INPUT_KEYS.size ||
    Object.keys(value).some(
      (key) => !MANAGED_RUNTIME_WORKSPACE_INPUT_KEYS.has(key),
    )
  ) {
    throw managedRuntimeWorkspaceError();
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.workspaceId !== "string" ||
    !RUNTIME_WORKSPACE_IDENTIFIER.test(candidate.workspaceId) ||
    typeof candidate.projectId !== "string" ||
    !RUNTIME_WORKSPACE_IDENTIFIER.test(candidate.projectId) ||
    typeof candidate.revision !== "number" ||
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 1
  ) {
    throw managedRuntimeWorkspaceError();
  }
  return {
    workspaceId: candidate.workspaceId,
    revision: candidate.revision,
    projectId: candidate.projectId,
  };
}

function parseGitRepositoryWorkspaceRequest(
  value: unknown,
): GitRepositoryWorkspaceRequest {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !==
      GIT_REPOSITORY_WORKSPACE_INPUT_KEYS.size ||
    Object.keys(value).some(
      (key) => !GIT_REPOSITORY_WORKSPACE_INPUT_KEYS.has(key),
    )
  ) {
    throw managedRuntimeWorkspaceError();
  }
  const candidate = value as Record<string, unknown>;
  const request = parseManagedRuntimeWorkspaceRequest({
    workspaceId: candidate.workspaceId,
    revision: candidate.revision,
    projectId: candidate.projectId,
  });
  if (typeof candidate.relativePath !== "string") {
    throw managedRuntimeWorkspaceError();
  }
  try {
    return {
      ...request,
      relativePath: validateRelativePath(candidate.relativePath),
    };
  } catch {
    throw managedRuntimeWorkspaceError();
  }
}

function runtimePathComparisonKey(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32"
    ? normalized.toLocaleLowerCase("en-US")
    : normalized;
}

function managedRuntimeWorkspaceError(): StoreConflictError {
  return new StoreConflictError(
    "The managed Runtime workspace binding could not be authorized.",
  );
}

function joinRelative(parent: string, name: string) {
  return parent ? `${parent}/${name}` : name;
}

function classifyFile(name: string): { mime: string; previewKind: PreviewKind } {
  const extension = path.extname(name).toLocaleLowerCase();
  if (extension === ".md" || extension === ".markdown") return { mime: "text/markdown; charset=utf-8", previewKind: "markdown" };
  if (extension === ".json") return { mime: "application/json; charset=utf-8", previewKind: "json" };
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(extension)) return { mime: extension === ".png" ? "image/png" : extension === ".gif" ? "image/gif" : extension === ".webp" ? "image/webp" : "image/jpeg", previewKind: "image" };
  if (extension === ".pdf") return { mime: "application/pdf", previewKind: "pdf" };
  if ([".txt", ".log", ".csv", ".tsv", ".js", ".jsx", ".ts", ".tsx", ".css", ".scss", ".html", ".xml", ".yaml", ".yml", ".toml", ".ini", ".py", ".ps1", ".sh", ".sql", ".java", ".cs", ".c", ".h", ".cpp", ".go", ".rs"].includes(extension)) return { mime: "text/plain; charset=utf-8", previewKind: "text" };
  return { mime: "application/octet-stream", previewKind: "unsupported" };
}

function enforceSize(size: number, limit: number) {
  if (size > limit) throw new WorkspaceHttpError(413, "This file is too large to preview.");
}

function decodeUtf8(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new WorkspaceHttpError(415, "This text file is not valid UTF-8.");
  }
}

function assertBinarySignature(mime: string, bytes: Uint8Array) {
  const ascii = (start: number, end: number) => new TextDecoder("ascii").decode(bytes.slice(start, end));
  const valid =
    (mime === "application/pdf" && ascii(0, 5) === "%PDF-") ||
    (mime === "image/png" && bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG") ||
    (mime === "image/jpeg" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (mime === "image/gif" && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) ||
    (mime === "image/webp" && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP");
  if (!valid) throw new WorkspaceHttpError(415, "The file signature does not match an allowed preview type.");
}
