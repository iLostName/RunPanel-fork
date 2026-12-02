import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { controlActionSchema } from "@/lib/validation";
import { controlProject } from "@/services/project-actions";

type Params = { params: Promise<{ projectId: string }> };

/**
 * Start, stop or restart a project. The operation is `controlProject`
 * (services/project-actions.ts), shared with the buttons on notifications and
 * the Telegram bot; this route checks the session, reads the body and answers
 * with what it says.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "deploy", action: "project.control", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "control");
    if (isDenied(denied)) return denied;
    // A malformed body is a bad request, not a 500.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = controlActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Azione non valida" }, { status: 400 });
    }

    const result = await controlProject(projectId, parsed.data.action);
    return NextResponse.json(result.body, { status: result.status });
  });
}
