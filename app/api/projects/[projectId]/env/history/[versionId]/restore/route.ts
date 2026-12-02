import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { requireHostIfReaching } from "@/lib/host-guard";
import { audit } from "@/lib/audit";
import { restoreAuditDetail } from "@/lib/env-history";
import { actorOf } from "@/services/actor-label";
import { restoreVersion } from "@/services/env-writes";

type Params = { params: Promise<{ projectId: string; versionId: string }> };

/**
 * Put a project's variables back as they were after one version. A save like
 * any other — the same permission, the host rule, the checks on references,
 * so a version cannot bring back a reference its restorer could not type —
 * recorded as a new version that says which one it restored. Applies from
 * the next deploy or restart.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { projectId, versionId } = await params;
  const denied = await requireProject(projectId, "env.write");
  if (isDenied(denied)) return denied;
  const noHost = await requireHostIfReaching(denied.principal, projectId, "cambiare le variabili di un progetto che gira sull'host");
  if (noHost) return noHost;

  const restored = await restoreVersion({
    owner: { scope: "project", projectId },
    versionId,
    principal: denied.principal,
    actor: await actorOf(denied.session),
  });
  if (!restored.ok) return restored.response;

  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "project.env.restore",
    scope: "project",
    scopeId: projectId,
    detail: restoreAuditDetail(restored.from, restored.version, restored.changes),
    request,
  });
  return NextResponse.json({ success: true, version: restored.version, count: restored.count, changed: restored.changed });
}
