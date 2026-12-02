import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireMember } from "@/lib/auth-guard";
import { localBadge } from "@/services/badges/serve";

/**
 * One badge of a project of this server, for the panel whose address a
 * README uses (`services/badges/serve.ts`, `remoteBadge`).
 *
 * Another panel only, with no user — as `/api/cluster/status-page`. The answer
 * is the badge's value and nothing else (`BadgeValue`: a state or a ratio, and
 * the words to say it in), which the asking panel rebuilds field by field and
 * draws itself. 404 for every address with nothing to show, whatever the
 * reason, and never cached: the asking panel keeps its own minute.
 */
export async function GET(request: NextRequest) {
  const denied = await requireMember({ role: "panel" });
  if (isDenied(denied)) return denied;

  const token = request.nextUrl.searchParams.get("token") ?? "";
  const file = request.nextUrl.searchParams.get("file") ?? "";
  const badge = await localBadge(token, file);
  const headers = { "Cache-Control": "no-store" };
  if (!badge) return NextResponse.json({ error: "Badge non disponibile" }, { status: 404, headers });
  return NextResponse.json({ badge }, { headers });
}
