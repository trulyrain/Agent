import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function createProjectWithWorkspace(request: APIRequestContext, name: string, folder: string) {
  const projectResponse = await request.post("/api/projects", { data: { name } });
  expect(projectResponse.ok()).toBeTruthy();
  const project = (await projectResponse.json()).project as { id: string; name: string };
  const binding = await request.post(`/api/projects/${project.id}/workspace-bindings`, { data: { kind: "linked-folder", linkedRoot: folder } });
  expect(binding.status()).toBe(201);
  return project;
}

async function selectProject(page: Page, name: string) {
  await page.locator(".project-picker").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

test("file preview tabs open, reorder, close and restore without crossing projects", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Persistent preview-tab mutation runs once on desktop.");
  const folderA = await mkdtemp(path.join(os.tmpdir(), "ari-files-a-"));
  const folderB = await mkdtemp(path.join(os.tmpdir(), "ari-files-b-"));
  try {
    await writeFile(path.join(folderA, "brief.md"), "# Brief\nProject A content", "utf8");
    await writeFile(path.join(folderA, "config.json"), JSON.stringify({ project: "A", enabled: true }), "utf8");
    await writeFile(path.join(folderB, "other.md"), "# Other\nProject B content", "utf8");
    const marker = Date.now();
    const projectA = await createProjectWithWorkspace(request, `Files A ${marker}`, folderA);
    const projectB = await createProjectWithWorkspace(request, `Files B ${marker}`, folderB);

    await page.goto("/");
    await selectProject(page, projectA.name);
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(page.getByRole("tree", { name: /파일 트리/ })).toBeVisible();
    await page.getByRole("treeitem", { name: /brief.md/ }).click();
    await expect(page.getByRole("button", { name: "brief.md", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Brief" })).toBeVisible();
    await page.getByRole("treeitem", { name: /config.json/ }).click();
    await expect(page.getByRole("button", { name: "config.json", exact: true })).toBeVisible();
    await expect(page.getByText("project:", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "config.json", exact: true }).dragTo(page.getByRole("button", { name: "brief.md", exact: true }));
    await expect(page.locator(".preview-tab").first()).toContainText("config.json");
    await page.reload();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(page.getByRole("button", { name: "brief.md", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "config.json", exact: true })).toBeVisible();

    await selectProject(page, projectB.name);
    await expect(page.getByRole("button", { name: "brief.md", exact: true })).toHaveCount(0);
    await page.getByRole("treeitem", { name: /other.md/ }).click();
    await expect(page.getByRole("button", { name: "other.md", exact: true })).toBeVisible();

    await selectProject(page, projectA.name);
    await expect(page.getByRole("button", { name: "brief.md", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "config.json 탭 닫기" }).click();
    await selectProject(page, projectB.name);
    await selectProject(page, projectA.name);
    await expect(page.getByRole("button", { name: "config.json", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "brief.md", exact: true })).toBeVisible();
  } finally {
    await Promise.all([rm(folderA, { recursive: true, force: true }), rm(folderB, { recursive: true, force: true })]);
  }
});

test("project settings connects a server folder without returning its absolute path", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Project workspace settings mutation runs once on desktop.");
  const folder = await mkdtemp(path.join(os.tmpdir(), "ari-project-settings-"));
  try {
    await writeFile(path.join(folder, "settings-file.md"), "# Connected from settings", "utf8");
    const name = `Workspace settings ${Date.now()}`;
    const projectResponse = await request.post("/api/projects", { data: { name } });
    const project = (await projectResponse.json()).project as { id: string; name: string };
    await page.goto("/");
    await selectProject(page, project.name);
    const row = page.locator(".project-row").filter({ has: page.getByRole("button", { name: project.name, exact: true }) });
    await row.hover();
    await row.getByRole("button", { name: `${project.name} 프로젝트 메뉴` }).click();
    await page.getByRole("menuitem", { name: "프로젝트 설정" }).click();
    const dialog = page.getByRole("dialog", { name: "프로젝트 설정" });
    await dialog.getByLabel("서버 PC의 로컬 폴더").fill(folder);
    await dialog.getByRole("button", { name: "읽기 전용으로 연결" }).click();
    await expect(dialog.getByRole("status")).toContainText("Workspace 연결을 저장했습니다");
    expect(await dialog.innerText()).not.toContain(folder);
    await dialog.getByRole("button", { name: "취소" }).click();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(page.getByRole("treeitem", { name: /settings-file.md/ })).toBeVisible();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("Files keeps managed artifacts and linked source as separate selectable workspaces", async ({ page, request }, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "Dual workspace mutation runs once on desktop.",
  );
  const sourceFolder = await mkdtemp(
    path.join(os.tmpdir(), "ari-dual-workspace-source-"),
  );
  try {
    await writeFile(
      path.join(sourceFolder, "source-only.md"),
      "# Linked source",
      "utf8",
    );
    const projectResponse = await request.post("/api/projects", {
      data: { name: `Dual workspace ${Date.now()}` },
    });
    const project = (await projectResponse.json()).project as {
      id: string;
      name: string;
    };
    const managedResponse = await request.post(
      `/api/projects/${project.id}/workspace-bindings`,
      { data: { kind: "managed" } },
    );
    expect(managedResponse.status()).toBe(201);
    const linkedResponse = await request.post(
      `/api/projects/${project.id}/workspace-bindings`,
      {
        data: {
          kind: "linked-folder",
          linkedRoot: sourceFolder,
        },
      },
    );
    expect(linkedResponse.status()).toBe(201);

    const workspaces = await (
      await request.get(`/api/workspaces?projectId=${project.id}`)
    ).json() as {
      workspaces: Array<{ kind: string; access: string }>;
    };
    expect(workspaces.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "managed", access: "write" }),
        expect.objectContaining({
          kind: "linked-folder",
          access: "read",
        }),
      ]),
    );

    await page.goto("/");
    await selectProject(page, project.name);
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const selector = page.getByLabel("표시할 workspace");
    await expect(selector).toBeVisible();
    await expect(selector).toHaveValue(/^workspace:/);
    await expect(
      page.getByRole("treeitem", { name: /worktrees/ }),
    ).toBeVisible();

    const linkedOptionValue = await selector
      .locator("option")
      .filter({ hasText: "Linked · 소스" })
      .getAttribute("value");
    expect(linkedOptionValue).toBeTruthy();
    await selector.selectOption(linkedOptionValue!);
    await expect(
      page.getByRole("treeitem", { name: /source-only.md/ }),
    ).toBeVisible();
    await page.getByRole("treeitem", { name: /source-only.md/ }).click();
    await expect(
      page.getByRole("heading", { name: "Linked source" }),
    ).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "source-only.md", exact: true }),
    ).toBeVisible();
  } finally {
    await rm(sourceFolder, { recursive: true, force: true });
  }
});

test("file panel remains within the viewport and has no serious accessibility violations", async ({ page, request }, testInfo) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "ari-files-responsive-"));
  try {
    await writeFile(path.join(folder, "accessible.md"), "# Accessible preview", "utf8");
    const project = await createProjectWithWorkspace(request, `Files responsive ${testInfo.project.name} ${Date.now()}`, folder);
    await page.goto("/");
    await selectProject(page, project.name);
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const inspector = page.locator(".inspector");
    await expect(inspector).toBeVisible();
    await page.waitForTimeout(300);
    const bounds = await inspector.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
    expect(bounds!.height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) + 1);
    await page.getByRole("treeitem", { name: /accessible.md/ }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "accessible.md", exact: true })).toBeVisible();
    const results = await new AxeBuilder({ page }).include(".inspector").analyze();
    expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
