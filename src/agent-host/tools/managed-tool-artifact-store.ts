import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;

export class ManagedToolArtifactStore {
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error("Managed Tool artifact root must be absolute.");
  }

  async put(bytes: Uint8Array) {
    if (bytes.byteLength > MAX_BYTES) throw new Error("Managed Tool artifact is oversized.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const blobRef = `sha256/${sha256.slice(0, 2)}/${sha256}`;
    const target = path.join(this.root, ...blobRef.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    return { blobRef, sha256, byteCount: bytes.byteLength };
  }

  async get(blobRef: string, expectedSha256: string, expectedByteCount: number) {
    if (!/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u.test(blobRef) || blobRef.slice(-64) !== expectedSha256) {
      throw new Error("Managed Tool artifact reference is invalid.");
    }
    const bytes = await readFile(path.join(this.root, ...blobRef.split("/")));
    if (bytes.byteLength !== expectedByteCount || createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
      bytes.fill(0);
      throw new Error("Managed Tool artifact integrity check failed.");
    }
    return bytes;
  }
}
