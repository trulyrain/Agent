import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  AriJsonStore,
  StoreConflictError,
  StoreValidationError,
  workspaceBindingIdForOperation,
} from "../store";
import { LocalWorkspaceBackend, WorkspaceHttpError, validateRelativePath } from "./backend";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(label: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `ari-${label}-`));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await temporaryDirectory("workspace-root");
  const data = await temporaryDirectory("workspace-data");
  const linked = await temporaryDirectory("workspace-linked");
  const store = new AriJsonStore({ dataDir: data, defaultProjectName: "Workspace test" });
  await store.initialize();
  const project = (await store.listProjects())[0]!;
  const backend = new LocalWorkspaceBackend(store, { workspaceRoot: root });
  return { root, data, linked, store, project, backend };
}

describe("LocalWorkspaceBackend", () => {
  it("bootstraps a managed workspace with stable project folders and redacted public metadata", async () => {
    const { backend, project } = await fixture();
    const binding = await backend.bindProject({ projectId: project.id, kind: "managed" });
    const workspaces = await backend.list(project.id);
    expect(workspaces).toEqual([binding]);
    expect(workspaces[0]).not.toHaveProperty("rootPath");
    expect((await backend.tree(binding.id, "")).entries.map((entry) => entry.name)).toEqual([
      "artifacts",
      "files",
      "runs",
      "worktrees",
    ]);
  });

  it("prepares a workspace without Store mutation and commits it with strict Project CAS", async () => {
    const { backend, project, store } = await fixture();
    const operationId = "11111111-1111-4111-8111-111111111111";
    const prepared = await backend.prepareProjectBinding({
      operationId,
      projectId: project.id,
      kind: "managed",
    });

    expect(await backend.list(project.id)).toEqual([]);
    expect(prepared.binding.id).toBe(
      workspaceBindingIdForOperation(operationId),
    );
    const committed = await backend.commitPreparedProjectBinding({
      operationId,
      expectedProjectUpdatedAt: project.updatedAt,
      prepared,
    });
    expect(committed).not.toHaveProperty("rootPath");
    expect(committed.id).toBe(prepared.binding.id);

    const replayPrepared = await backend.prepareProjectBinding({
      operationId,
      projectId: project.id,
      kind: "managed",
    });
    await expect(backend.commitPreparedProjectBinding({
      operationId,
      expectedProjectUpdatedAt: project.updatedAt,
      prepared: replayPrepared,
    })).resolves.toEqual(committed);

    const changed = await store.getProject(project.id);
    expect(changed?.updatedAt).not.toBe(project.updatedAt);
  });

  it("redacts a managed workspace filesystem failure", async () => {
    const { project, store } = await fixture();
    const parent = await temporaryDirectory("workspace-blocked-root");
    const blockedRoot = path.join(parent, "root-is-a-file");
    await writeFile(blockedRoot, "blocked", "utf8");
    const backend = new LocalWorkspaceBackend(store, {
      workspaceRoot: blockedRoot,
    });

    let failure: unknown;
    try {
      await backend.prepareProjectBinding({
        operationId: "22222222-2222-4222-8222-222222222222",
        projectId: project.id,
        kind: "managed",
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorkspaceHttpError);
    expect(failure).toMatchObject({
      status: 503,
      message: "The server workspace could not be prepared.",
    });
    expect(String(failure)).not.toContain(blockedRoot);
    expect(await backend.list(project.id)).toEqual([]);
  });

  it("recovers a committed operation binding without revalidating a missing linked folder", async () => {
    const { backend, linked, project } = await fixture();
    const operationId = "33333333-3333-4333-8333-333333333333";
    const prepared = await backend.prepareProjectBinding({
      operationId,
      projectId: project.id,
      kind: "linked-folder",
      linkedRoot: linked,
      replace: true,
    });
    await backend.commitPreparedProjectBinding({
      operationId,
      expectedProjectUpdatedAt: project.updatedAt,
      prepared,
    });
    await rm(linked, { recursive: true, force: true });

    await expect(backend.findPreparedProjectBinding({
      operationId,
      projectId: project.id,
      kind: "linked-folder",
      replace: true,
    })).resolves.toEqual({
      binding: prepared.binding,
      replace: true,
    });
  });

  it("resolves an exact managed Runtime binding through a one-shot private claim", async () => {
    const { backend, project, root } = await fixture();
    const binding = await backend.bindProject({
      projectId: project.id,
      kind: "managed",
    });
    const claim = await backend.resolveManagedRuntimeWorkspace({
      workspaceId: binding.id,
      revision: binding.revision,
      projectId: project.id,
    });
    const canonicalRoot = await realpath(
      path.join(root, "projects", project.id),
    );

    expect(JSON.stringify(claim)).not.toContain(canonicalRoot);
    expect(inspect(claim)).not.toContain(canonicalRoot);
    expect(JSON.stringify({ ...claim })).not.toContain(canonicalRoot);
    expect(claim.toJSON()).toEqual({
      kind: "managed-runtime-workspace-claim",
      available: true,
    });
    expect(claim.takeCanonicalRoot()).toBe(canonicalRoot);
    expect(claim.toJSON().available).toBe(false);
    expect(() => claim.takeCanonicalRoot()).toThrow(StoreConflictError);
  });

  it("resolves managed and linked Git repositories through redacted one-shot claims", async () => {
    const { backend, linked, project, root } = await fixture();
    const managed = await backend.bindProject({
      projectId: project.id,
      kind: "managed",
    });
    const managedRepository = path.join(
      root,
      "projects",
      project.id,
      "worktrees",
      "task-one",
    );
    await mkdir(managedRepository, { recursive: true });
    const managedClaim =
      await backend.resolveGitRepositoryWorkspace({
        workspaceId: managed.id,
        revision: managed.revision,
        projectId: project.id,
        relativePath: "worktrees/task-one",
      });
    const canonicalManagedRepository = await realpath(
      managedRepository,
    );

    expect(JSON.stringify(managedClaim)).not.toContain(
      canonicalManagedRepository,
    );
    expect(inspect(managedClaim)).not.toContain(
      canonicalManagedRepository,
    );
    expect(managedClaim.takeCanonicalRoot()).toBe(
      canonicalManagedRepository,
    );
    expect(() =>
      managedClaim.takeCanonicalRoot(),
    ).toThrow(StoreConflictError);

    const linkedRepository = path.join(linked, "repository");
    await mkdir(linkedRepository);
    const linkedBinding = await backend.bindProject({
      projectId: project.id,
      kind: "linked-folder",
      linkedRoot: linked,
    });
    expect(
      (await backend.list(project.id))
        .filter((binding) => binding.status === "ready")
        .map((binding) => binding.kind)
        .sort(),
    ).toEqual(["linked-folder", "managed"]);
    const linkedClaim =
      await backend.resolveGitRepositoryWorkspace({
        workspaceId: linkedBinding.id,
        revision: linkedBinding.revision,
        projectId: project.id,
        relativePath: "repository",
      });
    expect(linkedClaim.takeCanonicalRoot()).toBe(
      await realpath(linkedRepository),
    );
  });

  it("fails closed for Git repository identity drift, traversal and path escape", async () => {
    const { backend, linked, project } = await fixture();
    const repository = path.join(linked, "repository");
    await mkdir(repository);
    const binding = await backend.bindProject({
      projectId: project.id,
      kind: "linked-folder",
      linkedRoot: linked,
    });
    const request = {
      workspaceId: binding.id,
      revision: binding.revision,
      projectId: project.id,
      relativePath: "repository",
    };

    await expect(
      backend.resolveGitRepositoryWorkspace({
        ...request,
        revision: request.revision + 1,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      backend.resolveGitRepositoryWorkspace({
        ...request,
        projectId: "project-drift",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      backend.resolveGitRepositoryWorkspace({
        ...request,
        relativePath: "../repository",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      backend.resolveGitRepositoryWorkspace({
        ...request,
        rootPath: linked,
      } as never),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const outside = await temporaryDirectory(
      "git-repository-outside",
    );
    try {
      await symlink(
        outside,
        path.join(linked, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (process.platform === "win32") return;
      throw error;
    }
    await expect(
      backend.resolveGitRepositoryWorkspace({
        ...request,
        relativePath: "escape",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("rejects Runtime workspace revision, project and input-shape drift", async () => {
    const { backend, project } = await fixture();
    const binding = await backend.bindProject({
      projectId: project.id,
      kind: "managed",
    });

    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: binding.id,
        revision: binding.revision + 1,
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: binding.id,
        revision: binding.revision,
        projectId: "project-drift",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: binding.id,
        revision: binding.revision,
        projectId: project.id,
        rootPath: "must-not-be-accepted",
      } as never),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("fails closed for disabled, user-disabled and non-ready managed bindings", async () => {
    const cases = [
      { enabled: false },
      { userDisabled: true },
      { status: "unavailable" as const },
    ];
    for (const patch of cases) {
      const { backend, project, store } = await fixture();
      const binding = await backend.bindProject({
        projectId: project.id,
        kind: "managed",
      });
      await store.mutateRegistry((registry) => {
        const current = registry.workspaceBindings.find(
          (item) => item.id === binding.id,
        )!;
        Object.assign(current, patch);
      });

      await expect(
        backend.resolveManagedRuntimeWorkspace({
          workspaceId: binding.id,
          revision: binding.revision,
          projectId: project.id,
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
    }
  });

  it("rejects linked folders, git worktrees and managed roots outside the configured boundary", async () => {
    const { backend, linked, project, store } = await fixture();
    const linkedBinding = await backend.bindProject({
      projectId: project.id,
      kind: "linked-folder",
      linkedRoot: linked,
    });
    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: linkedBinding.id,
        revision: linkedBinding.revision,
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    await store.mutateRegistry((registry) => {
      const current = registry.workspaceBindings.find(
        (item) => item.id === linkedBinding.id,
      )!;
      current.kind = "git-worktree";
      current.managedBy = "system";
    });
    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: linkedBinding.id,
        revision: linkedBinding.revision,
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const managed = await backend.bindProject({
      projectId: project.id,
      kind: "managed",
      replace: true,
    });
    const outside = await temporaryDirectory("runtime-workspace-outside");
    await store.mutateRegistry((registry) => {
      const current = registry.workspaceBindings.find(
        (item) => item.id === managed.id,
      )!;
      current.rootPath = outside;
    });
    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: managed.id,
        revision: managed.revision,
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("revalidates that the canonical managed Runtime root is still a directory", async () => {
    const { backend, project, root } = await fixture();
    const binding = await backend.bindProject({
      projectId: project.id,
      kind: "managed",
    });
    const projectRoot = path.join(root, "projects", project.id);
    await rm(projectRoot, { recursive: true, force: true });
    await writeFile(projectRoot, "not a directory", "utf8");

    await expect(
      backend.resolveManagedRuntimeWorkspace({
        workspaceId: binding.id,
        revision: binding.revision,
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("reads only allowed UTF-8 content and supports bounded metadata, preview and search", async () => {
    const { backend, linked, project } = await fixture();
    await mkdir(path.join(linked, "docs"));
    await writeFile(path.join(linked, "docs", "guide.md"), "# Ari\nworkspace needle content", "utf8");
    await writeFile(path.join(linked, "data.json"), JSON.stringify({ ok: true }), "utf8");
    await writeFile(path.join(linked, "bad.txt"), Uint8Array.from([0xc3, 0x28]));
    await writeFile(path.join(linked, "fake.png"), "not a png", "utf8");
    await writeFile(path.join(linked, "large.txt"), "x".repeat(1024 * 1024 + 1), "utf8");
    const binding = await backend.bindProject({ projectId: project.id, kind: "linked-folder", linkedRoot: linked });

    const content = await backend.textContent(binding.id, "docs/guide.md");
    expect(content.content).toContain("workspace needle");
    expect(content.metadata.previewKind).toBe("markdown");
    expect(await backend.search(binding.id, "needle", "")).toEqual([
      expect.objectContaining({ path: "docs/guide.md", previewKind: "markdown" }),
    ]);
    await expect(backend.textContent(binding.id, "bad.txt")).rejects.toMatchObject({ status: 415 });
    await expect(backend.textContent(binding.id, "large.txt")).rejects.toMatchObject({ status: 413 });
    await expect(backend.preview(binding.id, "fake.png")).rejects.toMatchObject({ status: 415 });
  });

  it("rejects traversal, UNC, device, ADS and ambiguous relative paths", () => {
    for (const value of ["../secret.txt", "folder/../secret.txt", "C:/secret.txt", "//server/share", "folder\\secret.txt", "file.txt:stream", "CON", "folder./file.txt"]) {
      expect(() => validateRelativePath(value), value).toThrow(StoreValidationError);
    }
    expect(validateRelativePath("safe/folder/file.txt")).toBe("safe/folder/file.txt");
  });

  it("blocks a symlink or junction whose real target escapes the linked root", async () => {
    const { backend, linked, project } = await fixture();
    const outside = await temporaryDirectory("workspace-outside");
    await writeFile(path.join(outside, "secret.txt"), "outside", "utf8");
    try {
      await symlink(outside, path.join(linked, "escape"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (process.platform === "win32") return;
      throw error;
    }
    const binding = await backend.bindProject({ projectId: project.id, kind: "linked-folder", linkedRoot: linked });
    await expect(backend.textContent(binding.id, "escape/secret.txt")).rejects.toBeInstanceOf(WorkspaceHttpError);
    await expect(backend.textContent(binding.id, "escape/secret.txt")).rejects.toMatchObject({ status: 403 });
  });

  it("keeps linked folders read-only and rejects binding replacement during active Work", async () => {
    const { backend, linked, project, store } = await fixture();
    const first = await backend.bindProject({ projectId: project.id, kind: "linked-folder", linkedRoot: linked });
    expect(first.access).toBe("read");
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    await store.createRun({ projectId: project.id, threadId: thread.id, objective: "active work", status: "running" });
    await expect(backend.bindProject({ projectId: project.id, kind: "managed", replace: true })).rejects.toBeInstanceOf(StoreConflictError);
    expect((await backend.list(project.id))[0]?.id).toBe(first.id);
  });
});
