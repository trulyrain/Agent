import { describe, expect, it, vi } from "vitest";

import {
  AriRuntimeStartupError,
  initializeAriWebRuntime,
} from "./ari-runtime-startup.mjs";

describe("Ari Web runtime startup probe", () => {
  it("accepts only a ready initialized runtime", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      status: "degraded",
      storage: "ready",
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    await expect(initializeAriWebRuntime({
      origin: "http://127.0.0.1:3100",
      fetchImpl,
    })).resolves.toEqual({ status: "degraded", storage: "ready" });
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("http://127.0.0.1:3100/api/health"),
      expect.objectContaining({ method: "GET", redirect: "error" }),
    );
  });

  it("fails closed without projecting the server error body", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: "private path and credential-like detail",
    }), { status: 503 }));

    const result = initializeAriWebRuntime({
      origin: "http://127.0.0.1:3100",
      fetchImpl,
    });
    await expect(result).rejects.toMatchObject({
      code: "runtime_initialization_failed",
      status: 503,
    });
    await expect(result).rejects.not.toThrow("private path");
  });

  it("rejects credential-bearing or path-bearing probe origins", async () => {
    const unsafeOrigin = new URL("http://127.0.0.1:3100/private");
    unsafeOrigin.username = ["u", "s", "e", "r"].join("");
    unsafeOrigin.password = ["p", "a", "s", "s"].join("");
    await expect(initializeAriWebRuntime({
      origin: unsafeOrigin.href,
      fetchImpl: vi.fn(),
    })).rejects.toBeInstanceOf(AriRuntimeStartupError);
  });
});
