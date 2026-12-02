import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { hasPermission } from "@/lib/authz";
import { isTrafficRange } from "@/lib/traffic";
import { projectTrafficView } from "@/services/traffic";
import { chartMarks } from "@/services/metrics/marks";

type Params = { params: Promise<{ projectId: string }> };

/**
 * The project's traffic over the last 24 hours, 7 days or 30 days, from the
 * logs nginx writes for its names: requests, visitors, errors, response
 * times, the pages and the sites people come from. Never an address, a query
 * string or a whole referrer: the store has none.
 *
 * `tz` is the browser's `getTimezoneOffset()`, so the month's points are the
 * reader's days. `canEnable` is whether this account may turn the statistics
 * on, from the Domains page, when they are off. `marks=1` adds the deploys,
 * crashes and scheduled restarts of the period, as the metrics history does:
 * a jump in errors is read next to the version that brought it.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;

  const range = request.nextUrl.searchParams.get("range") ?? "24h";
  if (!isTrafficRange(range)) {
    return NextResponse.json({ error: "Periodo non valido: 24h, 7d o 30d" }, { status: 400 });
  }
  const rawTz = Number.parseInt(request.nextUrl.searchParams.get("tz") ?? "0", 10);
  const tz = Number.isFinite(rawTz) && Math.abs(rawTz) <= 14 * 60 ? rawTz : 0;

  const view = await projectTrafficView(projectId, range, tz);
  const marks =
    request.nextUrl.searchParams.get("marks") === "1"
      ? await chartMarks("project", projectId, view.from, view.to, denied.principal)
      : null;
  return NextResponse.json(
    {
      ...view,
      canEnable: hasPermission(denied.principal, "host"),
      ...(marks ? { marks: marks.marks, marksOmitted: marks.omitted } : {}),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
