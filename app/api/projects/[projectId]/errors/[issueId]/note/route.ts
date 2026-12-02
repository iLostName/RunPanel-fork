import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { HDR_MEMBER } from "@/lib/cluster-sign";
import { panelBaseUrl } from "@/lib/panel-url";
import { createErrorNote } from "@/services/errors/note";
import { errorsOwner, issueDetail } from "@/services/errors/view";
import { actorLabel } from "@/services/actor-label";

type Params = { params: Promise<{ projectId: string; issueId: string }> };

/**
 * «Crea un appunto»: a «fix» note in the project's Appunti, signed by whoever
 * pressed it, as the notes route signs one, with the error's title, where it
 * happens, the app's frames nearest it and the link back — ready for an AI
 * assistant. One open note per error: asked again, the same note comes back
 * (200 instead of 201, `existing: true`). Recorded as `project.note.create`,
 * like any note.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.note.create", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId, issueId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;
    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "environment_of", "environment"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    const detail = await issueDetail(errorsOwner(project), issueId, null);
    if (!detail) return NextResponse.json({ error: "Errore non trovato" }, { status: 404 });

    // Through another panel of the cluster the request's own host is this
    // server as that panel reaches it: only a configured address is honest then.
    const base = await panelBaseUrl(request.headers.get(HDR_MEMBER) ? undefined : request);
    const link = base ? `${base.origin}/projects/${projectId}?tab=errors&issue=${encodeURIComponent(issueId)}` : null;
    const result = await createErrorNote(project, detail, link, await actorLabel(denied.session));
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ note: result.note, existing: result.existing === true }, { status: result.existing ? 200 : 201 });
  });
}
