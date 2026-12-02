import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireOwner } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb, nowIso } from "@/lib/db";
import { generateId } from "@/lib/utils";
import { securityAckSchema } from "@/lib/validation";

/**
 * «Accetta il rischio»: an item of the security check that is meant to be the
 * way it is — a port that has to be open, a tool that mounts Docker's socket.
 * It moves to «Accettati» with the owner's note and no longer counts, nor is
 * it announced. Owner only. The same check and subject again replaces the
 * note: there is one acceptance per pair.
 */
export async function PUT(request: NextRequest) {
  const ctx = await requireOwner();
  if (isDenied(ctx)) return ctx;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = securityAckSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }
  const { check, subject, note } = parsed.data;

  const db = await getDb();
  const now = nowIso();
  await db
    .insertInto("security_acks")
    .values({ id: generateId(), check_id: check, subject, note, user_id: ctx.session.user.id, created_at: now })
    .onConflict((oc) => oc.columns(["check_id", "subject"]).doUpdateSet({ note, user_id: ctx.session.user.id }))
    .execute();
  const row = await db
    .selectFrom("security_acks")
    .selectAll()
    .where("check_id", "=", check)
    .where("subject", "=", subject)
    .executeTakeFirstOrThrow();

  await audit({
    userId: ctx.session.user.id,
    category: "config",
    action: "security.ack",
    scope: "permission",
    scopeId: "diagnostics",
    detail: subject ? `${check} ${subject}` : check,
    request,
  });
  return NextResponse.json({
    ack: { id: row.id, check: row.check_id, subject: row.subject, note: row.note, by: ctx.session.user.email, at: row.created_at },
  });
}
