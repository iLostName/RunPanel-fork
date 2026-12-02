import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { versionsCount } from "@/lib/env-history";
import { clearHistory, groupName, historyListResponse } from "@/services/env-history";

type Params = { params: Promise<{ groupId: string }> };

/**
 * The history of a shared group's variables (lib/env-history.ts): every save
 * that changed something, newest first, names only. Like everything about a
 * group, it needs the Variabili condivise permission.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const denied = await requirePermission("variables");
  if (isDenied(denied)) return denied;
  const { groupId } = await params;
  if ((await groupName(groupId)) === null) return NextResponse.json({ error: "Gruppo non trovato" }, { status: 404 });
  return historyListResponse({ scope: "group", groupId });
}

/** "Svuota la cronologia" of a group. Its variables are not touched. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requirePermission("variables");
  if (isDenied(denied)) return denied;
  const { groupId } = await params;
  const name = await groupName(groupId);
  if (name === null) return NextResponse.json({ error: "Gruppo non trovato" }, { status: 404 });
  const removed = await clearHistory({ scope: "group", groupId });
  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "env-group.history.clear",
    scope: "permission",
    scopeId: "variables",
    detail: `«${name}»: cronologia svuotata, ${versionsCount(removed)}`,
    request,
  });
  return NextResponse.json({ success: true, removed });
}
