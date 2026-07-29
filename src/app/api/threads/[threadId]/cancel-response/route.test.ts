import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  cancelChatResponse: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    cancelChatResponse: runtimeMocks.cancelChatResponse,
  },
}));

import { POST } from "./route";

const headers = {
  host: "127.0.0.1:3100",
  origin: "http://127.0.0.1:3100",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

describe("Chat response cancellation route", () => {
  beforeEach(() => {
    runtimeMocks.cancelChatResponse.mockReset();
  });

  it("forwards the response identity and returns an accepted cancellation", async () => {
    const responseId = crypto.randomUUID();
    runtimeMocks.cancelChatResponse.mockResolvedValue({
      cancellationRequested: true,
      message: {
        id: "message-1",
        threadId: "thread-1",
        role: "assistant",
        content: "cancelled",
        status: "failed",
        metadata: {
          cancelled: true,
          workspaceDir: "C:\\server\\private",
        },
        runtimeChat: {
          promptHash: "must-not-leak",
        },
        credentialCanary: "must-not-leak",
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:01.000Z",
      },
    });

    const response = await POST(
      new Request(
        "http://127.0.0.1:3100/api/threads/thread-1/cancel-response",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ responseId }),
        },
      ),
      { params: Promise.resolve({ threadId: "thread-1" }) },
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtimeMocks.cancelChatResponse).toHaveBeenCalledWith("thread-1", responseId);
    const body = await response.json();
    expect(body).toMatchObject({
      cancellationRequested: true,
      message: {
        id: "message-1",
        metadata: { cancelled: true },
      },
    });
    expect(JSON.stringify(body)).not.toContain("private");
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
  });

  it("is idempotent when no active response remains", async () => {
    runtimeMocks.cancelChatResponse.mockResolvedValue({
      cancellationRequested: false,
    });
    const response = await POST(
      new Request(
        "http://127.0.0.1:3100/api/threads/thread-1/cancel-response",
        {
          method: "POST",
          headers,
          body: "{}",
        },
      ),
      { params: Promise.resolve({ threadId: "thread-1" }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancellationRequested: false });
  });

  it("rejects cross-origin cancellation before touching Runtime state", async () => {
    const response = await POST(
      new Request(
        "http://127.0.0.1:3100/api/threads/thread-1/cancel-response",
        {
          method: "POST",
          headers: {
            ...headers,
            origin: "https://attacker.example",
          },
          body: "{}",
        },
      ),
      { params: Promise.resolve({ threadId: "thread-1" }) },
    );

    expect(response.status).toBe(409);
    expect(runtimeMocks.cancelChatResponse).not.toHaveBeenCalled();
  });
});
