import { describe, expect, it } from "vitest";

import { ProviderError } from "./providers";
import { NoEligibleProviderError } from "./router";
import { apiError } from "./http";

describe("provider API error mapping", () => {
  it("returns Settings guidance when no registered model is eligible", async () => {
    const response = apiError(new NoEligibleProviderError([]));
    const body = await response.json() as { error: string };

    expect(response.status).toBe(503);
    expect(body.error).toContain("설정");
    expect(body.error).not.toContain(".env.local");
  });

  it("maps retryable provider failures to service unavailable", async () => {
    const response = apiError(new ProviderError({
      provider: "provider:user:fixture",
      code: "network_error",
      message: "Temporary fixture failure",
      retryable: true,
    }));

    expect(response.status).toBe(503);
  });
});
