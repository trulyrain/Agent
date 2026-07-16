import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AriJsonStore, StoreConflictError, StoreValidationError } from "../store";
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
