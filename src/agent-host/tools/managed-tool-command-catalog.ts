import { z } from "zod";

const id = z.string().trim().min(2).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const hash = z.string().length(64).regex(/^[a-f0-9]{64}$/u);

export const managedToolCommandSchema = z.object({
  commandRef: z.string().regex(/^server-command:mcp:[a-z0-9][a-z0-9:-]{0,159}$/u),
  bundleId: id,
  bundleManifestHash: hash,
  protocolVersion: z.literal("2025-06-18"),
  enabled: z.boolean(),
}).strict();

export const managedToolCommandCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  catalogId: id,
  revision: z.number().int().positive().safe(),
  commands: z.array(managedToolCommandSchema).max(100),
  updatedAt: z.string().datetime(),
}).strict().superRefine((value, context) => {
  const references = new Set<string>();
  const bundles = new Set<string>();
  value.commands.forEach((command, index) => {
    if (references.has(command.commandRef)) context.addIssue({ code: "custom", path: ["commands", index, "commandRef"], message: "Command references must be unique." });
    if (bundles.has(command.bundleId)) context.addIssue({ code: "custom", path: ["commands", index, "bundleId"], message: "Bundle identifiers must be unique." });
    references.add(command.commandRef);
    bundles.add(command.bundleId);
  });
});

export type ManagedToolCommand = z.infer<typeof managedToolCommandSchema>;
export type ManagedToolCommandCatalogSnapshot = z.infer<typeof managedToolCommandCatalogSchema>;

export class ManagedToolCommandCatalog {
  readonly snapshot: ManagedToolCommandCatalogSnapshot;

  constructor(snapshot: unknown) {
    const parsed = managedToolCommandCatalogSchema.parse(snapshot);
    parsed.commands.forEach((command) => Object.freeze(command));
    Object.freeze(parsed.commands);
    this.snapshot = Object.freeze(parsed);
  }

  resolve(commandRef: string): ManagedToolCommand | undefined {
    const command = this.snapshot.commands.find((candidate) => candidate.commandRef === commandRef && candidate.enabled);
    return command ? Object.freeze({ ...command }) : undefined;
  }
}
