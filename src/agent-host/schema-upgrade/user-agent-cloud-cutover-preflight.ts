import { existsSync, readdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { inspectAgentHostDatabaseImage } from "../database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_SCHEMA_VERSION,
  AGENT_HOST_VERSION,
} from "../protocol";

export type CutoverNextAction =
  | "stop_existing_ari"
  | "recover_writer_marker"
  | "upgrade_database_v11"
  | "inspect_database"
  | "install_user_tasks"
  | "start_user_tasks"
  | "rerun_preflight";

export interface ObservedHostHealth {
  status: "ok" | "degraded" | "unknown";
  hostVersion?: string;
  protocolVersion?: number;
  databaseSchemaVersion?: number;
  pid?: number;
}

export interface UserAgentCloudCutoverObservation {
  hostListening: boolean;
  webListening: boolean;
  hostHealth?: ObservedHostHealth;
  writerMarkerCount: number;
  databaseExists: boolean;
  databaseSchemaVersion?: number;
  databaseInspectionFailed: boolean;
}

export interface UserAgentCloudCutoverPreflightReport {
  schemaVersion: 1;
  readyForActivation: boolean;
  state: "ready" | "already_active" | "blocked";
  expected: {
    hostVersion: typeof AGENT_HOST_VERSION;
    protocolVersion: typeof AGENT_HOST_PROTOCOL_VERSION;
    databaseSchemaVersion: typeof AGENT_HOST_SCHEMA_VERSION;
  };
  observed: {
    hostListening: boolean;
    webListening: boolean;
    hostVersion?: string;
    protocolVersion?: number;
    databaseSchemaVersion?: number;
    hostPid?: number;
    writerMarkerCount: number;
    databaseExists: boolean;
  };
  checks: Array<{
    id: "host_contract" | "web_listener" | "writer_marker" | "database_schema";
    status: "pass" | "info" | "blocked";
    code: string;
  }>;
  nextActions: CutoverNextAction[];
  writesPerformed: false;
  secretsRead: false;
}

function exactHostContract(health: ObservedHostHealth | undefined): boolean {
  return health?.status === "ok" &&
    health.hostVersion === AGENT_HOST_VERSION &&
    health.protocolVersion === AGENT_HOST_PROTOCOL_VERSION &&
    health.databaseSchemaVersion === AGENT_HOST_SCHEMA_VERSION;
}

function uniqueActions(actions: CutoverNextAction[]): CutoverNextAction[] {
  return [...new Set(actions)];
}

export function evaluateUserAgentCloudCutoverPreflight(
  observation: UserAgentCloudCutoverObservation,
): UserAgentCloudCutoverPreflightReport {
  const exactHost = exactHostContract(observation.hostHealth);
  const alreadyActive = exactHost && observation.hostListening &&
    observation.webListening;
  const checks: UserAgentCloudCutoverPreflightReport["checks"] = [];
  const nextActions: CutoverNextAction[] = [];

  if (!observation.hostListening) {
    checks.push({ id: "host_contract", status: "pass", code: "host_not_listening" });
  } else if (exactHost) {
    checks.push({ id: "host_contract", status: "pass", code: "exact_host_active" });
  } else {
    checks.push({ id: "host_contract", status: "blocked", code: "incompatible_host_active" });
    nextActions.push("stop_existing_ari", "rerun_preflight");
  }

  if (!observation.webListening && observation.hostListening) {
    checks.push({ id: "web_listener", status: "blocked", code: "partial_host_activation" });
    nextActions.push("stop_existing_ari", "rerun_preflight");
  } else if (!observation.webListening) {
    checks.push({ id: "web_listener", status: "pass", code: "web_not_listening" });
  } else if (alreadyActive) {
    checks.push({ id: "web_listener", status: "pass", code: "web_already_active" });
  } else {
    checks.push({ id: "web_listener", status: "blocked", code: "web_listener_in_use" });
    nextActions.push("stop_existing_ari", "rerun_preflight");
  }

  if (observation.writerMarkerCount === 0) {
    checks.push({ id: "writer_marker", status: "pass", code: "writer_marker_absent" });
  } else if (observation.hostListening) {
    checks.push({ id: "writer_marker", status: "info", code: "live_writer_marker_observed" });
  } else {
    checks.push({ id: "writer_marker", status: "blocked", code: "stopped_writer_marker_present" });
    nextActions.push("recover_writer_marker", "rerun_preflight");
  }

  const observedDatabaseSchema = observation.hostListening
    ? observation.hostHealth?.databaseSchemaVersion
    : observation.databaseSchemaVersion;
  if (observation.hostListening && observedDatabaseSchema === undefined) {
    checks.push({ id: "database_schema", status: "blocked", code: "active_database_schema_unknown" });
    nextActions.push("stop_existing_ari", "rerun_preflight");
  } else if (!observation.databaseExists && !observation.hostListening) {
    checks.push({ id: "database_schema", status: "pass", code: "new_database" });
  } else if (observedDatabaseSchema === AGENT_HOST_SCHEMA_VERSION) {
    checks.push({ id: "database_schema", status: "pass", code: "database_schema_exact" });
  } else if (observation.databaseInspectionFailed || observedDatabaseSchema === undefined) {
    checks.push({ id: "database_schema", status: "blocked", code: "database_inspection_failed" });
    nextActions.push("inspect_database");
  } else {
    checks.push({ id: "database_schema", status: "blocked", code: "database_upgrade_required" });
    if (!observation.hostListening && observedDatabaseSchema === 10) {
      nextActions.push("upgrade_database_v11", "rerun_preflight");
    } else if (!observation.hostListening) {
      nextActions.push("inspect_database");
    }
  }

  const blocked = checks.some((check) => check.status === "blocked");
  if (!blocked && !alreadyActive) {
    nextActions.push("install_user_tasks", "start_user_tasks");
  }

  return {
    schemaVersion: 1,
    readyForActivation: !blocked && !alreadyActive,
    state: alreadyActive ? "already_active" : blocked ? "blocked" : "ready",
    expected: {
      hostVersion: AGENT_HOST_VERSION,
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      databaseSchemaVersion: AGENT_HOST_SCHEMA_VERSION,
    },
    observed: {
      hostListening: observation.hostListening,
      webListening: observation.webListening,
      ...(observation.hostHealth?.hostVersion === undefined ? {} : {
        hostVersion: observation.hostHealth.hostVersion,
      }),
      ...(observation.hostHealth?.protocolVersion === undefined ? {} : {
        protocolVersion: observation.hostHealth.protocolVersion,
      }),
      ...(observedDatabaseSchema === undefined ? {} : {
        databaseSchemaVersion: observedDatabaseSchema,
      }),
      ...(observation.hostHealth?.pid === undefined ? {} : {
        hostPid: observation.hostHealth.pid,
      }),
      writerMarkerCount: observation.writerMarkerCount,
      databaseExists: observation.databaseExists,
    },
    checks,
    nextActions: uniqueActions(nextActions),
    writesPerformed: false,
    secretsRead: false,
  };
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function safeHostVersion(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    /^[a-z0-9._-]+$/iu.test(value)
    ? value
    : undefined;
}

function safeHostHealth(value: unknown): ObservedHostHealth | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  const status = candidate.status === "ok" || candidate.status === "degraded"
    ? candidate.status
    : "unknown";
  return {
    status,
    ...(safeHostVersion(candidate.hostVersion) === undefined ? {} : {
      hostVersion: safeHostVersion(candidate.hostVersion),
    }),
    ...(safeInteger(candidate.protocolVersion) === undefined ? {} : {
      protocolVersion: safeInteger(candidate.protocolVersion),
    }),
    ...(safeInteger(candidate.schemaVersion) === undefined ? {} : {
      databaseSchemaVersion: safeInteger(candidate.schemaVersion),
    }),
    ...(safeInteger(candidate.pid) === undefined ? {} : { pid: safeInteger(candidate.pid) }),
  };
}

async function probeTcp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(750);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function fetchHostHealth(): Promise<ObservedHostHealth | undefined> {
  try {
    const response = await fetch("http://127.0.0.1:3210/health", {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return undefined;
    const body = await response.text();
    if (body.length > 16_384) return undefined;
    return safeHostHealth(JSON.parse(body) as unknown);
  } catch {
    return undefined;
  }
}

export async function inspectUserAgentCloudCutover(): Promise<UserAgentCloudCutoverPreflightReport> {
  const databasePath = process.env.ARI_AGENT_HOST_DB?.trim() || path.join(
    process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local"),
    "Ari",
    "agent-host",
    "ari-agent-host.db",
  );
  const databaseDirectory = path.dirname(databasePath);
  const databaseName = path.basename(databasePath);
  const [hostListening, webListening, hostHealth] = await Promise.all([
    probeTcp(3210),
    probeTcp(3100),
    fetchHostHealth(),
  ]);
  let writerMarkerCount = 0;
  try {
    writerMarkerCount = readdirSync(databaseDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() &&
        entry.name.startsWith(`${databaseName}.online-writer.`) &&
        entry.name.endsWith(".lock"))
      .length;
  } catch {
    writerMarkerCount = 0;
  }
  const databaseExists = existsSync(databasePath);
  let databaseSchemaVersion: number | undefined;
  let databaseInspectionFailed = false;
  if (!hostListening && databaseExists) {
    try {
      databaseSchemaVersion = inspectAgentHostDatabaseImage(databasePath).schemaVersion;
    } catch {
      databaseInspectionFailed = true;
    }
  }
  return evaluateUserAgentCloudCutoverPreflight({
    hostListening,
    webListening,
    hostHealth,
    writerMarkerCount,
    databaseExists,
    databaseSchemaVersion,
    databaseInspectionFailed,
  });
}
