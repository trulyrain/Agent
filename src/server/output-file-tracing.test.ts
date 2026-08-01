import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config";

describe("custom production server output tracing", () => {
  it("keeps custom-server output while excluding private runtime roots", () => {
    expect(nextConfig.output).toBeUndefined();
    const excludes = nextConfig.outputFileTracingExcludes?.["/*"] ?? [];
    expect(excludes).not.toContain("./*");
    expect(excludes).toEqual(
      expect.arrayContaining([
        "./.env*",
        "./*.md",
        "./*.json",
        "./*.mjs",
        "./*.ts",
        "./data/**/*",
        "./storage/**/*",
        "./scripts/**/*",
        "./tests/**/*",
      ]),
    );
  });
});
