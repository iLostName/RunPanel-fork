import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isDenied, requireProject, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { ciAction } from "@/services/ci-gate";

type Params = { params: Promise<{ deploymentId: string }> };

const bodySchema = z.object({ action: z.enum(["deploy-now", "cancel"]) });

/**
 * A push waiting for its CI, by hand (services/ci-gate.ts).
 *
 *   deploy-now  «Deploy adesso» on a row still waiting, or «Deploy comunque»
 *               on the last row skipped: the deploy of that commit starts,
 *               whatever the CI says. 409 when the branch has moved on.
 *   cancel      «Annulla»: the row stops waiting and reads as skipped.
 *
 * The `deploy` permission on the row's project, as for any deploy. A row of a
 * project this account cannot see answers like one that does not exist.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;

  const { deploymentId } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }

  const db = await getDb();
  const row = await db.selectFrom("deployments").selectAll().where("id", "=", deploymentId).executeTakeFirst();
  if (!row) return NextResponse.json({ error: "Deploy non trovato" }, { status: 404 });
  const allowed = await requireProject(row.project_id, "deploy");
  if (isDenied(allowed)) {
    return allowed.status === 404 ? NextResponse.json({ error: "Deploy non trovato" }, { status: 404 }) : allowed;
  }

  const { action } = parsed.data;
  const outcome = await ciAction(row, action);
  if (!outcome.ok) return NextResponse.json({ error: outcome.error }, { status: outcome.status });

  await audit({
    userId: allowed.session.user.id,
    category: "deploy",
    action: action === "deploy-now" ? "project.deploy.ci-now" : "project.deploy.ci-cancel",
    scope: "project",
    scopeId: row.project_id,
    detail: row.commit_sha?.slice(0, 7) ?? null,
    request,
  });

  return NextResponse.json(
    {
      deploymentId: outcome.deploymentId,
      status: outcome.status,
      message:
        action === "cancel"
          ? "Attesa annullata"
          : outcome.status === "queued"
            ? "Deploy in coda dopo l'operazione in corso"
            : "Deploy avviato",
    },
    { status: 202 }
  );
}
