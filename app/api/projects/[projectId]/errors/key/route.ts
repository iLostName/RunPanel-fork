import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { rotateKey } from "@/services/errors/store";
import { errorsOwner, errorsView, readListQuery } from "@/services/errors/view";

type Params = { params: Promise<{ projectId: string }> };

/**
 * «Nuova chiave»: the old key stops at once — an app or a page still using
 * it gets 403 and an hour of silence. An app handed `SENTRY_DSN` by the panel
 * gets the new one at its next deploy or restart.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.errors.key", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;
    const db = await getDb();
    const project = await db
      .selectFrom("projects")
      .select(["id", "slug", "name", "environment_of", "environment", "runtime_type", "builder_config"])
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    await rotateKey(errorsOwner(project));
    const view = await errorsView(project, {
      canManage: true,
      canTriage: satisfies(denied.access, PROJECT_ACTIONS["errors.triage"]),
      query: readListQuery(request.nextUrl.searchParams),
      request,
    });
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  });
}
