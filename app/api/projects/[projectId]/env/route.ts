import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { requireHostIfReaching } from "@/lib/host-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { ENV_CHANGED_MESSAGE, envRevision, formatEtag, ifMatchAllows, parseIfMatch } from "@/lib/env-revision";
import { envVarsSchema, envVarsIssueText } from "@/lib/validation";
import { actorOf } from "@/services/actor-label";
import { latestVersion } from "@/services/env-history";
import { auditEnvReveal } from "@/services/env-reveal";
import { listRevision, saveProjectVars, type EnvOwner } from "@/services/env-writes";

type Params = { params: Promise<{ projectId: string }> };

/**
 * A project's own variables.
 *
 * `GET` carries the list's revision as `ETag` (lib/env-revision.ts) and says
 * in `X-RunPanel-Revealed` whether the values are in clear, so a client that
 * writes them to a file never writes the mask. `PUT` takes that revision back
 * in `If-Match` and answers 412 without writing when the list moved since;
 * without the header it saves as it always did.
 */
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

  // The version before the rows, as `listRevision` reads them: see there.
  const latest = await latestVersion({ scope: "project", projectId });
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

  if (reveal && vars.length > 0) await auditEnvReveal(denied.session, request, projectId, "Variabili del progetto");

  // `?reveal=true` puts decrypted values in this body. Nothing between here and
  // the browser — a proxy, a service worker, the disk cache — should keep a copy.
  return NextResponse.json(vars, {
    headers: {
      "Cache-Control": "no-store",
      ETag: formatEtag(envRevision(latest, rows)),
      "X-RunPanel-Revealed": reveal ? "1" : "0",
    },
  });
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

    // The revision the client read. Checked here first, so a list that moved
    // is the answer before any check on the new values; and again inside the
    // write (services/env-writes.ts), where nothing can slip in between.
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    const owner: EnvOwner = { scope: "project", projectId };
    if (ifMatch !== null && !ifMatchAllows(ifMatch, await listRevision(await getDb(), owner))) {
      return NextResponse.json({ error: ENV_CHANGED_MESSAGE, code: "env_changed" }, { status: 412 });
    }

    // The checks on references, the write and its version: services/env-writes.ts,
    // where a restore from the history goes through the same checks.
    const saved = await saveProjectVars({
      principal: denied.principal,
      actor: await actorOf(denied.session),
      projectId,
      vars: parsed.data.vars,
      reason: "edit",
      ifMatch: ifMatch ?? undefined,
    });
    if (!saved.ok) return saved.response;

    // Who sent a revision gets the new one, to send with its next save.
    if (ifMatch === null) return NextResponse.json({ success: true, count: saved.count });
    return NextResponse.json(
      { success: true, count: saved.count },
      { headers: { ETag: formatEtag(await listRevision(await getDb(), owner)) } }
    );
  });
}
