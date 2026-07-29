import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config";

describe("standalone output tracing", () => {
  it("excludes private runtime roots without removing required standalone chunks", () => {
    expect(nextConfig.output).toBe("standalone");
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
