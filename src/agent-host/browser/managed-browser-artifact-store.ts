import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export class ManagedBrowserArtifactStore {
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error("Managed Browser artifact root must be absolute.");
  }
  async put(bytes: Uint8Array) {
    if (bytes.byteLength > 4 * 1024 * 1024) throw new Error("Managed Browser artifact is oversized.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const blobRef = `sha256/${sha256.slice(0, 2)}/${sha256}`;
    const target = path.join(this.root, ...blobRef.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    return { blobRef, sha256, byteCount: bytes.byteLength };
  }
  async get(blobRef: string) {
    if (!/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u.test(blobRef)) throw new Error("Invalid managed Browser artifact reference.");
    const bytes = await readFile(path.join(this.root, ...blobRef.split("/")));
    const expected = blobRef.slice(-64);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("Managed Browser artifact integrity check failed.");
    return bytes;
  }
}
