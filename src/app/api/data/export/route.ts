import { NextResponse } from "next/server";
import { z } from "zod";

import { renderExportMarkdown } from "@/server/data-transfer";
import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  scope: z.enum(["project", "thread"]),
  id: z.string().trim().min(1).max(120),
  format: z.enum(["json", "markdown"]).default("json"),
});

export async function GET(request: Request) {
  try {
    await ariRuntime.initialize();
    const url = new URL(request.url);
    const input = querySchema.parse({
      scope: url.searchParams.get("scope"),
      id: url.searchParams.get("id"),
      format: url.searchParams.get("format") ?? undefined,
    });
    const bundle =
      input.scope === "project"
        ? await ariRuntime.store.exportProject(input.id)
        : await ariRuntime.store.exportThread(input.id);
    if (input.format === "markdown") {
      return new NextResponse(renderExportMarkdown(bundle), {
        headers: {
          "cache-control": "no-store",
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename=ari-${input.scope}-export.md`,
        },
      });
    }
    return NextResponse.json({ bundle }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
