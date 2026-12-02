import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { copyView, serviceNames } from "@/services/data-copy";
import { getCopy } from "@/services/data-copy/store";
import { cancelDataCopy, copyLogTail } from "@/services/data-copy/run";

type Params = { params: Promise<{ projectId: string; copyId: string }> };

/**
 * One copy, to follow it: its step, how far, and at the end what the rules
 * did or why it stopped. `?log=1` adds the end of its log — the steps and
 * what the engines said, with every value they quoted taken out.
 *
 * DELETE stops it. Nothing written yet stays as it was; a destination it had
 * started to write is emptied, so it never holds half a copy. Once the whole
 * copy is written and checked there is nothing left to stop: 409 `finishing`.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId, copyId } = await params;
  const denied = await requireProject(projectId, "settings");
  if (isDenied(denied)) return denied;

  const row = await getCopy(copyId);
  if (!row || row.environment_id !== projectId) return NextResponse.json({ error: "Copia non trovata" }, { status: 404 });
  const view = copyView(row, await serviceNames([row.source_service_id, row.target_service_id]));
  const withLog = request.nextUrl.searchParams.get("log") === "1";
  return NextResponse.json({ ...view, ...(withLog ? { log: copyLogTail(row.id) } : {}) }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const { projectId, copyId } = await params;
  const denied = await requireProject(projectId, "settings");
  if (isDenied(denied)) return denied;

  const row = await getCopy(copyId);
  if (!row || row.environment_id !== projectId) return NextResponse.json({ error: "Copia non trovata" }, { status: 404 });
  const outcome = row.status === "running" ? cancelDataCopy(row.id) : "not_running";
  if (outcome === "finishing") {
    return NextResponse.json(
      { error: "La copia ha già scritto tutto ed è stata controllata: non c'è più niente da annullare.", code: "finishing" },
      { status: 409 }
    );
  }
  if (outcome !== "cancelling") {
    return NextResponse.json({ error: "La copia è già finita.", code: "not_running" }, { status: 409 });
  }
  await audit({
    userId: denied.session.user.id,
    category: "backup",
    action: "data-copy.cancel",
    scope: "project",
    scopeId: projectId,
    detail: "Annullata mentre era in corso",
    request,
  });
  return NextResponse.json({ ok: true, status: "cancelling" }, { status: 202 });
}
