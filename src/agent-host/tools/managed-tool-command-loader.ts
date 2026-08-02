import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";

const HASH = /^[a-f0-9]{64}$/u;
const MAX_CATALOG_BYTES = 64 * 1024;

export function loadManagedToolCommandCatalog(input: {
  catalogPath: string;
  expectedSha256: string;
  allowedRoot?: string;
}): ManagedToolCommandCatalog {
  if (!path.isAbsolute(input.catalogPath) || !HASH.test(input.expectedSha256)) {
    throw new Error("Managed Tool command catalog configuration is invalid.");
  }
  const allowedRoot = realpathSync(input.allowedRoot ?? defaultCatalogRoot());
  const lexicalCatalogPath = path.resolve(input.catalogPath);
  if (!isStrictChild(allowedRoot, lexicalCatalogPath)) throw new Error("Managed Tool command catalog leaves the protected root.");
  assertNoSymbolicPath(allowedRoot, lexicalCatalogPath);
  const catalogPath = realpathSync(input.catalogPath);
  if (!isStrictChild(allowedRoot, catalogPath)) throw new Error("Managed Tool command catalog leaves the protected root.");
  if (lstatSync(catalogPath).isSymbolicLink() || !lstatSync(catalogPath).isFile()) throw new Error("Managed Tool command catalog is not a regular file.");
  const bytes = readFileSync(catalogPath);
  try {
    if (bytes.byteLength < 2 || bytes.byteLength > MAX_CATALOG_BYTES) throw new Error("Managed Tool command catalog size is invalid.");
    if (createHash("sha256").update(bytes).digest("hex") !== input.expectedSha256) throw new Error("Managed Tool command catalog hash does not match.");
    return new ManagedToolCommandCatalog(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown);
  } finally {
    bytes.fill(0);
  }
}

function defaultCatalogRoot() {
  const programFiles = process.env.ProgramFiles;
  if (process.platform !== "win32" || !programFiles) throw new Error("Managed Tool command catalogs require the protected Windows install root.");
  return path.join(programFiles, "Ari Runtime Broker", "tool-catalogs");
}

function isStrictChild(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function assertNoSymbolicPath(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    if (lstatSync(current).isSymbolicLink()) throw new Error("Managed Tool command catalog path contains a symbolic link or junction.");
  }
}
