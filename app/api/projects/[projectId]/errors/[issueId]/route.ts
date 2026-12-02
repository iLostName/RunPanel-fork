import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { STATUS_LABEL, applyTriage } from "@/lib/error-rules";
import { errorTriageSchema } from "@/lib/validation";
import { deleteIssue, triageIssue } from "@/services/errors/store";
import { errorsOwner, issueDetail, readIssue } from "@/services/errors/view";
import { actorLabel } from "@/services/actor-label";

type Params = { params: Promise<{ projectId: string; issueId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

async function projectRow(projectId: string) {
  const db = await getDb();
  return db.selectFrom("projects").select(["id", "environment_of", "environment"]).where("id", "=", projectId).executeTakeFirst();
}

/**
 * One error of the app: its counts, the event shown (the newest, or
 * `?event=<id>`), the events kept and the deploy it came with. Every text in
 * it was cleaned before it was written (lib/error-scrub.ts).
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId, issueId } = await params;
  const denied = await requireProject(projectId, "logs");
  if (isDenied(denied)) return denied;
  const project = await projectRow(projectId);
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const detail = await issueDetail(errorsOwner(project), issueId, request.nextUrl.searchParams.get("event"));
  if (!detail) return NextResponse.json({ error: "Errore non trovato" }, { status: 404 });
  return NextResponse.json(
    {
      ...detail,
      canTriage: satisfies(denied.access, PROJECT_ACTIONS["errors.triage"]),
      canManage: satisfies(denied.access, PROJECT_ACTIONS.settings),
    },
    NO_STORE
  );
}

/** «Risolvi», «Risolvi al prossimo deploy», «Ignora», «Riapri»: whoever may operate the project. */
export async function PATCH(request: NextRequest, { params }: Params) {
  let detail: string | null = null;
  return withAudit(
    request,
    { category: "config", action: "project.errors.issue", scope: "project", scopeId: async () => (await params).projectId, detail: () => detail },
    async () => {
      const { projectId, issueId } = await params;
      const denied = await requireProject(projectId, "errors.triage");
      if (isDenied(denied)) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
      }
      const parsed = errorTriageSchema.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return NextResponse.json({ error: issue?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
      }
      const project = await projectRow(projectId);
      if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
      const owner = errorsOwner(project);
      const row = await readIssue(owner, issueId);
      if (!row) return NextResponse.json({ error: "Errore non trovato" }, { status: 404 });

      const change = applyTriage(parsed.data.action, await actorLabel(denied.session), Date.now());
      await triageIssue(owner, issueId, change);
      detail = `«${row.title.slice(0, 120)}»: ${STATUS_LABEL[change.status].toLowerCase()}${change.resolveOnDeploy ? " al prossimo deploy" : ""}`;
      const fresh = await issueDetail(owner, issueId, null);
      return NextResponse.json(
        {
          ...fresh,
          canTriage: true,
          canManage: satisfies(denied.access, PROJECT_ACTIONS.settings),
        },
        NO_STORE
      );
    }
  );
}

/** «Elimina»: the error with its events; the next event of it opens it again as new. */
export async function DELETE(request: NextRequest, { params }: Params) {
  let detail: string | null = null;
  return withAudit(
    request,
    { category: "config", action: "project.errors.delete", scope: "project", scopeId: async () => (await params).projectId, detail: () => detail },
    async () => {
      const { projectId, issueId } = await params;
      const denied = await requireProject(projectId, "settings");
      if (isDenied(denied)) return denied;
      const project = await projectRow(projectId);
      if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
      const owner = errorsOwner(project);
      const row = await readIssue(owner, issueId);
      if (!row || !(await deleteIssue(owner, issueId))) return NextResponse.json({ error: "Errore non trovato" }, { status: 404 });
      detail = `«${row.title.slice(0, 120)}»`;
      return NextResponse.json({ success: true });
    }
  );
}
