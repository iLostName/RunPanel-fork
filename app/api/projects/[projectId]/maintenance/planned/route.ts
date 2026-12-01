import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { maintenancePlannedSchema } from "@/lib/validation";
import { loadMaintenance, setPlanned } from "@/services/maintenance";
import { applyMaintenance, maintenanceView } from "@/services/maintenance-view";

type Params = { params: Promise<{ projectId: string }> };

/**
 * Start, change or end a planned maintenance: every visitor gets the page,
 * the app answering or not, until it ends — except whoever opens the secret
 * link. An action rather than a setting, like stopping the app: `control`,
 * and it reaches nginx before the answer, which says whether it did.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = maintenancePlannedSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi" }, { status: 400 });
  }

  const { projectId } = await params;
  // One entry for starting and one for ending; a change to the note or the
  // expected end of a maintenance already on is the start entry again.
  return withAudit(request, { category: "config", action: parsed.data.on ? "project.maintenance.start" : "project.maintenance.end", scope: "project", scopeId: projectId }, async () => {
    const denied = await requireProject(projectId, "control");
    if (isDenied(denied)) return denied;
    const before = await loadMaintenance(projectId);
    if (!parsed.data.on && !before.planned.on) {
      return NextResponse.json({ error: "Non c'è nessuna manutenzione in corso" }, { status: 409 });
    }

    const state = await setPlanned(projectId, parsed.data);
    const applied = await applyMaintenance(projectId);
    const view = await maintenanceView(
      projectId,
      { canEdit: satisfies(denied.access, PROJECT_ACTIONS.settings), canOperate: true },
      request,
      state
    );
    return NextResponse.json({ ...view, applied }, { headers: { "Cache-Control": "no-store" } });
  });
}
