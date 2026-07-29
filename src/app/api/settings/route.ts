import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { publicRegistry } from "@/server/registry/api";
import { secretStore } from "@/server/secrets/store";
import { LocalWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const settingsPatchSchema = z
  .object({
    theme: z.enum(["system", "light", "dark"]).optional(),
    language: z.enum(["ko-KR", "en-US"]).optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    accessibility: z
      .object({
        reducedMotion: z.boolean().optional(),
        highContrast: z.boolean().optional(),
        fontScale: z.enum(["normal", "large", "larger"]).optional(),
      })
      .strict()
      .optional(),
    routing: z
      .object({
        profile: z.enum(["auto", "local-first", "fast", "deep"]).optional(),
        localOnly: z.boolean().optional(),
      })
      .strict()
      .optional(),
    usage: z.object({ monthlyCostWarningUsd: z.number().finite().min(0).max(1_000_000) }).strict().partial().optional(),
    dataControls: z
      .object({ temporaryChatRetentionHours: z.number().int().min(0).max(24 * 365) })
      .strict()
      .partial()
      .optional(),
    localTools: z
      .object({ systemInfo: z.enum(["ask", "auto", "full", "deny"]).optional() })
      .strict()
      .optional(),
    modelSelection: z.object({ providerId: z.string().trim().min(1).max(160).optional(), model: z.string().trim().min(1).max(300).optional(), reasoningEffort: z.enum(["auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional() }).strict().optional(),
    ui: z.object({ lastActiveProjectId: z.string().uuid().optional() }).strict().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "변경할 설정 값을 입력하세요.");

export async function GET(request: Request) {
  try {
    await ariRuntime.initialize();
    const workspaceBackend = new LocalWorkspaceBackend(ariRuntime.store);
    const [
      settings,
      providers,
      registry,
      modelCatalog,
      defaultModelSelection,
      workspaces,
    ] = await Promise.all([
      ariRuntime.store.getSettings(),
      ariRuntime.providerStatuses(),
      publicRegistry(ariRuntime),
      ariRuntime.selectableModelCatalog(),
      ariRuntime.defaultModelSelection(),
      workspaceBackend.list(),
    ]);
    const requestHost = new URL(request.url).hostname.toLocaleLowerCase();
    const demoMode = ["1", "true", "yes", "on"].includes(
      (process.env.ARI_DEMO_MODE ?? "").trim().toLocaleLowerCase(),
    );
    return NextResponse.json(
      {
        settings,
        providers,
        registry,
        modelCatalog,
        defaultModelSelection,
        workspaces,
        diagnostics: {
          storage: {
            data: "Server-managed data directory",
            workspaces: "Server-managed workspace directory",
            schemaVersion: 3,
          },
          security: {
            loopbackOnly: ["127.0.0.1", "localhost", "::1", "[::1]"].includes(requestHost),
            browserCredentials: false,
            demoMode,
            credentialStore: {
              available: secretStore.available(),
              kind: secretStore.kind,
            },
          },
          app: { version: "0.1.0", persistence: "Local JSON · atomic replace" },
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    await ariRuntime.initialize();
    const input = settingsPatchSchema.parse(await request.json());
    if (input.timezone) {
      try {
        Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
      } catch {
        throw new z.ZodError([
          {
            code: "custom",
            path: ["timezone"],
            message: "유효한 IANA timezone을 입력하세요.",
          },
        ]);
      }
    }
    const current = await ariRuntime.store.getSettings();
    const clearModelSelection = input.modelSelection !== undefined &&
      Object.keys(input.modelSelection).length === 0;
    const modelSelection = clearModelSelection
      ? {}
      : { ...current.modelSelection, ...input.modelSelection };
    if (!clearModelSelection && input.modelSelection && modelSelection.providerId && modelSelection.model) {
      await ariRuntime.assertSelectableModel(modelSelection.providerId, modelSelection.model, modelSelection.reasoningEffort);
    }
    const settings = await ariRuntime.store.updateSettings(clearModelSelection
      ? {
          ...input,
          modelSelection: {
            providerId: undefined,
            model: undefined,
            reasoningEffort: undefined,
          },
        }
      : input);
    return NextResponse.json({ settings }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
