import type { ConnectionKind } from "./provider-manifests";

export function connectionModelIdsEqual(
  kind: ConnectionKind | string | undefined,
  left: string,
  right: string,
): boolean {
  if (left === right) return true;
  if (kind !== "antigravity-cli") return false;
  return looseModelId(left) === looseModelId(right);
}

function looseModelId(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, "");
}
