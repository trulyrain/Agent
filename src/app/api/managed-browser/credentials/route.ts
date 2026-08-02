import { NextResponse } from "next/server";
import { z } from "zod";

import { managedBrowserCredentialEnvelopeSchema, managedBrowserCredentialReference } from "@/agent-host/browser/managed-browser-credential";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  packageDigestSha256: z.string().length(64).regex(/^[a-f0-9]{64}$/u),
  origin: z.string().url().max(2_048),
  cookieName: z.string().min(1).max(128),
  credential: z.string().min(1).max(4_096),
}).strict();
const deleteSchema = bodySchema.omit({ cookieName: true, credential: true });

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const url = new URL(request.url);
    const input = deleteSchema.parse({
      packageDigestSha256: url.searchParams.get("packageDigestSha256"),
      origin: url.searchParams.get("origin"),
    });
    const configured = await secretStore.has(
      managedBrowserCredentialReference(input.packageDigestSha256, input.origin),
    );
    return NextResponse.json({ configured }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

export async function PUT(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    if (!secretStore.available()) throw new Error("이 서버에서는 OS 계정 기반 자격 증명 저장소를 사용할 수 없습니다.");
    const input = bodySchema.parse(await request.json());
    const envelope = managedBrowserCredentialEnvelopeSchema.parse({
      schemaVersion: 1, kind: "cookie", origin: input.origin,
      name: input.cookieName, value: input.credential,
    });
    await secretStore.set(
      managedBrowserCredentialReference(input.packageDigestSha256, envelope.origin),
      JSON.stringify(envelope),
    );
    return NextResponse.json({ configured: true }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = deleteSchema.parse(await request.json());
    await secretStore.delete(managedBrowserCredentialReference(input.packageDigestSha256, input.origin));
    return NextResponse.json({ configured: false }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
