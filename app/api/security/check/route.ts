import { NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { requestSecurityCheck } from "@/services/host-security/report";

/**
 * «Ricontrolla»: a new look at the machine, in the background. 202 at once;
 * the page asks `GET /api/security` until `lastAttemptAt` changes. At most one
 * a minute — apt and dnf are slow, and a button is easy to press twice. Not in
 * the activity log: looking changes nothing.
 */
export async function POST() {
  const ctx = await requirePermission("diagnostics");
  if (isDenied(ctx)) return ctx;

  const outcome = requestSecurityCheck();
  if (outcome.status === "too-soon") {
    return NextResponse.json(
      { error: `Un controllo è appena partito: riprova tra ${outcome.retryAfterSec} secondi.` },
      { status: 429, headers: { "Retry-After": String(outcome.retryAfterSec) } }
    );
  }
  return NextResponse.json({ running: true, started: outcome.status === "started" }, { status: 202 });
}
