import {
  REMOTE_OPERATION_POLICIES,
  type RemoteOperation,
} from "@/core/remote-access";

import { requireAgentHostClient } from "./agent-host/client";
import { consumeRemoteRateLimit } from "./remote-rate-limit";
import {
  assertRemoteCsrf,
  remoteAccessToken,
  remoteLoopbackRpBinding,
  remoteTokenHash,
} from "./remote-session-security";
import { assertLoopbackSameOrigin } from "./request-security";
import { ariRuntime } from "./runtime";
import { StoreConflictError } from "./store";

export async function authorizeRemoteApiRequest(
  request: Request,
  operation: RemoteOperation,
) {
  const policy = REMOTE_OPERATION_POLICIES[operation];
  if (policy.mutation) {
    remoteLoopbackRpBinding(request);
  } else {
    assertLoopbackSameOrigin(request);
  }
  const tokenHash = remoteTokenHash(remoteAccessToken(request));
  const csrfSecretHash = policy.mutation
    ? remoteTokenHash(assertRemoteCsrf(request))
    : undefined;
  consumeRemoteRateLimit(
    `remote.operation:${operation}:${tokenHash}`,
    policy.mutation ? 20 : 120,
    60_000,
  );
  await ariRuntime.initialize();
  const result = await requireAgentHostClient().authorizeRemoteOperation({
    tokenHash,
    ...(csrfSecretHash ? { csrfSecretHash } : {}),
    operation,
    timestamp: new Date().toISOString(),
    transportClass: "loopback",
    originVerified: true,
  });
  if (!result.decision.allowed) {
    throw new StoreConflictError(
      "이 원격 세션에는 요청한 작업 권한이 없습니다.",
    );
  }
  return result.decision;
}
