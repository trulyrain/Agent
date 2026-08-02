import { createHash, randomUUID } from "node:crypto";

import { PlaywrightManagedBrowserAdapter } from "../.ari-build/agent-host/browser/playwright-managed-browser-adapter.js";

const origin = process.env.ARI_MANAGED_BROWSER_CANARY_ORIGIN?.trim() || "https://example.com";
const parsed = new URL(origin);
if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.pathname !== "/") {
  throw new Error("ARI_MANAGED_BROWSER_CANARY_ORIGIN must be an exact HTTPS origin.");
}

const sessionId = `browser-canary:${randomUUID()}`;
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 45_000);
const adapter = new PlaywrightManagedBrowserAdapter();
let screenshot;
let safeDom;
try {
  await adapter.open({ sessionId, allowedOrigins: [origin], signal: controller.signal });
  const navigated = await adapter.navigate({ sessionId, tabId: "tab:canary", url: `${origin}/`, signal: controller.signal });
  screenshot = await adapter.capture({ sessionId, tabId: "tab:canary", kind: "screenshot", signal: controller.signal });
  safeDom = await adapter.capture({ sessionId, tabId: "tab:canary", kind: "safe-dom", signal: controller.signal });
  const result = {
    schemaVersion: 1,
    isolatedContext: true,
    exactHttpsOrigin: true,
    navigationCompleted: navigated.title.length > 0,
    screenshot: { byteCount: screenshot.bytes.byteLength, sha256: createHash("sha256").update(screenshot.bytes).digest("hex") },
    safeDom: { byteCount: safeDom.bytes.byteLength, sha256: createHash("sha256").update(safeDom.bytes).digest("hex") },
    productionAdapterReady: screenshot.bytes.byteLength > 0 && safeDom.bytes.byteLength > 0,
    toolProviderCalls: 0,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  clearTimeout(timeout);
  if (screenshot) Buffer.from(screenshot.bytes).fill(0);
  if (safeDom) Buffer.from(safeDom.bytes).fill(0);
  await adapter.close({ sessionId }).catch(() => undefined);
  await adapter.shutdown().catch(() => undefined);
}
