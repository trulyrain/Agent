import os from "node:os";
import path from "node:path";

import { defineConfig } from "@playwright/test";

const host = "127.0.0.1";
const port = Number(process.env.ARI_E2E_PORT ?? "3107");
const baseURL = `http://${host}:${port}`;
const isolatedDataDir = path.join(os.tmpdir(), `ari-playwright-${process.pid}`);

export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: ".playwright/test-results",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: {
    timeout: 20_000,
  },
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  webServer: {
    command: `npm run build && npm run start -- -p ${port}`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      ARI_DATA_DIR: isolatedDataDir,
      ARI_WORKSPACE_ROOT: path.join(isolatedDataDir, "workspaces"),
      ARI_DEFAULT_PROJECT_NAME: "E2E workspace",
      ARI_MAX_PARALLEL_AGENTS: "2",
      ARI_DEMO_MODE: "true",
      LOCAL_LLM_ENABLED: "false",
      CODEX_WORKER_ENABLED: "false",
      LOCAL_LLM_API_KEY: "",
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "",
    },
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { browserName: "chromium", viewport: { width: 1440, height: 900 } },
    },
    {
      name: "tablet-chromium",
      use: { browserName: "chromium", viewport: { width: 768, height: 1024 } },
    },
    {
      name: "mobile-chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 360, height: 800 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
