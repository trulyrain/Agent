import { z } from "zod";

import {
  forgeActionListResultSchema,
  type ForgeActionListResult,
} from "@/agent-host/forge/forge-host-protocol";
import { forgeWriteActionKindSchema } from "@/agent-host/forge/forge-write-contract";
import type { PublicRegistrySnapshot } from "./registry/public";

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const deploymentForgeHistorySchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: z.string().trim().min(1).max(200),
    actions: z.array(
      z.object({
        actionId: z.string().trim().min(1).max(200),
        actionKind: forgeWriteActionKindSchema,
        riskLevel: z.enum(["R2", "R3"]),
        state: z.enum([
          "reserved",
          "executing",
          "reconcile-required",
          "applied",
          "failed",
        ]),
        version: z.number().int().positive().safe(),
        forge: z.object({
          kind: z.enum(["github", "gitlab"]),
          displayName: z.string().trim().min(1).max(200),
        }).strict(),
        approval: z.object({ payloadHash: hashSchema }).strict(),
        receipt: z.object({
          hash: hashSchema,
          externalObjectId: z.string().min(1).max(500).optional(),
        }).strict().optional(),
        failureCode: z.string().min(1).max(200).optional(),
        createdAt: z.string().datetime({ offset: true }),
        updatedAt: z.string().datetime({ offset: true }),
        terminalAt: z.string().datetime({ offset: true }).optional(),
      }).strict(),
    ).max(100),
  })
  .strict();

export type DeploymentForgeHistory = z.infer<
  typeof deploymentForgeHistorySchema
>;
export type DeploymentForgeHistoryAction =
  DeploymentForgeHistory["actions"][number];

export function toDeploymentForgeHistory(
  raw: ForgeActionListResult,
  registry: PublicRegistrySnapshot,
): DeploymentForgeHistory {
  const result = forgeActionListResultSchema.parse(raw);
  return deploymentForgeHistorySchema.parse({
    schemaVersion: 1,
    runId: result.runId,
    actions: result.actions.map((action) => {
      const connection = registry.forgeConnections.find(
        (item) => item.id === action.connectionId,
      );
      return {
        actionId: action.actionId,
        actionKind: action.actionKind,
        riskLevel: action.riskLevel,
        state: action.state,
        version: action.version,
        forge: {
          kind: action.forgeKind,
          displayName: connection?.displayName ??
            (action.forgeKind === "github" ? "GitHub" : "GitLab"),
        },
        approval: { payloadHash: action.payloadHash },
        ...(action.externalReceiptHash
          ? {
              receipt: {
                hash: action.externalReceiptHash,
                ...(action.externalObjectId
                  ? { externalObjectId: action.externalObjectId }
                  : {}),
              },
            }
          : {}),
        ...(action.failureCode ? { failureCode: action.failureCode } : {}),
        createdAt: action.createdAt,
        updatedAt: action.updatedAt,
        ...(action.terminalAt ? { terminalAt: action.terminalAt } : {}),
      };
    }),
  });
}
