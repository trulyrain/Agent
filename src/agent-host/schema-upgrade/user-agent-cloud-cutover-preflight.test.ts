import { describe, expect, it } from "vitest";

import {
  evaluateUserAgentCloudCutoverPreflight,
  type UserAgentCloudCutoverObservation,
} from "./user-agent-cloud-cutover-preflight";

function observation(
  override: Partial<UserAgentCloudCutoverObservation> = {},
): UserAgentCloudCutoverObservation {
  return {
    hostListening: false,
    webListening: false,
    writerMarkerCount: 0,
    databaseExists: true,
    databaseSchemaVersion: 11,
    databaseInspectionFailed: false,
    ...override,
  };
}

describe("user Agent Cloud cutover preflight", () => {
  it("allows a stopped exact-v11 installation without writing", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation());
    expect(report).toMatchObject({
      state: "ready",
      readyForActivation: true,
      nextActions: ["install_user_tasks", "start_user_tasks"],
      writesPerformed: false,
      secretsRead: false,
    });
  });

  it("reports an active legacy host without inspecting the live database", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      hostListening: true,
      webListening: true,
      writerMarkerCount: 1,
      databaseSchemaVersion: undefined,
      hostHealth: {
        status: "ok",
        hostVersion: "0.4.7-ac10f-s7",
        protocolVersion: 6,
        databaseSchemaVersion: 10,
        pid: 5012,
      },
    }));
    expect(report.state).toBe("blocked");
    expect(report.observed).toMatchObject({
      hostVersion: "0.4.7-ac10f-s7",
      protocolVersion: 6,
      databaseSchemaVersion: 10,
      hostPid: 5012,
      writerMarkerCount: 1,
    });
    expect(report.checks).toContainEqual({
      id: "writer_marker",
      status: "info",
      code: "live_writer_marker_observed",
    });
    expect(report.nextActions).toEqual(["stop_existing_ari", "rerun_preflight"]);
  });

  it("requires official writer recovery and v11 upgrade after shutdown", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      writerMarkerCount: 1,
      databaseSchemaVersion: 10,
    }));
    expect(report.state).toBe("blocked");
    expect(report.nextActions).toEqual([
      "recover_writer_marker",
      "rerun_preflight",
      "upgrade_database_v11",
    ]);
  });

  it("recognizes the exact current host and web as already active", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      hostListening: true,
      webListening: true,
      writerMarkerCount: 1,
      databaseSchemaVersion: undefined,
      hostHealth: {
        status: "ok",
        hostVersion: "0.4.12-ac10g12",
        protocolVersion: 9,
        databaseSchemaVersion: 11,
        pid: 9001,
      },
    }));
    expect(report).toMatchObject({
      state: "already_active",
      readyForActivation: false,
      nextActions: [],
    });
    expect(report.checks.every((check) => check.status !== "blocked")).toBe(true);
  });

  it("blocks an exact Host that is orphaned without its Web Gateway", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      hostListening: true,
      webListening: false,
      writerMarkerCount: 1,
      databaseSchemaVersion: undefined,
      hostHealth: {
        status: "ok",
        hostVersion: "0.4.12-ac10g12",
        protocolVersion: 9,
        databaseSchemaVersion: 11,
        pid: 9002,
      },
    }));
    expect(report.state).toBe("blocked");
    expect(report.checks).toContainEqual({
      id: "web_listener",
      status: "blocked",
      code: "partial_host_activation",
    });
    expect(report.nextActions).toEqual(["stop_existing_ari", "rerun_preflight"]);
  });

  it("fails closed when a stopped database cannot be inspected", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      databaseSchemaVersion: undefined,
      databaseInspectionFailed: true,
    }));
    expect(report).toMatchObject({
      state: "blocked",
      nextActions: ["inspect_database"],
    });
  });

  it("allows first activation when no database exists", () => {
    const report = evaluateUserAgentCloudCutoverPreflight(observation({
      databaseExists: false,
      databaseSchemaVersion: undefined,
    }));
    expect(report.state).toBe("ready");
    expect(report.checks).toContainEqual({
      id: "database_schema",
      status: "pass",
      code: "new_database",
    });
  });
});
