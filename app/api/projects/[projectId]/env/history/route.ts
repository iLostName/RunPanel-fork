import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { versionsCount } from "@/lib/env-history";
import { clearHistory, historyListResponse } from "@/services/env-history";

type Params = { params: Promise<{ projectId: string }> };

/**
 * The history of a project's own variables (lib/env-history.ts): every save
 * that changed something, newest first, with who, when and which names —
 * never a value. Whoever may read the variables' names may read it.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;
  return historyListResponse({ scope: "project", projectId });
}

/**
 * "Svuota la cronologia": a value taken out of the variables stays in the
 * versions until they go, and this is how a secret that must not stay
 * anywhere goes now. The variables themselves are not touched.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.write");
  if (isDenied(denied)) return denied;
  const removed = await clearHistory({ scope: "project", projectId });
  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "project.env.history.clear",
    scope: "project",
    scopeId: projectId,
    detail: `Cronologia svuotata: ${versionsCount(removed)}`,
    request,
  });
  return NextResponse.json({ success: true, removed });
}
