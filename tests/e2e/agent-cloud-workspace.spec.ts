import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

test("workspace APIs expose a read-only linked tree while blocking root escapes", async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Workspace mutation runs once in the isolated E2E store.");
  const linked = await mkdtemp(path.join(os.tmpdir(), "ari-e2e-linked-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "ari-e2e-outside-"));
  try {
    await mkdir(path.join(linked, "docs"));
    await writeFile(path.join(linked, "docs", "readme.md"), "# E2E\nworkspace-search-marker", "utf8");
    await writeFile(path.join(linked, "data.json"), JSON.stringify({ source: "workspace" }), "utf8");
    await writeFile(path.join(linked, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    await writeFile(path.join(linked, "sample.pdf"), "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF", "ascii");
    await writeFile(path.join(linked, "artifact.bin"), Uint8Array.from([1, 2, 3, 4]));
    await writeFile(path.join(outside, "secret.txt"), "outside-root-canary", "utf8");
    let hasEscapeLink = true;
    try {
      await symlink(outside, path.join(linked, "escape"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      hasEscapeLink = false;
    }

    const projectResponse = await request.post("/api/projects", { data: { name: `Workspace E2E ${Date.now()}` } });
    expect(projectResponse.ok()).toBeTruthy();
    const project = (await projectResponse.json()).project;
    const bindingResponse = await request.post(`/api/projects/${project.id}/workspace-bindings`, {
      data: { kind: "linked-folder", linkedRoot: linked },
    });
    expect(bindingResponse.status()).toBe(201);
    const binding = (await bindingResponse.json()).workspace;
    expect(binding.access).toBe("read");
    expect(binding).not.toHaveProperty("rootPath");

    const listText = await (await request.get(`/api/workspaces?projectId=${project.id}`)).text();
    expect(listText).not.toContain(linked);
    const treeResponse = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/tree?path=`);
    expect(treeResponse.ok()).toBeTruthy();
    const tree = await treeResponse.json();
    expect(tree.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "docs", type: "directory" }),
      expect.objectContaining({ name: "data.json", previewKind: "json" }),
    ]));
    expect(tree.entries).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "escape" })]));

    const contentResponse = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/content?path=docs%2Freadme.md`);
    expect(contentResponse.ok()).toBeTruthy();
    expect((await contentResponse.json()).content).toContain("workspace-search-marker");
    const searchResponse = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/search?q=workspace-search-marker&path=`);
    expect(searchResponse.ok()).toBeTruthy();
    expect((await searchResponse.json()).results).toEqual([
      expect.objectContaining({ path: "docs/readme.md" }),
    ]);
    const imagePreview = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/preview?path=pixel.png`);
    expect(imagePreview.ok()).toBeTruthy();
    expect(imagePreview.headers()["content-type"]).toContain("image/png");
    const pdfPreview = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/preview?path=sample.pdf`);
    expect(pdfPreview.ok()).toBeTruthy();
    expect(pdfPreview.headers()["content-type"]).toContain("application/pdf");
    const download = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/download?path=artifact.bin`);
    expect(download.ok()).toBeTruthy();
    expect(download.headers()["content-disposition"]).toContain("attachment");
    expect(await download.body()).toEqual(Buffer.from([1, 2, 3, 4]));

    for (const attack of ["..%2Fsecret.txt", "C%3A%2Fsecret.txt", "file.txt%3Astream", "CON", "%2F%2Fserver%2Fshare"]) {
      const response = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/content?path=${attack}`);
      expect([400, 403, 404]).toContain(response.status());
      expect(await response.text()).not.toContain("outside-root-canary");
    }
    if (hasEscapeLink) {
      const escape = await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/files/content?path=escape%2Fsecret.txt`);
      expect(escape.status()).toBe(403);
      expect(await escape.text()).not.toContain("outside-root-canary");
    }
  } finally {
    await Promise.all([rm(linked, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
  }
});

test("managed workspace bootstrap uses server-owned categories", async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Workspace mutation runs once in the isolated E2E store.");
  const projectResponse = await request.post("/api/projects", { data: { name: `Managed workspace E2E ${Date.now()}` } });
  const project = (await projectResponse.json()).project;
  const bindingResponse = await request.post(`/api/projects/${project.id}/workspace-bindings`, { data: { kind: "managed" } });
  expect(bindingResponse.status()).toBe(201);
  const binding = (await bindingResponse.json()).workspace;
  const tree = await (await request.get(`/api/workspaces/${encodeURIComponent(binding.id)}/tree?path=`)).json();
  expect(tree.entries.map((entry: { name: string }) => entry.name)).toEqual(["artifacts", "files", "runs", "worktrees"]);
});
