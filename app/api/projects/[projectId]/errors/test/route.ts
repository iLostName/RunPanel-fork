import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { readSource } from "@/services/errors/store";
import { sendTestError } from "@/services/errors/test-event";
import { errorsOwner } from "@/services/errors/view";

type Params = { params: Promise<{ projectId: string }> };

/**
 * «Manda un errore di prova»: posted by the panel to its own address for the
 * SDKs, with the project's key, so it goes through every check an app's
 * error goes through. Returns { ok, issueId, eventId }.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.errors.test", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;
    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "environment_of", "environment"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    const source = await readSource(errorsOwner(project));
    if (!source || source.enabled !== 1) {
      return NextResponse.json({ error: "La raccolta è spenta: accendila prima di mandare un errore di prova" }, { status: 409 });
    }
    const outcome = await sendTestError(project, source);
    if (!outcome.ok) return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    return NextResponse.json({ ok: true, issueId: outcome.issueId, eventId: outcome.eventId });
  });
}
