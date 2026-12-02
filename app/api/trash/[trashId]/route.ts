import { NextRequest, NextResponse } from "next/server";
import { isBrowserSession } from "@/lib/auth";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { BROWSER_ONLY_MESSAGE } from "@/lib/trash";
import { startPurge } from "@/services/trash";
import { getItem } from "@/services/trash/store";
import { canManageItem, itemViews } from "@/services/trash/views";

/**
 * One entry of the trash. GET is what the page polls after a restore or a
 * purge; once a purge is over the entry is gone, and the answer is 404.
 *
 * DELETE deletes it for good now, as the sweep would on its date — exactly
 * what deleting did before the trash. From a browser only, with `confirm`
 * the entry's name; 202, then the entry disappears.
 */

type Params = { params: Promise<{ trashId: string }> };

const NO_STORE = { "Cache-Control": "no-store" } as const;
const notFound = () => NextResponse.json({ error: "Voce del cestino non trovata" }, { status: 404 });

export async function GET(_request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const { trashId } = await params;
  const item = await getItem(trashId);
  // Whoever does not manage it is told it does not exist, like a project they cannot see.
  if (!item || !(await canManageItem(denied.principal, item))) return notFound();
  const [view] = await itemViews([item]);
  return NextResponse.json({ item: view, canPurge: isBrowserSession(denied.session) }, { headers: NO_STORE });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const { trashId } = await params;
  const item = await getItem(trashId);
  if (!item || !(await canManageItem(denied.principal, item))) return notFound();
  if (!isBrowserSession(denied.session)) {
    return NextResponse.json({ error: BROWSER_ONLY_MESSAGE, code: "browser_only" }, { status: 403 });
  }
  if (request.nextUrl.searchParams.get("confirm") !== item.name) {
    return NextResponse.json(
      { error: "Per eliminare per sempre scrivi in confirm il nome della voce", code: "confirm_required" },
      { status: 400 }
    );
  }
  // The purge writes the activity log when it is done, with who asked.
  const started = await startPurge(item, denied.session.user.id);
  if (!started.ok) return NextResponse.json({ error: started.error }, { status: started.status });
  return NextResponse.json({ ok: true, id: item.id, state: "purging" }, { status: 202 });
}
