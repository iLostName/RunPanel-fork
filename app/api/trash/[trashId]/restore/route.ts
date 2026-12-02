import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { startRestore } from "@/services/trash";
import { getItem } from "@/services/trash/store";
import { canManageItem } from "@/services/trash/views";

/**
 * «Ripristina»: an entry of the trash back as it was — settings, addresses
 * still free, databases, and the app started again if it was running. No
 * build: images, version folders and checkout stayed. Answers 202 at once;
 * `GET /api/trash/{id}` says `restored` with what could not come back
 * (`outcome`), or `failed` with why.
 */

type Params = { params: Promise<{ trashId: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const { trashId } = await params;
  const item = await getItem(trashId);
  if (!item || !(await canManageItem(denied.principal, item))) {
    return NextResponse.json({ error: "Voce del cestino non trovata" }, { status: 404 });
  }
  const started = await startRestore(item);
  if (!started.ok) return NextResponse.json({ error: started.error }, { status: started.status });
  await audit({
    userId: denied.session.user.id,
    category: "delete",
    action: item.kind === "service" ? "service.restore" : "project.restore",
    scope: item.kind === "service" ? "service" : "project",
    scopeId: item.ref_id,
    detail: `«${item.name}» ripristinato dal cestino`,
    request,
  });
  return NextResponse.json({ ok: true, id: item.id, state: "restoring" }, { status: 202 });
}
