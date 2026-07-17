import { POST as diagnoseProvidersAndRuntimes } from "../../providers/diagnostics/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return diagnoseProvidersAndRuntimes(request);
}
