import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { restoreAuditDetail } from "@/lib/env-history";
import { actorOf } from "@/services/actor-label";
import { groupName } from "@/services/env-history";
import { restoreVersion } from "@/services/env-writes";

type Params = { params: Promise<{ groupId: string; versionId: string }> };

/**
 * Put a group's variables back as one version had them: a save like
 * `PUT …/vars`, with its checks — references, names others read, the host
 * rule — as a new version. The answer says how many projects it reaches, for
 * the page to offer redeploying them.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requirePermission("variables");
  if (isDenied(denied)) return denied;
  const { groupId, versionId } = await params;
  const name = await groupName(groupId);
  if (name === null) return NextResponse.json({ error: "Gruppo non trovato" }, { status: 404 });

  const restored = await restoreVersion({
    owner: { scope: "group", groupId },
    versionId,
    principal: denied.principal,
    actor: await actorOf(denied.session),
  });
  if (!restored.ok) return restored.response;

  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "env-group.vars.restore",
    scope: "permission",
    scopeId: "variables",
    detail: `«${name}»: ${restoreAuditDetail(restored.from, restored.version, restored.changes)}`,
    request,
  });
  return NextResponse.json({
    success: true,
    version: restored.version,
    count: restored.count,
    changed: restored.changed,
    affected: restored.affected ?? 0,
  });
}
