import { NextRequest, NextResponse } from "next/server";
import { isBrowserSession } from "@/lib/auth";
import { isDenied, requireOwner, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { BROWSER_ONLY_MESSAGE, EMPTY_TRASH_CONFIRM } from "@/lib/trash";
import { emptyTrash } from "@/services/trash";
import { itemViews, visibleItems } from "@/services/trash/views";

/**
 * The trash of this server (lib/trash.ts): what was deleted in the last seven
 * days and can still come back.
 *
 * GET lists the entries this account manages — the permissions are the
 * project's or the database's, kept with its row until the purge. DELETE
 * empties it, for good: the owner's, from a browser only, with
 * `confirm=svuota`; it answers 202 and works in the background.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET() {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const items = await itemViews(await visibleItems(denied.principal));
  const measured = items.filter((item) => item.bytes !== null);
  return NextResponse.json(
    {
      items,
      // Unknown until every entry is measured: the page says «almeno» then.
      totalBytes: measured.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
      allMeasured: measured.length === items.length,
      canEmpty: denied.principal.isOwner && isBrowserSession(denied.session),
      // Deleting for good is for a browser: an API token or MCP never does it.
      canPurge: isBrowserSession(denied.session),
    },
    { headers: NO_STORE }
  );
}

export async function DELETE(request: NextRequest) {
  const denied = await requireOwner();
  if (isDenied(denied)) return denied;
  if (!isBrowserSession(denied.session)) {
    return NextResponse.json({ error: BROWSER_ONLY_MESSAGE, code: "browser_only" }, { status: 403 });
  }
  if (request.nextUrl.searchParams.get("confirm") !== EMPTY_TRASH_CONFIRM) {
    return NextResponse.json(
      { error: `Per svuotare il cestino scrivi «${EMPTY_TRASH_CONFIRM}» in confirm`, code: "confirm_required" },
      { status: 400 }
    );
  }
  const claimed = await emptyTrash(denied.session.user.id);
  await audit({
    userId: denied.session.user.id,
    category: "delete",
    action: "trash.empty",
    detail: claimed.length === 1 ? "1 voce eliminata per sempre" : `${claimed.length} voci eliminate per sempre`,
    request,
  });
  return NextResponse.json({ ok: true, items: claimed.length }, { status: 202 });
}
