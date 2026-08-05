import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  previewAssistantSchedule: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/agent-host/client")>(),
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: runtime.initialize },
}));

import { AgentHostClientError } from "@/server/agent-host/client";

import { POST } from "./route";

describe("AC-10F-S3 assistant Schedule trigger preview route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.previewAssistantSchedule.mockResolvedValue({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T00:00:00.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
      privateHostField: "must-not-cross-the-Web-boundary",
    });
  });

  it("previews a Host-evaluated trigger and exposes only the public projection", async () => {
    const response = await POST(jsonRequest("/api/assistant/schedules/preview", {
      trigger: dailyTrigger(),
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).toHaveBeenCalledOnce();
    expect(host.previewAssistantSchedule).toHaveBeenCalledWith({
      trigger: dailyTrigger(),
    });
    expect(await response.json()).toEqual({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T00:00:00.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
    });
  });

  it("omits nextRunAt when the Host reports no future occurrence", async () => {
    host.previewAssistantSchedule.mockResolvedValueOnce({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T00:00:00.000Z",
    });
    const response = await POST(jsonRequest("/api/assistant/schedules/preview", {
      trigger: { kind: "once", at: "2026-08-04T00:00:00.000Z" },
    }));

    expect(await response.json()).toEqual({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T00:00:00.000Z",
    });
  });

  it("rejects cross-site requests before body access or runtime initialization", async () => {
    const request = new Request(
      "http://127.0.0.1:3100/api/assistant/schedules/preview",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ trigger: dailyTrigger() }),
      },
    );
    const body = request.body;
    const bodyAccess = vi.fn(() => body);
    Object.defineProperty(request, "body", { get: bodyAccess });

    const response = await POST(request);

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(bodyAccess).not.toHaveBeenCalled();
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.previewAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects every query parameter before reading the body or initializing", async () => {
    const request = jsonRequest(
      "/api/assistant/schedules/preview?after=2026-08-05T00%3A00%3A00.000Z",
      { trigger: dailyTrigger() },
    );
    const body = request.body;
    const bodyAccess = vi.fn(() => body);
    Object.defineProperty(request, "body", { get: bodyAccess });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(bodyAccess).not.toHaveBeenCalled();
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.previewAssistantSchedule).not.toHaveBeenCalled();
  });

  it("strictly rejects browser clock inputs and other unknown keys", async () => {
    for (const body of [
      { trigger: dailyTrigger(), now: "2026-08-05T00:00:00.000Z" },
      { trigger: { ...dailyTrigger(), after: "2026-08-05T00:00:00.000Z" } },
    ]) {
      const response = await POST(jsonRequest(
        "/api/assistant/schedules/preview",
        body,
      ));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.previewAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects unsupported content type, content encoding and invalid UTF-8", async () => {
    const endpoint =
      "http://127.0.0.1:3100/api/assistant/schedules/preview";
    const bodies: Array<Record<string, string>> = [
      { "content-type": "text/plain" },
      { "content-type": "application/json", "content-encoding": "identity" },
      { "content-type": "application/json; charset=iso-8859-1" },
    ];

    for (const bodyHeaders of bodies) {
      const response = await POST(new Request(endpoint, {
        method: "POST",
        headers: { ...sameOriginHeaders(), ...bodyHeaders },
        body: JSON.stringify({ trigger: dailyTrigger() }),
      }));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const invalidUtf8 = await POST(new Request(endpoint, {
      method: "POST",
      headers: {
        ...sameOriginHeaders(),
        "content-type": "application/json; charset=utf-8",
      },
      body: new Uint8Array([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]),
    }));
    expect(invalidUtf8.status).toBe(400);
    expect(invalidUtf8.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.previewAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects both declared and actually streamed bodies over 16 KiB", async () => {
    const endpoint =
      "http://127.0.0.1:3100/api/assistant/schedules/preview";
    const declared = await POST(new Request(endpoint, {
      method: "POST",
      headers: {
        ...sameOriginHeaders(),
        "content-type": "application/json",
        "content-length": String(16 * 1024 + 1),
      },
      body: JSON.stringify({ trigger: dailyTrigger() }),
    }));
    const streamed = await POST(new Request(endpoint, {
      method: "POST",
      headers: {
        ...sameOriginHeaders(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        trigger: dailyTrigger(),
        padding: "x".repeat(16 * 1024),
      }),
    }));

    for (const response of [declared, streamed]) {
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.previewAssistantSchedule).not.toHaveBeenCalled();
  });

  it("accepts an exactly 16 KiB valid JSON body", async () => {
    const compact = JSON.stringify({ trigger: dailyTrigger() });
    const body = `${compact}${" ".repeat(16 * 1024 - compact.length)}`;
    expect(new TextEncoder().encode(body)).toHaveLength(16 * 1024);

    const response = await POST(new Request(
      "http://127.0.0.1:3100/api/assistant/schedules/preview",
      {
        method: "POST",
        headers: {
          ...sameOriginHeaders(),
          "content-type": "application/json; charset=utf-8",
          "content-length": String(16 * 1024),
        },
        body,
      },
    ));

    expect(response.status).toBe(200);
    expect(host.previewAssistantSchedule).toHaveBeenCalledOnce();
  });

  it("maps Host unavailability to a fixed no-store 503", async () => {
    host.previewAssistantSchedule.mockRejectedValueOnce(
      new AgentHostClientError(
        "agent_host_unavailable",
        "Agent Host is unavailable.",
        503,
      ),
    );
    const response = await POST(jsonRequest("/api/assistant/schedules/preview", {
      trigger: dailyTrigger(),
    }));

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      code: "agent_host_unavailable",
    });
  });

  it("never forwards an untrusted Host error code", async () => {
    host.previewAssistantSchedule.mockRejectedValueOnce(
      new AgentHostClientError(
        "C:\\private\\credential",
        "Host failure",
        502,
      ),
    );
    const response = await POST(jsonRequest("/api/assistant/schedules/preview", {
      trigger: dailyTrigger(),
    }));

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "서버에서 다음 실행 시각을 확인하지 못했습니다.",
      code: "schedule_preview_failed",
    });
  });

  it("never exposes an initialization path in an unexpected error", async () => {
    runtime.initialize.mockRejectedValueOnce(
      new Error("Cannot open C:\\Users\\private\\ari.json"),
    );
    const response = await POST(jsonRequest("/api/assistant/schedules/preview", {
      trigger: dailyTrigger(),
    }));

    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "서버에서 다음 실행 시각을 확인하지 못했습니다.",
    });
  });
});

function jsonRequest(pathname: string, body: unknown) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method: "POST",
    headers: { ...sameOriginHeaders(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function sameOriginHeaders() {
  return {
    host: "127.0.0.1:3100",
    origin: "http://127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
  };
}

function dailyTrigger() {
  return {
    kind: "daily" as const,
    localTime: "09:00",
    timeZone: "Asia/Seoul",
    dstGapPolicy: "skip" as const,
    dstOverlapPolicy: "earlier" as const,
  };
}
