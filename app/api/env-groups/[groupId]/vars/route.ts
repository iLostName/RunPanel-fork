import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { envVarsIssueText, envVarsSchema } from "@/lib/validation";
import { actorOf } from "@/services/actor-label";
import { saveGroupVars } from "@/services/env-writes";

type Params = { params: Promise<{ groupId: string }> };

/**
 * Replace every variable of a group, as the project variables are replaced.
 *
 * Refused, before anything is written (services/env-writes.ts, where a
 * restore from the history goes through the same checks):
 * - a reference written wrong, to something missing, to something the writer
 *   could not read, or one that closes a loop;
 * - removing a name another group or a project still reads by reference;
 * - without "Accesso all'host", any change reaching a project that runs on
 *   the host.
 * Projects pick the change up at their next deploy or restart; the answer
 * says how many that is, for the page to offer redeploying them.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "env-group.vars", scope: "permission", scopeId: "variables" }, async () => {
    const denied = await requirePermission("variables");
    if (isDenied(denied)) return denied;
    const { groupId } = await params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = envVarsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: envVarsIssueText(body, parsed.error.issues), details: parsed.error.issues }, { status: 400 });
    }

    const saved = await saveGroupVars({
      principal: denied.principal,
      actor: await actorOf(denied.session),
      groupId,
      vars: parsed.data.vars,
      reason: "edit",
    });
    if (!saved.ok) return saved.response;

    return NextResponse.json({
      success: true,
      count: saved.count,
      changed: saved.changed,
      affected: saved.affected ?? 0,
    });
  });
}
