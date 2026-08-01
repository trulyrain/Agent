import {
  LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  type AgentPackageManifest,
  type AgentPackageReviewPolicy,
} from "@/core/agent-package";
import { createAgentHostClient } from "@/server/agent-host/client";
import { verifyAgentPackageSignature } from "./signature";

export async function resolveAgentPackageReviewPolicy(
  manifest: AgentPackageManifest,
): Promise<AgentPackageReviewPolicy> {
  const client = createAgentHostClient();
  if (!client) return LOCAL_AGENT_PACKAGE_REVIEW_POLICY;
  try {
    const registry = (await client.getAgentCapabilityRegistry()).registry;
    if (!registry) return LOCAL_AGENT_PACKAGE_REVIEW_POLICY;
    const enabledTools = registry.tools.filter((item) => item.enabled);
    const signedSource = manifest.source.kind === "signed-archive"
      ? manifest.source
      : undefined;
    const verifiedSigningKeyIds = signedSource
      ? registry.publishers
          .filter(
            (item) =>
              item.enabled &&
              item.keyId === signedSource.signature.keyId &&
              verifyAgentPackageSignature(manifest, item.publicKeyBase64),
          )
          .map((item) => item.keyId)
      : [];
    return {
      ...LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
      verifiedSigningKeyIds,
      registeredToolIds: [
        ...new Set([
          ...LOCAL_AGENT_PACKAGE_REVIEW_POLICY.registeredToolIds,
          ...enabledTools.map((item) => item.toolId),
        ]),
      ],
      allowedNetworkOrigins: [
        ...new Set(enabledTools.flatMap((item) => item.networkOrigins)),
      ],
      maxRisk: verifiedSigningKeyIds.length ? "R2" : LOCAL_AGENT_PACKAGE_REVIEW_POLICY.maxRisk,
    };
  } catch {
    // Host registry failures cannot make signed content trusted. Local R0/R1
    // review remains available under the fixed baseline policy.
    return LOCAL_AGENT_PACKAGE_REVIEW_POLICY;
  }
}
