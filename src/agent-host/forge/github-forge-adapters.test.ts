import { describe, expect, it, vi } from "vitest";

import { GitHubReadAdapter } from "./github-read-adapter";
import { GitHubWriteAdapter } from "./github-write-adapter";
import { GitLabWriteAdapter } from "./gitlab-write-adapter";

const NOW = Date.parse("2026-07-25T08:00:00.000Z");
const SHA = "a".repeat(40);

describe.each([
  {
    apiBaseUrl: "https://api.github.com",
    apiPath: "/",
    webBaseUrl: "https://github.com",
  },
  {
    apiBaseUrl: "https://github.company.example",
    apiPath: "/api/v3/",
    webBaseUrl: "https://github.company.example",
  },
])("GitHub read parity $apiBaseUrl", (configuration) => {
  it("normalizes repo, branch, issue, PR, approval, Actions run and job", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = vi.fn(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        requests.push({
          url: url.toString(),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return json(githubRoute(url, configuration.webBaseUrl));
      },
    ) as unknown as typeof fetch;
    const adapter = new GitHubReadAdapter({
      connectionId: "github-one",
      connectionRevision: 1,
      ...configuration,
      resolveToken: async () => "test-token",
      fetchImpl,
      now: () => NOW,
    });
    expect(await adapter.probe()).toMatchObject({
      status: "ready",
      authenticatedUserExternalId: "7",
    });
    expect(await adapter.repository("group/project")).toMatchObject({
      externalId: "group/project",
      defaultBranch: "main",
    });
    expect(await adapter.branches("group/project")).toMatchObject([
      { name: "main", headSha: SHA, protected: true },
    ]);
    expect(await adapter.issues("group/project")).toMatchObject([
      { iid: 3, state: "open" },
    ]);
    expect(await adapter.changeRequests("group/project")).toMatchObject([
      { iid: 5, draft: true, state: "open" },
    ]);
    expect(await adapter.approval("group/project", 5)).toMatchObject({
      approved: true,
      approvalsLeft: 0,
    });
    expect(await adapter.pipelines("group/project")).toMatchObject([
      { externalId: "9", status: "success", sha: SHA },
    ]);
    expect(await adapter.jobs("group/project", "9")).toMatchObject([
      { externalId: "11", stage: "github-actions" },
    ]);
    expect(
      requests.every(
        (request) =>
          new URL(request.url).origin ===
            new URL(configuration.apiBaseUrl).origin &&
          request.authorization === "Bearer test-token",
      ),
    ).toBe(true);
  });
});

describe("Forge write adapter parity", () => {
  it.each(["gitlab", "github"] as const)(
    "%s creates a draft change request with a correlation marker",
    async (kind) => {
      const requests: Array<{
        url: string;
        method?: string;
        authorization: string | null;
        body?: string;
      }> = [];
      const fetchImpl = vi.fn(
        async (input: URL | RequestInfo, init?: RequestInit) => {
          requests.push({
            url: String(input),
            method: init?.method,
            authorization: new Headers(init?.headers).get("authorization"),
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          return json(kind === "gitlab" ? { iid: 5 } : { number: 5 });
        },
      ) as unknown as typeof fetch;
      const adapter =
        kind === "gitlab"
          ? new GitLabWriteAdapter({
              connectionId: "connection-one",
              connectionRevision: 1,
              baseUrl: "https://gitlab.example",
              resolveAccessToken: async () => "test-token",
              pushBranch: async () => {
                throw new Error("not used");
              },
              fetchImpl,
              now: () => NOW,
            })
          : new GitHubWriteAdapter({
              connectionId: "connection-one",
              connectionRevision: 1,
              apiBaseUrl: "https://api.github.com",
              resolveToken: async () => "test-token",
              pushBranch: async () => {
                throw new Error("not used");
              },
              fetchImpl,
              now: () => NOW,
            });
      const result = await adapter.execute(
        {
          kind: "draft-change-request",
          repositoryExternalId:
            kind === "gitlab" ? "42" : "group/project",
          sourceBranch: "ari/task",
          targetBranch: "main",
          title: "Change",
          description: "Evidence",
          targetProtected: true,
        },
        "b".repeat(64),
      );
      expect(result).toMatchObject({
        actionKind: "draft-change-request",
        externalObjectId: "5",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.authorization).toBe("Bearer test-token");
      expect(requests[0]?.body).toContain(
        `ari-correlation:${"b".repeat(64)}`,
      );
    },
  );
});

function githubRoute(url: URL, webBaseUrl: string): unknown {
  const path = url.pathname.replace(/^\/api\/v3/u, "");
  if (path.endsWith("/user")) return { id: 7 };
  if (path.endsWith("/branches")) {
    return [{ name: "main", protected: true, commit: { sha: SHA } }];
  }
  if (path.endsWith("/issues")) {
    return [
      {
        number: 3,
        title: "Issue",
        state: "open",
        html_url: `${webBaseUrl}/group/project/issues/3`,
      },
      { number: 5, pull_request: {} },
    ];
  }
  if (path.endsWith("/pulls")) {
    return [
      {
        number: 5,
        title: "Change",
        state: "open",
        draft: true,
        merged_at: null,
        head: { ref: "feature" },
        base: { ref: "main" },
        html_url: `${webBaseUrl}/group/project/pull/5`,
      },
    ];
  }
  if (path.endsWith("/reviews")) return [{ state: "APPROVED" }];
  if (path.endsWith("/actions/runs")) {
    return {
      workflow_runs: [
        {
          id: 9,
          status: "completed",
          conclusion: "success",
          head_sha: SHA,
          html_url: `${webBaseUrl}/group/project/actions/runs/9`,
        },
      ],
    };
  }
  if (path.endsWith("/jobs")) {
    return {
      jobs: [
        {
          id: 11,
          name: "test",
          status: "completed",
          conclusion: "success",
          html_url: `${webBaseUrl}/group/project/actions/runs/9/job/11`,
        },
      ],
    };
  }
  return {
    id: 42,
    full_name: "group/project",
    default_branch: "main",
    html_url: `${webBaseUrl}/group/project`,
  };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
