import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireOwner } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { securityFixSchema } from "@/lib/validation";
import { applySecurityFix } from "@/services/host-security/fix";

/**
 * «Correggi» on Salute › Sicurezza: the data folder's modes, fail2ban, the
 * automatic updates. Owner only — the page has already asked for a
 * confirmation that said what would happen. 409 when it is not needed or not
 * possible, without root for the two that touch the system. A new check
 * starts behind it, so the page shows the result.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireOwner();
  if (isDenied(ctx)) return ctx;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = securityFixSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }

  const outcome = await applySecurityFix(parsed.data.fix);
  if (!outcome.ok) return NextResponse.json({ error: outcome.error }, { status: outcome.status });

  await audit({
    userId: ctx.session.user.id,
    category: "system",
    action: "security.fix",
    scope: "permission",
    scopeId: "diagnostics",
    detail: parsed.data.fix,
    request,
  });
  return NextResponse.json({ ok: true, message: outcome.message, checking: true });
}
