import { NextResponse } from "next/server";
import { z } from "zod";

import type { Message, Thread } from "@/core/types";
import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const searchSchema = z.object({
  q: z.string().trim().min(1, "검색어를 입력하세요.").max(200),
  projectId: z.string().trim().min(1).max(120).optional(),
  status: z.enum(["active", "archived", "all"]).default("active"),
  mode: z.enum(["chat", "work"]).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export async function GET(request: Request) {
  try {
    await ariRuntime.initialize();
    const url = new URL(request.url);
    const input = searchSchema.parse({
      q: url.searchParams.get("q") ?? undefined,
      projectId: url.searchParams.get("projectId") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      mode: url.searchParams.get("mode") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
    });
    const data = await ariRuntime.store.snapshot();
    const query = input.q.toLocaleLowerCase();
    const messagesByThread = new Map<string, Message[]>();
    for (const message of data.messages) {
      if (message.role === "tool") continue;
      const messages = messagesByThread.get(message.threadId) ?? [];
      messages.push(message);
      messagesByThread.set(message.threadId, messages);
    }

    const results = data.threads
      .filter((thread) => !thread.temporary)
      .filter((thread) => !input.projectId || thread.projectId === input.projectId)
      .filter((thread) => input.status === "all" || thread.status === input.status)
      .filter((thread) => !input.mode || thread.mode === input.mode)
      .map((thread) => matchThread(thread, messagesByThread.get(thread.id) ?? [], query))
      .filter((result): result is SearchResult => Boolean(result))
      .sort((left, right) => {
        const leftPinned = left.thread.pinnedAt ? 1 : 0;
        const rightPinned = right.thread.pinnedAt ? 1 : 0;
        return (
          rightPinned - leftPinned ||
          right.thread.updatedAt.localeCompare(left.thread.updatedAt) ||
          left.thread.id.localeCompare(right.thread.id)
        );
      })
      .slice(0, input.limit);

    return NextResponse.json(
      { query: input.q, results },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

interface SearchResult {
  thread: Pick<Thread, "id" | "projectId" | "title" | "mode" | "status" | "pinnedAt" | "updatedAt">;
  matched: "title" | "message";
  snippet: string;
}

function matchThread(thread: Thread, messages: readonly Message[], query: string): SearchResult | undefined {
  if (thread.title.toLocaleLowerCase().includes(query)) {
    return { thread: threadView(thread), matched: "title", snippet: snippet(thread.title, query) };
  }
  const message = messages
    .filter((candidate) => candidate.content.toLocaleLowerCase().includes(query))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  if (!message) return undefined;
  return { thread: threadView(thread), matched: "message", snippet: snippet(message.content, query) };
}

function threadView(thread: Thread): SearchResult["thread"] {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    mode: thread.mode,
    status: thread.status,
    ...(thread.pinnedAt ? { pinnedAt: thread.pinnedAt } : {}),
    updatedAt: thread.updatedAt,
  };
}

function snippet(content: string, query: string) {
  const normalized = content.replace(/\s+/g, " ").trim();
  const index = normalized.toLocaleLowerCase().indexOf(query);
  if (index < 0) return normalized.slice(0, 180);
  const start = Math.max(0, index - 48);
  const end = Math.min(normalized.length, index + query.length + 112);
  return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}
