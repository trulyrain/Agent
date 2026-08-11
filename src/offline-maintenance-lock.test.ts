import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  constants,
  openSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  acquireOfflineMaintenanceLock,
  acquireOnlineWriterLease,
  assertOfflineMaintenanceLockOwned,
  authorizeOfflineMaintenanceReplacement,
  cancelOfflineMaintenanceReplacement,
  commitOfflineMaintenanceReplacement,
  isOfflineMaintenanceLocked,
  OfflineMaintenanceLockError,
  recoverStaleOfflineMaintenanceLock,
  recoverStaleOnlineWriterMarkers,
  registerOfflineMaintenanceReplacementAlias,
  releaseOfflineMaintenanceLock,
  releaseOnlineWriterLease,
  type OfflineMaintenanceReplacementClaim,
  __testOnlyAcquireOnlineWriterLeaseWithGateReleaseFailure,
  __testOnlyAbandonOfflineMaintenanceReplacement,
  __testOnlyCloseAndUnlinkOwnedDescriptor,
  __testOnlyOpenExclusiveLockFile,
  __testOnlySetWindowsProcessIdentityClient,
} from "./offline-maintenance-lock";

const temporaryRoots: string[] = [];

afterEach(async () => {
  __testOnlySetWindowsProcessIdentityClient(undefined);
  await Promise.all(
    temporaryRoots.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("offline maintenance lock", () => {
  it("serializes same-process owners without changing the resource", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "ari.json");
    await writeFile(resource, "source", "utf8");
    const before = await identity(resource);

    const first = acquireOfflineMaintenanceLock(resource);
    expect(isOfflineMaintenanceLocked(resource)).toBe(true);
    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );
    expect(await identity(resource)).toEqual(before);

    releaseOfflineMaintenanceLock(first);
    expect(isOfflineMaintenanceLocked(resource)).toBe(false);
    const next = acquireOfflineMaintenanceLock(resource);
    releaseOfflineMaintenanceLock(next);
    expect(await identity(resource)).toEqual(before);
  });

  it("automatically recovers an exact maintenance lock after its owner is hard-killed", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "hard-kill-canary", "utf8");
    const lockPath = `${resource}.offline-maintenance.lock`;
    const child = spawn(process.execPath, [
      "-e",
      [
        "const fs=require('node:fs')",
        "const crypto=require('node:crypto')",
        "const lockPath=process.argv[1]",
        "fs.writeFileSync(lockPath, JSON.stringify({schemaVersion:1,kind:'offline-maintenance',pid:process.pid,ownerToken:crypto.randomUUID(),createdAt:new Date().toISOString()})+'\\n',{flag:'wx',mode:0o600})",
        "process.stdout.write('ready\\n')",
        "setInterval(()=>undefined,1000)",
      ].join(";"),
      lockPath,
    ]);
    if (!child.stdout) throw new Error("child stdout is unavailable");
    await once(child.stdout, "data");

    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );

    child.kill();
    await once(child, "exit");

    const lock = acquireOfflineMaintenanceLock(resource);
    releaseOfflineMaintenanceLock(lock);
    expect(recoverStaleOfflineMaintenanceLock(resource)).toEqual({
      recovered: 0,
    });
    expect((await readdir(root)).sort()).toEqual(["host.sqlite"]);
    expect(await readFile(resource, "utf8")).toBe("hard-kill-canary");
  });

  it.each(["before-replace", "after-replace"] as const)(
    "recovers an exact crash-left replacement %s without deleting the canonical path",
    async (stage) => {
      const root = await temporaryRoot();
      const resource = path.join(root, "host.sqlite");
      const candidate = path.join(root, "host.sqlite.restore");
      const alias = path.join(root, "host.sqlite.displaced");
      await writeFile(resource, "original-image", "utf8");
      await writeFile(candidate, "replacement-image", "utf8");
      const deadPid = await exitedChildPid();
      const lock = acquireOfflineMaintenanceLock(resource);
      const claim = authorizeOfflineMaintenanceReplacement(
        lock,
        resource,
        candidate,
      );
      registerOfflineMaintenanceReplacementAlias(claim, alias);
      await link(resource, alias);
      if (stage === "after-replace") await rename(candidate, resource);
      __testOnlyAbandonOfflineMaintenanceReplacement(claim, deadPid);

      const recovered = acquireOfflineMaintenanceLock(resource);
      expect(await readFile(resource, "utf8")).toBe(
        stage === "after-replace" ? "replacement-image" : "original-image",
      );
      expect((await readdir(root)).sort()).toEqual([
        "host.sqlite",
        "host.sqlite.offline-maintenance.lock",
      ]);
      releaseOfflineMaintenanceLock(recovered);
      expect((await readdir(root)).sort()).toEqual(["host.sqlite"]);
    },
  );

  it("recovers a crash-left replacement when the numeric PID was reused", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    const candidate = path.join(root, "host.sqlite.restore");
    const alias = path.join(root, "host.sqlite.displaced");
    await writeFile(resource, "original-image", "utf8");
    await writeFile(candidate, "replacement-image", "utf8");
    const currentCreationFileTime = "200";
    __testOnlySetWindowsProcessIdentityClient({
      current: () => ({
        processId: process.pid,
        creationFileTime: currentCreationFileTime,
      }),
      isAlive: (identity) =>
        identity.processId === process.pid &&
        identity.creationFileTime === currentCreationFileTime,
    });
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );
    registerOfflineMaintenanceReplacementAlias(claim, alias);
    await link(resource, alias);
    __testOnlyAbandonOfflineMaintenanceReplacement(
      claim,
      process.pid,
      "199",
    );

    const recovered = acquireOfflineMaintenanceLock(resource);
    expect(await readFile(resource, "utf8")).toBe("original-image");
    expect((await readdir(root)).sort()).toEqual([
      "host.sqlite",
      "host.sqlite.offline-maintenance.lock",
    ]);
    releaseOfflineMaintenanceLock(recovered);
  });

  it("preserves crash-left evidence for the exact live PID identity", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    const candidate = path.join(root, "host.sqlite.restore");
    const alias = path.join(root, "host.sqlite.displaced");
    await writeFile(resource, "original-image", "utf8");
    await writeFile(candidate, "replacement-image", "utf8");
    const currentCreationFileTime = "200";
    __testOnlySetWindowsProcessIdentityClient({
      current: () => ({
        processId: process.pid,
        creationFileTime: currentCreationFileTime,
      }),
      isAlive: (identity) =>
        identity.processId === process.pid &&
        identity.creationFileTime === currentCreationFileTime,
    });
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );
    registerOfflineMaintenanceReplacementAlias(claim, alias);
    await link(resource, alias);
    __testOnlyAbandonOfflineMaintenanceReplacement(
      claim,
      process.pid,
      currentCreationFileTime,
    );
    const namesBefore = (await readdir(root)).sort();

    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );
    expect((await readdir(root)).sort()).toEqual(namesBefore);
  });

  it("preserves every file when crash-left replacement evidence is tampered", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    const candidate = path.join(root, "host.sqlite.restore");
    const alias = path.join(root, "host.sqlite.displaced");
    await writeFile(resource, "original-image", "utf8");
    await writeFile(candidate, "replacement-image", "utf8");
    const deadPid = await exitedChildPid();
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );
    registerOfflineMaintenanceReplacementAlias(claim, alias);
    await link(resource, alias);
    __testOnlyAbandonOfflineMaintenanceReplacement(claim, deadPid);
    const markerPath =
      `${resource}.offline-maintenance.lock.replacement`;
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<
      string,
      unknown
    >;
    marker.aliasBasename = "foreign.displaced";
    await writeFile(markerPath, `${JSON.stringify(marker)}\n`, "utf8");
    const namesBefore = (await readdir(root)).sort();

    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect((await readdir(root)).sort()).toEqual(namesBefore);
    expect(await readFile(resource, "utf8")).toBe("original-image");
    expect(await readFile(alias, "utf8")).toBe("original-image");
    expect(await readFile(candidate, "utf8")).toBe("replacement-image");
  });

  it("fails closed and preserves malformed maintenance evidence", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "malformed-lock-canary", "utf8");
    const lockPath = `${resource}.offline-maintenance.lock`;
    await writeFile(lockPath, "not-json\n", "utf8");

    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(await readFile(lockPath, "utf8")).toBe("not-json\n");
    expect(await readFile(resource, "utf8")).toBe("malformed-lock-canary");
  });

  it("retries only bounded EPERM failures from a delete-pending lock name", () => {
    const waits: number[] = [];
    const flagsSeen: number[] = [];
    let attempts = 0;

    const descriptor = __testOnlyOpenExclusiveLockFile(
      "delete-pending.lock",
      (_filePath, flags, mode) => {
        attempts += 1;
        flagsSeen.push(flags);
        expect(mode).toBe(0o600);
        if (attempts <= 3) throw errnoError("EPERM");
        return 73;
      },
      (delayMs) => waits.push(delayMs),
    );

    expect(descriptor).toBe(73);
    expect(attempts).toBe(4);
    expect(waits).toEqual([1, 2, 4]);
    expect(flagsSeen.every((flags) => (flags & constants.O_CREAT) !== 0)).toBe(
      true,
    );
    expect(flagsSeen.every((flags) => (flags & constants.O_EXCL) !== 0)).toBe(
      true,
    );
  });

  it("fails immediately for an active EEXIST lock and bounds persistent EPERM", () => {
    let activeAttempts = 0;
    const activeWaits: number[] = [];
    expect(() =>
      __testOnlyOpenExclusiveLockFile(
        "active.lock",
        () => {
          activeAttempts += 1;
          throw errnoError("EEXIST");
        },
        (delayMs) => activeWaits.push(delayMs),
      ),
    ).toThrowError(expect.objectContaining({ code: "EEXIST" }));
    expect(activeAttempts).toBe(1);
    expect(activeWaits).toEqual([]);

    let deniedAttempts = 0;
    const deniedWaits: number[] = [];
    expect(() =>
      __testOnlyOpenExclusiveLockFile(
        "denied.lock",
        () => {
          deniedAttempts += 1;
          throw errnoError("EPERM");
        },
        (delayMs) => deniedWaits.push(delayMs),
      ),
    ).toThrowError(expect.objectContaining({ code: "EPERM" }));
    expect(deniedAttempts).toBe(8);
    expect(deniedWaits).toEqual([1, 2, 4, 8, 16, 32, 64]);
  });

  it("rebinds an offline lock only to its inspected one-shot replacement candidate", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "ari.json");
    const candidate = path.join(root, "ari.json.next");
    await writeFile(resource, "source", "utf8");
    await writeFile(candidate, "replacement", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);

    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );
    await rename(candidate, resource);
    commitOfflineMaintenanceReplacement(claim, resource);

    expect(() => commitOfflineMaintenanceReplacement(claim, resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(() => assertOfflineMaintenanceLockOwned(lock, resource)).not.toThrow();
    releaseOfflineMaintenanceLock(lock);
    expect(await readFile(resource, "utf8")).toBe("replacement");
  });

  it("rejects an unclaimed resource replacement and never deletes either file", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    const original = path.join(root, "host.sqlite.original");
    const candidate = path.join(root, "host.sqlite.next");
    await writeFile(resource, "source-canary", "utf8");
    await writeFile(candidate, "replacement-canary", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);

    await rename(resource, original);
    await rename(candidate, resource);
    expect(() => releaseOfflineMaintenanceLock(lock)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(await readFile(resource, "utf8")).toBe("replacement-canary");
    expect(await readFile(original, "utf8")).toBe("source-canary");

    await rm(resource);
    await rename(original, resource);
    releaseOfflineMaintenanceLock(lock);
  });

  it("tombstones a replacement claim after a wrong-path commit and rejects forged claims", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "ari.json");
    const candidate = path.join(root, "ari.json.next");
    await writeFile(resource, "source", "utf8");
    await writeFile(candidate, "replacement", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );

    expect(() =>
      commitOfflineMaintenanceReplacement(
        claim,
        path.join(root, "wrong.json"),
      ),
    ).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(() => cancelOfflineMaintenanceReplacement(claim, resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(() =>
      commitOfflineMaintenanceReplacement(
        Object.freeze({}) as OfflineMaintenanceReplacementClaim,
        resource,
      ),
    ).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    releaseOfflineMaintenanceLock(lock);
  });

  it("cancels an unused claim only while its bound candidate is unchanged", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "ari.json");
    const candidate = path.join(root, "ari.json.next");
    await writeFile(resource, "source", "utf8");
    await writeFile(candidate, "replacement", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );

    cancelOfflineMaintenanceReplacement(claim, resource);
    expect(() => cancelOfflineMaintenanceReplacement(claim, resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    releaseOfflineMaintenanceLock(lock);
    expect(await readFile(resource, "utf8")).toBe("source");
    expect(await readFile(candidate, "utf8")).toBe("replacement");
  });

  it("rejects a different file substituted for the bound replacement candidate", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "ari.json");
    const original = path.join(root, "ari.json.original");
    const candidate = path.join(root, "ari.json.next");
    const inspectedCandidate = path.join(root, "ari.json.inspected");
    await writeFile(resource, "source-canary", "utf8");
    await writeFile(candidate, "inspected-candidate", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);
    const claim = authorizeOfflineMaintenanceReplacement(
      lock,
      resource,
      candidate,
    );

    await rename(resource, original);
    await rename(candidate, inspectedCandidate);
    await writeFile(candidate, "attacker-candidate", "utf8");
    await rename(candidate, resource);
    expect(() => commitOfflineMaintenanceReplacement(claim, resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(await readFile(resource, "utf8")).toBe("attacker-candidate");
    expect(await readFile(inspectedCandidate, "utf8")).toBe(
      "inspected-candidate",
    );

    await rm(resource);
    await rename(original, resource);
    releaseOfflineMaintenanceLock(lock);
  });

  it("releases an owner acquired through a canonical directory alias", async () => {
    const root = await temporaryRoot();
    const targetDirectory = path.join(root, "target");
    const aliasDirectory = path.join(root, "alias");
    const resource = path.join(targetDirectory, "host.sqlite");
    await mkdir(targetDirectory);
    await writeFile(resource, "source", "utf8");
    await symlink(
      targetDirectory,
      aliasDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    const aliasResource = path.join(aliasDirectory, "host.sqlite");

    const lock = acquireOfflineMaintenanceLock(aliasResource);
    expect(isOfflineMaintenanceLocked(resource)).toBe(true);
    releaseOfflineMaintenanceLock(lock);

    expect(isOfflineMaintenanceLocked(aliasResource)).toBe(false);
    expect(await readFile(resource, "utf8")).toBe("source");
  });

  it("allows fenced online writers together and excludes maintenance", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "source", "utf8");
    const first = acquireOnlineWriterLease(resource);
    const second = acquireOnlineWriterLease(resource);

    expect(() => acquireOfflineMaintenanceLock(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );
    releaseOnlineWriterLease(second);
    releaseOnlineWriterLease(first);

    const maintenance = acquireOfflineMaintenanceLock(resource);
    expect(() => acquireOnlineWriterLease(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );
    releaseOfflineMaintenanceLock(maintenance);
  });

  it("never unlinks a replacement path while cleaning a failed acquisition", async () => {
    const root = await temporaryRoot();
    const lockPath = path.join(root, "resource.lock");
    const descriptor = openSync(lockPath, "wx+", 0o600);
    writeSync(descriptor, "owned");

    __testOnlyCloseAndUnlinkOwnedDescriptor(descriptor, lockPath, () => {
      unlinkSync(lockPath);
      writeFileSync(lockPath, "replacement", "utf8");
    });

    expect(await readFile(lockPath, "utf8")).toBe("replacement");
  });

  it("rejects maintenance and online-writer acquisition through both hard-link aliases", async ({
    skip,
  }) => {
    const root = await temporaryRoot();
    const resource = path.join(root, "resource.db");
    const alias = path.join(root, "resource-alias.db");
    await writeFile(resource, "single-link-canary", "utf8");
    if (!(await createHardLinkOrSkip(resource, alias, skip))) return;
    const namesBefore = (await readdir(root)).sort();

    for (const candidate of [resource, alias]) {
      expect(() => acquireOfflineMaintenanceLock(candidate)).toThrowError(
        expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
          code: "offline_maintenance_lock_changed",
        }),
      );
      expect(() => acquireOnlineWriterLease(candidate)).toThrowError(
        expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
          code: "offline_maintenance_lock_changed",
        }),
      );
    }

    expect(await readFile(resource, "utf8")).toBe("single-link-canary");
    expect(await readFile(alias, "utf8")).toBe("single-link-canary");
    expect((await readdir(root)).sort()).toEqual(namesBefore);
  });

  it("detects a hard link added while a maintenance lock is held", async ({
    skip,
  }) => {
    const root = await temporaryRoot();
    const resource = path.join(root, "resource.db");
    const alias = path.join(root, "resource-alias.db");
    await writeFile(resource, "maintenance-canary", "utf8");
    const lock = acquireOfflineMaintenanceLock(resource);
    if (!(await createHardLinkOrSkip(resource, alias, skip))) {
      releaseOfflineMaintenanceLock(lock);
      return;
    }

    expect(() => assertOfflineMaintenanceLockOwned(lock, resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    await rm(alias);
    expect(() => assertOfflineMaintenanceLockOwned(lock, resource)).not.toThrow();
    releaseOfflineMaintenanceLock(lock);
    expect(await readFile(resource, "utf8")).toBe("maintenance-canary");
  });

  it("rejects alias acquisition after a missing resource is created and hard-linked", async ({
    skip,
  }) => {
    const root = await temporaryRoot();
    const resource = path.join(root, "fresh.db");
    const alias = path.join(root, "fresh-alias.db");
    const writer = acquireOnlineWriterLease(resource);
    await writeFile(resource, "fresh-canary", "utf8");
    if (!(await createHardLinkOrSkip(resource, alias, skip))) {
      releaseOnlineWriterLease(writer);
      return;
    }

    expect(() => acquireOfflineMaintenanceLock(alias)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(() => acquireOnlineWriterLease(alias)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(() => releaseOnlineWriterLease(writer)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    await rm(alias);
    releaseOnlineWriterLease(writer);
    expect(await readFile(resource, "utf8")).toBe("fresh-canary");
  });

  it("cleans the online-writer descriptor and marker when gate release reports failure", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "gate-release-canary", "utf8");
    const namesBefore = (await readdir(root)).sort();

    expect(() =>
      __testOnlyAcquireOnlineWriterLeaseWithGateReleaseFailure(resource),
    ).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );

    expect((await readdir(root)).sort()).toEqual(namesBefore);
    const maintenance = acquireOfflineMaintenanceLock(resource);
    releaseOfflineMaintenanceLock(maintenance);
    expect(await readFile(resource, "utf8")).toBe("gate-release-canary");
  });

  it("recovers only an identity-matched marker for a process proven absent", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "stale-writer-canary", "utf8");
    const child = spawn(process.execPath, [
      "-e",
      "setInterval(() => undefined, 1000)",
    ]);
    if (!child.pid) throw new Error("child pid was not assigned");
    const deadPid = child.pid;
    child.kill();
    await once(child, "exit");

    const ownerToken = randomUUID();
    const markerPath = `${resource}.online-writer.${deadPid}.${ownerToken}.lock`;
    await writeFile(
      markerPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: "online-writer",
        pid: deadPid,
        ownerToken,
        createdAt: new Date().toISOString(),
      })}\n`,
      "utf8",
    );

    expect(recoverStaleOnlineWriterMarkers(resource)).toEqual({
      recovered: 1,
    });
    expect((await readdir(root)).sort()).toEqual(["host.sqlite"]);
    const maintenance = acquireOfflineMaintenanceLock(resource);
    releaseOfflineMaintenanceLock(maintenance);
  });

  it("never recovers a live online-writer marker", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "live-writer-canary", "utf8");
    const writer = acquireOnlineWriterLease(resource);

    expect(() => recoverStaleOnlineWriterMarkers(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_locked",
      }),
    );
    releaseOnlineWriterLease(writer);
    expect(recoverStaleOnlineWriterMarkers(resource)).toEqual({
      recovered: 0,
    });
  });

  it("fails closed on malformed or filename-mismatched writer metadata", async () => {
    const root = await temporaryRoot();
    const resource = path.join(root, "host.sqlite");
    await writeFile(resource, "tampered-writer-canary", "utf8");
    const ownerToken = randomUUID();
    const markerPath = `${resource}.online-writer.999999.${ownerToken}.lock`;
    await writeFile(
      markerPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: "online-writer",
        pid: 999998,
        ownerToken,
        createdAt: new Date().toISOString(),
      })}\n`,
      "utf8",
    );

    expect(() => recoverStaleOnlineWriterMarkers(resource)).toThrowError(
      expect.objectContaining<Partial<OfflineMaintenanceLockError>>({
        code: "offline_maintenance_lock_changed",
      }),
    );
    expect(await readFile(markerPath, "utf8")).toContain(ownerToken);
  });
});

async function temporaryRoot(): Promise<string> {
  const directory = await mkdtemp(path.join(process.cwd(), ".ari-lock-test-"));
  temporaryRoots.push(directory);
  return directory;
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

async function identity(filePath: string): Promise<{
  byteCount: number;
  sha256: string;
}> {
  const value = await readFile(filePath);
  return {
    byteCount: value.byteLength,
    sha256: createHash("sha256").update(value).digest("hex"),
  };
}

async function createHardLinkOrSkip(
  source: string,
  alias: string,
  skip: () => void,
): Promise<boolean> {
  try {
    await link(source, alias);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EACCES", "ENOTSUP", "EPERM"].includes(
        String((error as NodeJS.ErrnoException).code),
      )
    ) {
      skip();
      return false;
    }
    throw error;
  }
}

async function exitedChildPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  if (!child.pid) throw new Error("child pid was not assigned");
  const pid = child.pid;
  await once(child, "exit");
  return pid;
}
