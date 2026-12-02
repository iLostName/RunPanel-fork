import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { rotateBadgeToken } from "@/services/badges/store";
import { invalidateBadges } from "@/services/badges/serve";
import { badgesView } from "@/services/badges/view";

type Params = { params: Promise<{ projectId: string }> };

/**
 * A new address for the project's badges: every one already pasted in a
 * README stops working at once — the cache is emptied with it — and answers
 * the same 404 as an address that never existed.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.badges.rotate", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    await rotateBadgeToken(projectId);
    invalidateBadges();
    return NextResponse.json(await badgesView(projectId, { canEdit: true, request }), { headers: { "Cache-Control": "no-store" } });
  });
}
