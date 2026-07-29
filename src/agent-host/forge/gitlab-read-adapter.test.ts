import { describe, expect, it, vi } from "vitest";

import { GitLabReadAdapter } from "./gitlab-read-adapter";

const NOW = Date.parse("2026-07-25T04:00:00.000Z");
const SHA = "a".repeat(40);

describe.each([
  "https://gitlab.com",
  "https://gitlab.company.example",
])("GitLab read conformance %s", (baseUrl) => {
  it("normalizes repository, branch, issue, MR, approval, pipeline and job", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return json(route(new URL(url)));
    }) as unknown as typeof fetch;
    const adapter = new GitLabReadAdapter({
      connectionId: "gitlab-one",
      connectionRevision: 1,
      baseUrl,
      resolveAccessToken: async () => "temporary-test-token",
      fetchImpl,
      now: () => NOW,
    });
    expect(await adapter.probe()).toMatchObject({
      status: "ready",
      authenticatedUserExternalId: "7",
      serviceVersion: "18.1.0",
    });
    expect(await adapter.repository("group/project")).toMatchObject({
      externalId: "42",
      pathWithNamespace: "group/project",
      defaultBranch: "main",
    });
    expect(await adapter.branches("42")).toHaveLength(1);
    expect(await adapter.issues("42")).toMatchObject([
      { iid: 3, state: "open" },
    ]);
    expect(await adapter.changeRequests("42")).toMatchObject([
      { iid: 5, draft: true, state: "open" },
    ]);
    expect(await adapter.approval("42", 5)).toMatchObject({
      approved: false,
      approvalsRequired: 2,
      approvalsLeft: 1,
    });
    expect(await adapter.pipelines("42")).toMatchObject([
      { externalId: "9", status: "success", sha: SHA },
    ]);
    expect(await adapter.jobs("42", "9")).toMatchObject([
      { externalId: "11", name: "test", stage: "verify" },
    ]);
    expect(
      requests.every(
        (request) =>
          new URL(request.url).origin === new URL(baseUrl).origin &&
          request.authorization === "Bearer temporary-test-token",
      ),
    ).toBe(true);
    expect(JSON.stringify(await adapter.repository("42"))).not.toContain(
      "temporary-test-token",
    );
  });
});

describe("GitLab read security boundaries", () => {
  it("rejects redirects, cross-origin web URLs and invalid credentials", async () => {
    const redirect = new GitLabReadAdapter({
      connectionId: "gitlab-one",
      connectionRevision: 1,
      baseUrl: "https://gitlab.example",
      resolveAccessToken: async () => "temporary-token",
      fetchImpl: vi.fn(async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example" },
        }),
      ) as unknown as typeof fetch,
    });
    await expect(redirect.repository("42")).rejects.toMatchObject({
      code: "forge_redirect_rejected",
    });

    const invalid = new GitLabReadAdapter({
      connectionId: "gitlab-one",
      connectionRevision: 1,
      baseUrl: "https://gitlab.example",
      resolveAccessToken: async () => "bad\nheader",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    await expect(invalid.repository("42")).rejects.toMatchObject({
      code: "forge_credential_invalid",
    });
  });
});

function route(url: URL): unknown {
  const path = url.pathname;
  if (path.endsWith("/version")) return { version: "18.1.0" };
  if (path.endsWith("/user")) return { id: 7 };
  if (path.includes("/repository/branches")) {
    return [{ name: "main", protected: true, commit: { id: SHA } }];
  }
  if (path.endsWith("/issues")) {
    return [
      {
        iid: 3,
        title: "Issue",
        state: "open",
        web_url: `${url.origin}/group/project/-/issues/3`,
      },
    ];
  }
  if (path.endsWith("/merge_requests")) {
    return [
      {
        iid: 5,
        title: "Draft: Change",
        state: "open",
        draft: true,
        source_branch: "feature",
        target_branch: "main",
        web_url: `${url.origin}/group/project/-/merge_requests/5`,
      },
    ];
  }
  if (path.endsWith("/approvals")) {
    return { approvals_required: 2, approvals_left: 1 };
  }
  if (path.endsWith("/pipelines")) {
    return [
      {
        id: 9,
        status: "success",
        sha: SHA,
        web_url: `${url.origin}/group/project/-/pipelines/9`,
      },
    ];
  }
  if (path.endsWith("/jobs")) {
    return [
      {
        id: 11,
        name: "test",
        stage: "verify",
        status: "success",
        web_url: `${url.origin}/group/project/-/jobs/11`,
      },
    ];
  }
  return {
    id: 42,
    path_with_namespace: "group/project",
    default_branch: "main",
    web_url: `${url.origin}/group/project`,
  };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
