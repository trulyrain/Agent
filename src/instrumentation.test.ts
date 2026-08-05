import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  initialize: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: runtime,
}));

import { register } from "./instrumentation";

describe("Next instrumentation", () => {
  beforeEach(() => {
    runtime.initialize.mockReset();
    runtime.initialize.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("initializes AriRuntime during Node server startup", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await register();

    expect(runtime.initialize).toHaveBeenCalledTimes(1);
  });

  it("does not load the Node runtime from an Edge server", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");

    await register();

    expect(runtime.initialize).not.toHaveBeenCalled();
  });

  it("propagates startup initialization failures", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    runtime.initialize.mockRejectedValueOnce(new Error("startup failed"));

    await expect(register()).rejects.toThrow("startup failed");
  });
});
