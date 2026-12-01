import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { rotateBypass } from "@/services/maintenance";
import { applyMaintenance, maintenanceView } from "@/services/maintenance-view";

type Params = { params: Promise<{ projectId: string }> };

/**
 * A new secret link for planned maintenances. Whoever opened the old one sees
 * the maintenance again from their next page: the cookie it set no longer
 * matches. `settings`, like the page itself: it decides who sees the site
 * while it is closed.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.maintenance.bypass", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    const state = await rotateBypass(projectId);
    // The token is in the blocks only while a maintenance is on.
    const applied = state.planned.on ? await applyMaintenance(projectId) : null;
    const view = await maintenanceView(projectId, { canEdit: true, canOperate: satisfies(denied.access, PROJECT_ACTIONS.control) }, request, state);
    return NextResponse.json({ ...view, applied }, { headers: { "Cache-Control": "no-store" } });
  });
}
