import { describe, expect, it, vi } from "vitest";

import type {
  AssistantScheduleScope,
  AssistantScheduleScopeAbortRpcParams,
  AssistantScheduleScopeCommitRpcParams,
  AssistantScheduleScopeOperationReadModel,
  AssistantScheduleScopePrepareRpcParams,
  AssistantScheduleScopeStatusParams,
} from "@/agent-host/schedules/assistant-schedule-scope-protocol";
import type { WorkspaceBinding } from "@/core/registry";
import type { AriStoreData, Project, Thread } from "@/core/types";

import {
  AssistantScheduleScopeFenceError,
  coordinateProjectAssistantScheduleScopeMutation,
  coordinateThreadAssistantScheduleScopeMutation,
  coordinateWorkspaceAssistantScheduleScopeMutation,
  recoverPendingAssistantScheduleScopes,
  type AssistantScheduleScopeFenceDependencies,
} from "./scope-fence-coordinator";
import {
  deletedAssistantScheduleScopeHash,
  projectAssistantScheduleEligibility,
  threadAssistantScheduleEligibility,
} from "./scope-commitment";

const NOW = "2026-08-05T00:00:00.000Z";
const NEXT = "2026-08-05T00:00:01.000Z";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TARGET_PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQUEST_INTENT = "a".repeat(64);

describe("AC-10G-2 server-only Schedule scope fence coordinator", () => {
  it("orders Project prepare before strict CAS mutation and verifies the target before commit", async () => {
    const state = storeData();
    const order: string[] = [];
    const store = fakeStore(state, order);
    const host = new FakeScopeHost(order);
    const mutate = vi.fn(async (context) => {
      expect(context.expectedUpdatedAt).toBe(NOW);
      order.push("mutate");
      state.projects[0] = {
        ...state.projects[0],
        status: "archived",
        updatedAt: NEXT,
      };
    });

    const outcome = await coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate,
      resultFromTarget: ({ project }) => project,
    }, { store, host });

    expect(outcome.result?.status).toBe("archived");
    expect(outcome).toMatchObject({
      recoveredStoreResponse: false,
      hostReplayed: false,
    });
    expect(order).toEqual([
      "snapshot",
      "status",
      "prepare",
      "mutate",
      "snapshot",
      "commit",
    ]);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(host.prepare).toHaveBeenCalledWith(expect.objectContaining({
      sourceState: "active",
    }));
    const sent = JSON.stringify(host.prepare.mock.calls[0]?.[0]);
    expect(sent).not.toContain("Private project");
    expect(sent).not.toContain("private-root");
    expect(sent).not.toContain("Private instructions");
  });

  it("performs zero Store mutations when Host status or prepare fails", async () => {
    const state = storeData();
    const store = fakeStore(state);
    const host = new FakeScopeHost();
    host.failPrepare = true;
    const mutate = vi.fn(async () => undefined);

    await expect(coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate,
      resultFromTarget: ({ project }) => project,
    }, { store, host })).rejects.toThrow("host unavailable");
    expect(mutate).not.toHaveBeenCalled();
    expect(store.snapshot).toHaveBeenCalledTimes(1);

    const unavailableHost = new FakeScopeHost();
    unavailableHost.status.mockRejectedValueOnce(new Error("host unavailable"));
    await expect(coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate,
      resultFromTarget: ({ project }) => project,
    }, { store, host: unavailableHost })).rejects.toThrow("host unavailable");
    expect(mutate).not.toHaveBeenCalled();
  });

  it("rejects an incomplete or mismatched prepare receipt before Store mutation", async () => {
    const state = storeData();
    const host = new FakeScopeHost();
    host.prepare.mockImplementationOnce(async (params) => {
      const scope = preparedScope(params);
      scope.pending!.previous.eligibilityHash = "f".repeat(64);
      return { scope, replayed: false };
    });
    const mutate = vi.fn(async () => undefined);

    await expect(coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate,
      resultFromTarget: ({ project }) => project,
    }, { store: fakeStore(state), host })).rejects.toMatchObject({
      code: "host_reconciliation_required",
      status: 503,
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("aborts only an exact source after Store rejection", async () => {
    const state = storeData();
    const order: string[] = [];
    const host = new FakeScopeHost(order);
    const storeError = new Error("strict CAS conflict");

    await expect(coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate: async () => {
        order.push("mutate");
        throw storeError;
      },
      resultFromTarget: ({ project }) => project,
    }, { store: fakeStore(state, order), host })).rejects.toBe(storeError);

    expect(order).toEqual([
      "snapshot",
      "status",
      "prepare",
      "mutate",
      "snapshot",
      "abort",
    ]);
    expect(host.commit).not.toHaveBeenCalled();
  });

  it("preserves an archived source when delete fails and the fence aborts", async () => {
    const state = storeData({ includeTargetProject: true });
    state.projects[0] = {
      ...state.projects[0],
      status: "archived",
    };
    const host = new FakeScopeHost();
    const storeError = new Error("delete rejected");

    await expect(coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "delete",
      planTarget: () => ({ project: null }),
      mutate: async () => {
        throw storeError;
      },
      resultFromTarget: () => undefined,
    }, { store: fakeStore(state), host })).rejects.toBe(storeError);

    expect(host.prepare).toHaveBeenCalledWith(expect.objectContaining({
      sourceState: "archived",
      sourceEligible: false,
    }));
    expect(host.operation).toMatchObject({
      resolution: "aborted",
      resultingScope: {
        state: "archived",
        eligible: false,
      },
    });
  });

  it("commits an exact target after a lost Store response", async () => {
    const state = storeData();
    const host = new FakeScopeHost();
    const outcome = await coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate: async () => {
        state.projects[0] = {
          ...state.projects[0],
          status: "archived",
          updatedAt: NEXT,
        };
        throw new Error("Store response lost");
      },
      resultFromTarget: ({ project }) => project,
    }, { store: fakeStore(state), host });

    expect(outcome.result?.status).toBe("archived");
    expect(outcome.recoveredStoreResponse).toBe(true);
    expect(host.commit).toHaveBeenCalledTimes(1);
    expect(host.abort).not.toHaveBeenCalled();
  });

  it("retains the fence when Store is neither the source nor target", async () => {
    const state = storeData();
    const host = new FakeScopeHost();
    const promise = coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate: async () => {
        state.projects[0] = {
          ...state.projects[0],
          description: "unexpected third state",
          updatedAt: NEXT,
        };
        throw new Error("ambiguous");
      },
      resultFromTarget: ({ project }) => project,
    }, { store: fakeStore(state), host });

    await expect(promise).rejects.toMatchObject({
      code: "ambiguous_store_state",
      status: 503,
    });
    expect(host.commit).not.toHaveBeenCalled();
    expect(host.abort).not.toHaveBeenCalled();
    expect(host.operation?.resolution).toBe("preparing");
  });

  it("replays a committed operation only with its exact server request intent", async () => {
    const state = storeData();
    const host = new FakeScopeHost();
    const store = fakeStore(state);
    const firstMutation = vi.fn(async () => {
      state.projects[0] = {
        ...state.projects[0],
        status: "archived",
        updatedAt: NEXT,
      };
    });
    const input = {
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive" as const,
      planTarget: ({ project, workspaceBindings }: {
        project: Project;
        workspaceBindings: WorkspaceBinding[];
      }) => ({
        project: { ...project, status: "archived" as const },
        workspaceBindings,
      }),
      mutate: firstMutation,
      resultFromTarget: ({ project }: { project: Project | null }) => project,
    };
    await coordinateProjectAssistantScheduleScopeMutation(input, { store, host });

    const retryMutation = vi.fn(async () => undefined);
    const replay = await coordinateProjectAssistantScheduleScopeMutation({
      ...input,
      mutate: retryMutation,
    }, { store, host });
    expect(replay.hostReplayed).toBe(true);
    expect(replay.result?.status).toBe("archived");
    expect(retryMutation).not.toHaveBeenCalled();

    await expect(coordinateProjectAssistantScheduleScopeMutation({
      ...input,
      requestIntentHash: "b".repeat(64),
      mutate: retryMutation,
    }, { store, host })).rejects.toMatchObject({
      code: "invalid_target",
      status: 409,
    });
    expect(retryMutation).not.toHaveBeenCalled();
  });

  it("uses durable operation proof when a commit response is lost", async () => {
    const state = storeData();
    const host = new FakeScopeHost();
    host.loseNextCommitResponse = true;
    const outcome = await coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate: async () => {
        state.projects[0] = {
          ...state.projects[0],
          status: "archived",
          updatedAt: NEXT,
        };
      },
      resultFromTarget: ({ project }) => project,
    }, { store: fakeStore(state), host });

    expect(outcome.hostReplayed).toBe(true);
    expect(outcome.result?.status).toBe("archived");
    expect(host.commit).toHaveBeenCalledTimes(1);
    expect(host.status).toHaveBeenLastCalledWith({ operationId: OPERATION_ID });
  });

  it("binds a Thread move to source and target Project CAS without raw content", async () => {
    const state = storeData({ includeTargetProject: true });
    const host = new FakeScopeHost();
    const outcome = await coordinateThreadAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      threadId: THREAD_ID,
      expectedUpdatedAt: NOW,
      action: "move",
      planTarget: ({ thread }) => ({
        thread: { ...thread, projectId: TARGET_PROJECT_ID },
      }),
      mutate: async (context) => {
        expect(context.targetProjectExpectedUpdatedAt).toBe(NOW);
        state.threads[0] = {
          ...state.threads[0],
          projectId: TARGET_PROJECT_ID,
          updatedAt: NEXT,
        };
      },
      resultFromTarget: ({ thread }) => thread,
    }, { store: fakeStore(state), host });

    expect(outcome.result?.projectId).toBe(TARGET_PROJECT_ID);
    const params = host.prepare.mock.calls[0]?.[0] as
      AssistantScheduleScopePrepareRpcParams;
    expect(params).toMatchObject({
      scopeKind: "thread",
      sourceProjectId: PROJECT_ID,
      targetProjectId: TARGET_PROJECT_ID,
      action: "move",
    });
    expect(JSON.stringify(params)).not.toContain("Private thread");
  });

  it("uses the Project scope for workspace replacement and sends only commitments", async () => {
    const state = storeData({ includeWorkspace: true });
    const host = new FakeScopeHost();
    const replacement = workspace("workspace:replacement", "E:\\new-private-root", {
      revision: 2,
    });

    const outcome = await coordinateWorkspaceAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      planTarget: ({ project }) => ({
        project,
        workspaceBindings: [replacement],
      }),
      mutate: async ({ expectedUpdatedAt }) => {
        expect(expectedUpdatedAt).toBe(NOW);
        state.workspaceBindings = [replacement];
        state.projects[0] = { ...state.projects[0], updatedAt: NEXT };
      },
      resultFromTarget: (context) => context.project
        ? context.workspaceBindings[0]
        : undefined,
    }, { store: fakeStore(state), host });

    expect(outcome.result?.id).toBe(replacement.id);
    const serialized = JSON.stringify(host.prepare.mock.calls[0]?.[0]);
    expect(serialized).not.toContain("new-private-root");
    expect(serialized).not.toContain("old-private-root");
  });

  it("aborts an exact replayed preparation before rethrowing an async target planning failure", async () => {
    const state = storeData();
    const store = fakeStore(state);
    const host = new FakeScopeHost();
    const sourceProject = structuredClone(state.projects[0]!);
    const replacement = workspace(
      "workspace:replacement",
      "E:\\new-private-root",
    );
    const input = {
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      planTarget: ({ project }: { project: Project }) => ({
        project,
        workspaceBindings: [replacement],
      }),
      mutate: async () => {
        state.projects[0] = {
          ...state.projects[0]!,
          description: "unexpected third state",
          updatedAt: NEXT,
        };
        throw new Error("Store response is ambiguous");
      },
      resultFromTarget: ({ project }: { project: Project | null }) => project,
    };

    await expect(coordinateWorkspaceAssistantScheduleScopeMutation(
      input,
      { store, host },
    )).rejects.toMatchObject({
      code: "ambiguous_store_state",
      status: 503,
    });
    expect(host.operation?.resolution).toBe("preparing");
    state.projects[0] = sourceProject;

    const planningError = new Error("The server target is unavailable.");
    const retryMutation = vi.fn(async () => undefined);
    await expect(coordinateWorkspaceAssistantScheduleScopeMutation({
      ...input,
      planTarget: async () => {
        throw planningError;
      },
      mutate: retryMutation,
    }, { store, host })).rejects.toBe(planningError);

    expect(retryMutation).not.toHaveBeenCalled();
    expect(host.abort).toHaveBeenCalledTimes(1);
    expect(host.operation).toMatchObject({
      resolution: "aborted",
      resultingScope: {
        state: "active",
        eligibilityHash: projectAssistantScheduleEligibility(
          sourceProject,
          [],
        ).eligibilityHash,
      },
    });
  });

  it("keeps an exact replayed preparation fenced when aborting a failed async target plan is unavailable", async () => {
    const state = storeData();
    const store = fakeStore(state);
    const host = new FakeScopeHost();
    const sourceProject = structuredClone(state.projects[0]!);
    const replacement = workspace(
      "workspace:replacement",
      "E:\\new-private-root",
    );
    const input = {
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      planTarget: ({ project }: { project: Project }) => ({
        project,
        workspaceBindings: [replacement],
      }),
      mutate: async () => {
        state.projects[0] = {
          ...state.projects[0]!,
          description: "unexpected third state",
          updatedAt: NEXT,
        };
        throw new Error("Store response is ambiguous");
      },
      resultFromTarget: ({ project }: { project: Project | null }) => project,
    };

    await expect(coordinateWorkspaceAssistantScheduleScopeMutation(
      input,
      { store, host },
    )).rejects.toMatchObject({
      code: "ambiguous_store_state",
      status: 503,
    });
    state.projects[0] = sourceProject;
    host.abort.mockRejectedValue(new Error("Host abort unavailable"));

    const retryMutation = vi.fn(async () => undefined);
    await expect(coordinateWorkspaceAssistantScheduleScopeMutation({
      ...input,
      planTarget: async () => {
        throw new Error("The server target is unavailable.");
      },
      mutate: retryMutation,
    }, { store, host })).rejects.toMatchObject({
      code: "host_reconciliation_required",
      status: 503,
    });

    expect(retryMutation).not.toHaveBeenCalled();
    expect(host.abort).toHaveBeenCalledTimes(2);
    expect(host.operation?.resolution).toBe("preparing");
  });

  it("recovers exact source and target states but leaves a third state pending", async () => {
    const state = storeData({ includeTargetProject: true });
    const host = new FakeScopeHost();
    const archiveProject = projectAssistantScheduleEligibility(
      state.projects[0],
      [],
    );
    const archivedProject = {
      ...state.projects[0],
      status: "archived" as const,
      updatedAt: NEXT,
    };
    const archiveTarget = projectAssistantScheduleEligibility(
      archivedProject,
      [],
    );
    host.addPending({
      idempotencyKey: "prepare:project:archive",
      operationId: OPERATION_ID,
      operationIntentHash: "1".repeat(64),
      expectedStoreUpdatedAt: NOW,
      sourceEligibilityHash: archiveProject.eligibilityHash,
      sourceEligible: archiveProject.eligible,
      sourceState: "active",
      targetEligibilityHash: archiveTarget.eligibilityHash,
      targetEligible: archiveTarget.eligible,
      scopeKind: "project",
      projectId: PROJECT_ID,
      action: "archive",
    });

    const deletedThreadId = "44444444-4444-4444-8444-444444444444";
    const deletedThread: Thread = {
      ...state.threads[0],
      id: deletedThreadId,
    };
    const threadSource = threadAssistantScheduleEligibility(deletedThread);
    host.addPending({
      idempotencyKey: "prepare:thread:delete",
      operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      operationIntentHash: "2".repeat(64),
      expectedStoreUpdatedAt: NOW,
      sourceEligibilityHash: threadSource.eligibilityHash,
      sourceEligible: threadSource.eligible,
      sourceState: "active",
      targetEligibilityHash: deletedAssistantScheduleScopeHash(
        "thread",
        deletedThreadId,
      ),
      targetEligible: false,
      scopeKind: "thread",
      threadId: deletedThreadId,
      sourceProjectId: PROJECT_ID,
      action: "delete",
    });

    const ambiguousProjectId = TARGET_PROJECT_ID;
    const ambiguousSource = projectAssistantScheduleEligibility(
      state.projects[1],
      [],
    );
    const planned = projectAssistantScheduleEligibility({
      ...state.projects[1],
      instructions: "planned",
    }, []);
    state.projects[1] = {
      ...state.projects[1],
      instructions: "unrecognized third state",
      updatedAt: NEXT,
    };
    host.addPending({
      idempotencyKey: "prepare:project:update",
      operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      operationIntentHash: "3".repeat(64),
      expectedStoreUpdatedAt: NOW,
      sourceEligibilityHash: ambiguousSource.eligibilityHash,
      sourceEligible: ambiguousSource.eligible,
      sourceState: "active",
      targetEligibilityHash: planned.eligibilityHash,
      targetEligible: planned.eligible,
      scopeKind: "project",
      projectId: ambiguousProjectId,
      action: "eligibility-update",
    });

    const recovered = await recoverPendingAssistantScheduleScopes({
      store: fakeStore(state),
      host,
    });
    expect(recovered.resolved).toEqual(expect.arrayContaining([
      expect.objectContaining({ scopeId: PROJECT_ID, disposition: "aborted" }),
      expect.objectContaining({ scopeId: deletedThreadId, disposition: "committed" }),
    ]));
    expect(recovered.unresolved).toEqual([
      expect.objectContaining({
        scopeId: TARGET_PROJECT_ID,
        reason: "ambiguous_store_state",
      }),
    ]);
  });

  it("serializes lifecycle preparation behind the pending recovery scan", async () => {
    const recoveryHost = new FakeScopeHost();
    let releaseScan!: (value: { scopes: AssistantScheduleScope[] }) => void;
    recoveryHost.listPendingAssistantScheduleScopes.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseScan = resolve;
      }),
    );
    const recovery = recoverPendingAssistantScheduleScopes({
      store: fakeStore(storeData()),
      host: recoveryHost,
    });
    await vi.waitFor(() => {
      expect(recoveryHost.listPendingAssistantScheduleScopes)
        .toHaveBeenCalledTimes(1);
    });

    const lifecycleState = storeData();
    const lifecycleStore = fakeStore(lifecycleState);
    const lifecycleHost = new FakeScopeHost();
    const lifecycle = coordinateProjectAssistantScheduleScopeMutation({
      operationId: OPERATION_ID,
      requestIntentHash: REQUEST_INTENT,
      projectId: PROJECT_ID,
      expectedUpdatedAt: NOW,
      action: "archive",
      planTarget: ({ project, workspaceBindings }) => ({
        project: { ...project, status: "archived" },
        workspaceBindings,
      }),
      mutate: async () => {
        lifecycleState.projects[0] = {
          ...lifecycleState.projects[0],
          status: "archived",
          updatedAt: NEXT,
        };
      },
      resultFromTarget: ({ project }) => project,
    }, { store: lifecycleStore, host: lifecycleHost });
    await Promise.resolve();
    expect(lifecycleStore.snapshot).not.toHaveBeenCalled();

    releaseScan({ scopes: [] });
    await recovery;
    await lifecycle;
    expect(lifecycleStore.snapshot).toHaveBeenCalledTimes(2);
  });

  it("fails closed when another Web process owns the Host recovery fence", async () => {
    const host = new FakeScopeHost();
    host.denyRecoveryBegin = true;
    await expect(recoverPendingAssistantScheduleScopes({
      store: fakeStore(storeData()),
      host,
    })).rejects.toMatchObject({
      code: "recovery_in_progress",
      status: 503,
    });
    expect(host.listPendingAssistantScheduleScopes).not.toHaveBeenCalled();
  });

  it("does not report recovery success after losing its durable fence", async () => {
    const host = new FakeScopeHost();
    host.loseRecoveryOnRenew = true;
    await expect(recoverPendingAssistantScheduleScopes({
      store: fakeStore(storeData()),
      host,
    })).rejects.toMatchObject({
      code: "recovery_fence_lost",
      status: 503,
    });
    expect(host.listPendingAssistantScheduleScopes).not.toHaveBeenCalled();
    expect(host.endAssistantScheduleScopeRecovery).toHaveBeenCalledTimes(1);
  });
});

class FakeScopeHost {
  readonly operations = new Map<string, AssistantScheduleScopeOperationReadModel>();
  operation?: AssistantScheduleScopeOperationReadModel;
  failPrepare = false;
  loseNextCommitResponse = false;
  denyRecoveryBegin = false;
  loseRecoveryOnRenew = false;
  private readonly order?: string[];
  private recoveryEpoch = 0;
  private recoveryOwner?: string;

  constructor(order?: string[]) {
    this.order = order;
  }

  readonly status = vi.fn(async (params: AssistantScheduleScopeStatusParams) => {
    this.order?.push("status");
    if ("operationId" in params) {
      return { operation: this.operations.get(params.operationId) };
    }
    return {};
  });

  getAssistantScheduleScopeStatus = this.status;

  readonly beginAssistantScheduleScopeRecovery = vi.fn(async (params: {
    recoveryId: string;
  }) => {
    if (this.denyRecoveryBegin) return { acquired: false };
    if (this.recoveryOwner && this.recoveryOwner !== params.recoveryId) {
      return { acquired: false };
    }
    if (!this.recoveryOwner) this.recoveryEpoch += 1;
    this.recoveryOwner = params.recoveryId;
    return {
      acquired: true,
      epoch: this.recoveryEpoch,
      expiresAt: "2026-07-02T01:10:00.000Z",
    };
  });

  readonly renewAssistantScheduleScopeRecovery = vi.fn(async (params: {
    recoveryId: string;
    epoch: number;
  }) => !this.loseRecoveryOnRenew &&
      this.recoveryOwner === params.recoveryId &&
      this.recoveryEpoch === params.epoch
    ? {
        acquired: true,
        epoch: this.recoveryEpoch,
        expiresAt: "2026-07-02T01:10:00.000Z",
      }
    : { acquired: false });

  readonly endAssistantScheduleScopeRecovery = vi.fn(async (params: {
    recoveryId: string;
    epoch: number;
  }) => {
    if (
      this.recoveryOwner !== params.recoveryId ||
      this.recoveryEpoch !== params.epoch
    ) {
      throw new Error("recovery fence lost");
    }
    this.recoveryOwner = undefined;
    return { acquired: false };
  });

  readonly prepare = vi.fn(async (params: AssistantScheduleScopePrepareRpcParams) => {
    this.order?.push("prepare");
    if (this.failPrepare) throw new Error("host unavailable");
    const existing = this.operations.get(params.operationId);
    if (existing) {
      return { scope: existing.preparedScope, replayed: true };
    }
    const scope = preparedScope(params);
    const operation: AssistantScheduleScopeOperationReadModel = {
      schemaVersion: 1,
      operationId: params.operationId,
      operationIntentHash: params.operationIntentHash,
      scopeKind: params.scopeKind,
      scopeId: params.scopeKind === "project" ? params.projectId : params.threadId,
      action: params.action,
      resolution: "preparing",
      preparedScope: scope,
    };
    this.operations.set(params.operationId, operation);
    this.operation = operation;
    return { scope, replayed: false };
  });

  prepareAssistantScheduleScope = this.prepare;

  readonly commit = vi.fn(async (params: AssistantScheduleScopeCommitRpcParams) => {
    this.order?.push("commit");
    const operation = this.requiredOperation(params.operationId);
    const scope = committedScope(operation.preparedScope, params);
    const resolved: AssistantScheduleScopeOperationReadModel = {
      ...operation,
      resolution: "committed",
      resultingScope: scope,
    };
    this.operations.set(params.operationId, resolved);
    this.operation = resolved;
    if (this.loseNextCommitResponse) {
      this.loseNextCommitResponse = false;
      throw new Error("commit response lost");
    }
    return { scope, replayed: false };
  });

  commitAssistantScheduleScope = this.commit;

  readonly abort = vi.fn(async (params: AssistantScheduleScopeAbortRpcParams) => {
    this.order?.push("abort");
    const operation = this.requiredOperation(params.operationId);
    const scope = abortedScope(operation.preparedScope);
    const resolved: AssistantScheduleScopeOperationReadModel = {
      ...operation,
      resolution: "aborted",
      resultingScope: scope,
    };
    this.operations.set(params.operationId, resolved);
    this.operation = resolved;
    return { scope, replayed: false };
  });

  abortAssistantScheduleScope = this.abort;

  readonly listPendingAssistantScheduleScopes = vi.fn(async () => ({
    scopes: [...this.operations.values()]
      .filter((operation) => operation.resolution === "preparing")
      .map((operation) => operation.preparedScope)
      .sort((left, right) =>
        `${left.scopeKind}:${left.scopeId}`.localeCompare(
          `${right.scopeKind}:${right.scopeId}`,
        )),
  }));

  addPending(params: AssistantScheduleScopePrepareRpcParams) {
    const scope = preparedScope(params);
    const operation: AssistantScheduleScopeOperationReadModel = {
      schemaVersion: 1,
      operationId: params.operationId,
      operationIntentHash: params.operationIntentHash,
      scopeKind: params.scopeKind,
      scopeId: params.scopeKind === "project" ? params.projectId : params.threadId,
      action: params.action,
      resolution: "preparing",
      preparedScope: scope,
    };
    this.operations.set(params.operationId, operation);
  }

  private requiredOperation(operationId: string) {
    const operation = this.operations.get(operationId);
    if (!operation) throw new Error("missing fake operation");
    return operation;
  }
}

function preparedScope(
  params: AssistantScheduleScopePrepareRpcParams,
): AssistantScheduleScope {
  const scopeId = params.scopeKind === "project"
    ? params.projectId
    : params.threadId;
  return {
    schemaVersion: 1,
    scopeKind: params.scopeKind,
    scopeId,
    version: 1,
    state: "preparing",
    ...(params.scopeKind === "thread"
      ? { projectId: params.sourceProjectId }
      : {}),
    eligibilityHash: params.sourceEligibilityHash,
    eligible: params.sourceEligible,
    storeUpdatedAt: params.expectedStoreUpdatedAt,
    pending: {
      operationId: params.operationId,
      operationIntentHash: params.operationIntentHash,
      action: params.action,
      expectedStoreUpdatedAt: params.expectedStoreUpdatedAt,
      ...(params.scopeKind === "thread"
        ? { sourceProjectId: params.sourceProjectId }
        : {}),
      ...(params.scopeKind === "thread" && params.targetProjectId
        ? { targetProjectId: params.targetProjectId }
        : {}),
      targetEligibilityHash: params.targetEligibilityHash,
      targetEligible: params.targetEligible,
      preparedAt: NOW,
      previous: {
        state: params.sourceState,
        eligibilityHash: params.sourceEligibilityHash,
        eligible: params.sourceEligible,
        storeUpdatedAt: params.expectedStoreUpdatedAt,
        ...(params.scopeKind === "thread"
          ? { projectId: params.sourceProjectId }
          : {}),
      },
    },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function committedScope(
  prepared: AssistantScheduleScope,
  params: AssistantScheduleScopeCommitRpcParams,
): AssistantScheduleScope {
  const action = prepared.pending!.action;
  const state = action === "archive"
    ? "archived"
    : action === "delete" || action === "expiry-purge"
      ? "deleted"
      : "active";
  return {
    schemaVersion: 1,
    scopeKind: prepared.scopeKind,
    scopeId: prepared.scopeId,
    version: prepared.version + 1,
    state,
    ...(params.scopeKind === "thread"
      ? { projectId: params.committedProjectId }
      : {}),
    eligibilityHash: params.committedEligibilityHash,
    eligible: params.committedEligible,
    ...(params.committedStoreUpdatedAt
      ? { storeUpdatedAt: params.committedStoreUpdatedAt }
      : {}),
    createdAt: prepared.createdAt,
    updatedAt: NEXT,
  };
}

function abortedScope(prepared: AssistantScheduleScope): AssistantScheduleScope {
  const previous = prepared.pending!.previous;
  return {
    schemaVersion: 1,
    scopeKind: prepared.scopeKind,
    scopeId: prepared.scopeId,
    version: prepared.version + 1,
    state: previous.state,
    ...(prepared.scopeKind === "thread" && previous.projectId
      ? { projectId: previous.projectId }
      : {}),
    eligibilityHash: previous.eligibilityHash,
    eligible: previous.eligible,
    ...(previous.storeUpdatedAt
      ? { storeUpdatedAt: previous.storeUpdatedAt }
      : {}),
    createdAt: prepared.createdAt,
    updatedAt: NEXT,
  };
}

function fakeStore(state: AriStoreData, order?: string[]) {
  return {
    snapshot: vi.fn(async () => {
      order?.push("snapshot");
      return structuredClone(state);
    }),
  };
}

function storeData(options: {
  includeTargetProject?: boolean;
  includeWorkspace?: boolean;
} = {}): AriStoreData {
  const projects = [project(PROJECT_ID)];
  if (options.includeTargetProject) {
    projects.push(project(TARGET_PROJECT_ID, { name: "Target project" }));
  }
  return {
    projects,
    threads: [thread()],
    workspaceBindings: options.includeWorkspace
      ? [workspace("workspace:source", "E:\\old-private-root")]
      : [],
  } as AriStoreData;
}

function project(
  id: string,
  overrides: Partial<Project> = {},
): Project {
  return {
    id,
    name: "Private project",
    description: "Private description",
    instructions: "Private instructions",
    sensitivity: "internal",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Private thread",
    mode: "work",
    status: "active",
    temporary: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function workspace(
  id: string,
  rootPath: string,
  overrides: Partial<WorkspaceBinding> = {},
): WorkspaceBinding {
  return {
    schemaVersion: 1,
    id,
    revision: 1,
    displayName: "Private workspace",
    enabled: true,
    managedBy: "system",
    projectId: PROJECT_ID,
    kind: "managed",
    rootPath,
    access: "write",
    status: "ready",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

void (undefined as AssistantScheduleScopeFenceDependencies | undefined);
void AssistantScheduleScopeFenceError;
