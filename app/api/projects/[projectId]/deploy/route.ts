import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { deployRequestSchema } from "@/lib/validation";
import { requestDeploy } from "@/services/project-actions";

type Params = { params: Promise<{ projectId: string }> };

/**
 * Deploy, re-build, or deploy one commit and stay there. The operation is
 * `requestDeploy` (services/project-actions.ts), shared with the buttons on
 * notifications and the Telegram bot; this route checks the session, reads
 * the body and answers with what it says.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "deploy", action: "project.deploy", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "deploy");
    if (isDenied(denied)) return denied;

    // An empty body is how the Deploy button has always asked, so it stays valid.
    let body: unknown = {};
    try {
      body = await request.json();
    } catch { /* no body, or not JSON — the schema's defaults cover it */ }

    const parsed = deployRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Dati non validi", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const result = await requestDeploy(projectId, {
      mode: parsed.data.mode,
      commitSha: parsed.data.commitSha ?? null,
      waitForCi: parsed.data.waitForCi === true,
    });
    return NextResponse.json(result.body, { status: result.status });
  });
}
