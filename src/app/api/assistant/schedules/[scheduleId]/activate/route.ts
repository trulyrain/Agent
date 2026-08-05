import { assistantScheduleTransitionRoute } from "@/server/assistant-schedules/transition-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ scheduleId: string }> };

export function POST(request: Request, context: RouteContext) {
  return assistantScheduleTransitionRoute(request, context, "activate");
}
