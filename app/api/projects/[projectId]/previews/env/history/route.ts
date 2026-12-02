import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { versionsCount } from "@/lib/env-history";
import { clearHistory, historyListResponse } from "@/services/env-history";

type Params = { params: Promise<{ projectId: string }> };

/** The history of "Variabili delle anteprime", as the project's own: names only. */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;
  return historyListResponse({ scope: "previews", projectId });
}

/** Empty it. The variables themselves are not touched. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.write");
  if (isDenied(denied)) return denied;
  const removed = await clearHistory({ scope: "previews", projectId });
  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "project.previews.env.history.clear",
    scope: "project",
    scopeId: projectId,
    detail: `Cronologia svuotata: ${versionsCount(removed)}`,
    request,
  });
  return NextResponse.json({ success: true, removed });
}
