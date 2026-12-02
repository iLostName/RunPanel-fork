import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireOwner } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb } from "@/lib/db";

/** Take an accepted risk back: the item counts as «da sistemare» again. Owner only. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ ackId: string }> }) {
  const ctx = await requireOwner();
  if (isDenied(ctx)) return ctx;
  const { ackId } = await params;

  const db = await getDb();
  const row = await db.selectFrom("security_acks").selectAll().where("id", "=", ackId).executeTakeFirst();
  if (!row) return NextResponse.json({ error: "Rischio accettato non trovato" }, { status: 404 });
  await db.deleteFrom("security_acks").where("id", "=", ackId).execute();

  await audit({
    userId: ctx.session.user.id,
    category: "config",
    action: "security.unack",
    scope: "permission",
    scopeId: "diagnostics",
    detail: row.subject ? `${row.check_id} ${row.subject}` : row.check_id,
    request,
  });
  return NextResponse.json({ success: true });
}
