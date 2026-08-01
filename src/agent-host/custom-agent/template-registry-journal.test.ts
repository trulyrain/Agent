import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { CustomAgentTemplateRegistryJournal } from "./template-registry-journal";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("AC-08G custom Agent templates", () => {
  it("persists versioned team and Project templates idempotently", () => {
    const journal = fixture();
    const now = new Date().toISOString();
    const teamInput = {
      idempotencyKey: "template:team:0001",
      expectedRevision: 0,
      template: {
        templateId: "team:research",
        version: 1,
        displayName: "Research team",
        assignments: [{ role: "researcher", packageId: "ari.research" }],
        createdAt: now,
        updatedAt: now,
      },
    };
    expect(journal.upsertTeam(teamInput).replayed).toBe(false);
    expect(journal.upsertTeam(teamInput).replayed).toBe(true);

    const projectInput = {
      idempotencyKey: "template:project:0001",
      expectedRevision: 1,
      template: {
        templateId: "project:research",
        version: 1,
        displayName: "Research project",
        description: "A bounded research workspace",
        instructions: "Prefer primary sources.",
        sensitivity: "internal" as const,
        defaultMode: "work" as const,
        managedWorkspace: true,
        teamTemplateId: "team:research",
        createdAt: now,
        updatedAt: now,
      },
    };
    const created = journal.upsertProject(projectInput);
    expect(created.registry).toMatchObject({
      revision: 2,
      teams: [{ templateId: "team:research", version: 1 }],
      projects: [{ templateId: "project:research", teamTemplateId: "team:research" }],
    });
    expect(journal.upsertProject(projectInput).replayed).toBe(true);
  });

  it("rejects a Project template that references an unknown team", () => {
    const journal = fixture();
    const now = new Date().toISOString();
    expect(() => journal.upsertProject({
      idempotencyKey: "template:project:unknown-team",
      expectedRevision: 0,
      template: {
        templateId: "project:invalid",
        version: 1,
        displayName: "Invalid",
        description: "",
        instructions: "",
        sensitivity: "public",
        defaultMode: "chat",
        managedWorkspace: false,
        teamTemplateId: "team:missing",
        createdAt: now,
        updatedAt: now,
      },
    })).toThrow("unknown Agent team");
  });
});

function fixture() {
  const directory = path.join(os.tmpdir(), `ari-template-registry-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  return new CustomAgentTemplateRegistryJournal(database);
}
