import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { requireHostIfReaching } from "@/lib/host-guard";
import { audit } from "@/lib/audit";
import { restoreAuditDetail } from "@/lib/env-history";
import { actorOf } from "@/services/actor-label";
import { restoreVersion } from "@/services/env-writes";

type Params = { params: Promise<{ projectId: string; versionId: string }> };

/** Put "Variabili delle anteprime" back as one version had them: a save like `PUT …/previews/env`, as a new version. */
export async function POST(request: NextRequest, { params }: Params) {
  const { projectId, versionId } = await params;
  const denied = await requireProject(projectId, "env.write");
  if (isDenied(denied)) return denied;
  const noHost = await requireHostIfReaching(denied.principal, projectId, "cambiare le variabili di un progetto che gira sull'host");
  if (noHost) return noHost;

  const restored = await restoreVersion({
    owner: { scope: "previews", projectId },
    versionId,
    principal: denied.principal,
    actor: await actorOf(denied.session),
  });
  if (!restored.ok) return restored.response;

  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "project.previews.env.restore",
    scope: "project",
    scopeId: projectId,
    detail: restoreAuditDetail(restored.from, restored.version, restored.changes),
    request,
  });
  return NextResponse.json({ success: true, version: restored.version, count: restored.count, changed: restored.changed });
}
