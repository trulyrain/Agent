import { StoreConflictError } from "../store";
import { ariRuntime } from "../runtime";
import { requireAgentHostClient } from "./client";
import {
  assertTerminalProject,
  assertTerminalSessionProjectBinding,
} from "./terminal-access";

export async function loadAuthorizedTerminalSession(
  projectId: string,
  terminalSessionId: string,
  options: { requireReady: boolean },
) {
  await ariRuntime.initialize();
  const snapshot = await ariRuntime.store.snapshot();
  assertTerminalProject(snapshot, projectId);
  const client = requireAgentHostClient();
  const result = await client.getTerminalSession(terminalSessionId);
  if (result.session.terminalSessionId !== terminalSessionId) {
    throw new StoreConflictError(
      "Agent Host returned a different terminal session.",
    );
  }
  assertTerminalSessionProjectBinding(
    snapshot,
    projectId,
    result.session,
    options,
  );
  return { client, session: result.session, snapshot };
}

export function assertUnchangedTerminalBinding(
  projectId: string,
  expected: {
    terminalSessionId: string;
    generation: number;
    workspaceBindingId: string;
  },
  actual: {
    terminalSessionId: string;
    projectId: string;
    generation: number;
    workspaceBindingId: string;
  },
) {
  if (
    actual.terminalSessionId !== expected.terminalSessionId ||
    actual.projectId !== projectId ||
    actual.generation !== expected.generation ||
    actual.workspaceBindingId !== expected.workspaceBindingId
  ) {
    throw new StoreConflictError(
      "The terminal session binding changed during the request.",
    );
  }
}
