import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { normalizeDesign } from "@/lib/maintenance-page";
import { maintenanceDesignSchema } from "@/lib/validation";
import { saveDesign } from "@/services/maintenance";
import { applyMaintenance, maintenanceView } from "@/services/maintenance-view";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The project's maintenance page: what nginx shows in its place when it does
 * not answer, or to everyone during a planned maintenance (`./planned`).
 *
 * Its own route rather than a field of `GET /api/projects/:id`: a logo and a
 * custom page can weigh a few hundred kilobytes, and the project page polls
 * its row. The secret link (`./bypass`) is only in the answer for whoever may
 * start a maintenance.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;
  const view = await maintenanceView(
    projectId,
    {
      canEdit: satisfies(denied.access, PROJECT_ACTIONS.settings),
      canOperate: satisfies(denied.access, PROJECT_ACTIONS.control),
    },
    request
  );
  return NextResponse.json(view, NO_STORE);
}

/** The look and the words, from the settings' save bar. nginx gets them at once. */
export async function PUT(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.maintenance", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = maintenanceDesignSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json(
        { error: issue?.message ?? "Dati non validi", field: issue?.path.join(".") ?? null, details: parsed.error.issues },
        { status: 400 }
      );
    }

    // Stored as the page reads it, through the same normaliser, so what the
    // settings show after saving is what nginx serves.
    const state = await saveDesign(projectId, normalizeDesign(parsed.data));
    const applied = await applyMaintenance(projectId);
    const view = await maintenanceView(projectId, { canEdit: true, canOperate: satisfies(denied.access, PROJECT_ACTIONS.control) }, request, state);
    return NextResponse.json({ ...view, applied }, NO_STORE);
  });
}
