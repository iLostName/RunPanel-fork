import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { requireHostIfReaching } from "@/lib/host-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { envVarsSchema, envVarsIssueText } from "@/lib/validation";
import { actorOf } from "@/services/actor-label";
import { saveProjectVars } from "@/services/env-writes";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;
  // Values in clear only for whoever manages the project; everyone else gets
  // the keys with masked values, whatever the query string asks for.
  const reveal =
    request.nextUrl.searchParams.get("reveal") === "true" && satisfies(denied.access, PROJECT_ACTIONS["env.reveal"]);

  const db = await getDb();
  const project = await db
    .selectFrom("projects")
    .select("id")
    .where("id", "=", projectId)
    .executeTakeFirst();

  if (!project) {
    return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  }

  const rows = await db
    .selectFrom("env_vars")
    .select(["id", "key", "value"])
    .where("project_id", "=", projectId)
    .orderBy("key")
    .execute();

  const vars = rows.map((row) => ({
    id: row.id,
    key: row.key,
    value: reveal ? decrypt(row.value) : "••••••••",
  }));

  // `?reveal=true` puts decrypted values in this body. Nothing between here and
  // the browser — a proxy, a service worker, the disk cache — should keep a copy.
  return NextResponse.json(vars, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.env", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "env.write");
    if (isDenied(denied)) return denied;
    const noHost = await requireHostIfReaching(denied.principal, projectId, "cambiare le variabili di un progetto che gira sull'host");
    if (noHost) return noHost;
    // A malformed body is a bad request, not a 500.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = envVarsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: envVarsIssueText(body, parsed.error.issues), details: parsed.error.issues },
        { status: 400 }
      );
    }

    // The checks on references, the write and its version: services/env-writes.ts,
    // where a restore from the history goes through the same checks.
    const saved = await saveProjectVars({
      principal: denied.principal,
      actor: await actorOf(denied.session),
      projectId,
      vars: parsed.data.vars,
      reason: "edit",
    });
    if (!saved.ok) return saved.response;

    return NextResponse.json({ success: true, count: saved.count });
  });
}
