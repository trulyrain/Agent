import type { AriRuntime } from "../runtime";
import { toPublicRegistrySnapshot } from "./public";
import {
  agentCreateSchema,
  agentPatchSchema,
  modelCreateSchema,
  modelPatchSchema,
  providerCreateSchema,
  providerPatchSchema,
  RegistryService,
  runtimeCreateSchema,
  runtimePatchSchema,
  type RegistryCollectionName,
} from "./service";

export async function publicRegistry(runtime: AriRuntime) {
  const registry = await runtime.store.registrySnapshot();
  return toPublicRegistrySnapshot(registry);
}

export async function createRegistryRecord(
  runtime: AriRuntime,
  collection: RegistryCollectionName,
  value: unknown,
) {
  const service = new RegistryService(runtime.store);
  if (collection === "providers") await service.createProvider(providerCreateSchema.parse(value));
  else if (collection === "models") await service.createModel(modelCreateSchema.parse(value));
  else if (collection === "runtimes") await service.createRuntime(runtimeCreateSchema.parse(value));
  else await service.createAgent(agentCreateSchema.parse(value));
  if (collection === "providers" || collection === "models" || collection === "runtimes") await runtime.syncRegisteredProviders();
  return publicRegistry(runtime);
}

export async function updateRegistryRecord(
  runtime: AriRuntime,
  collection: RegistryCollectionName,
  id: string,
  value: unknown,
) {
  const service = new RegistryService(runtime.store);
  if (collection === "providers") await service.updateProvider(id, providerPatchSchema.parse(value));
  else if (collection === "models") await service.updateModel(id, modelPatchSchema.parse(value));
  else if (collection === "runtimes") await service.updateRuntime(id, runtimePatchSchema.parse(value));
  else await service.updateAgent(id, agentPatchSchema.parse(value));
  if (collection === "providers" || collection === "models" || collection === "runtimes") await runtime.syncRegisteredProviders();
  return publicRegistry(runtime);
}

export async function deleteRegistryRecord(
  runtime: AriRuntime,
  collection: RegistryCollectionName,
  id: string,
) {
  await new RegistryService(runtime.store).delete(collection, id);
  if (collection === "providers" || collection === "models" || collection === "runtimes") await runtime.syncRegisteredProviders();
  return publicRegistry(runtime);
}
