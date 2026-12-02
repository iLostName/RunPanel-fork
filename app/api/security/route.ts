import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { trustedClientIp } from "@/lib/client-ip";
import { hostIsPrivate, type RequestContext } from "@/lib/host-security";
import { securityView } from "@/services/host-security/report";

/**
 * Salute › Sicurezza: the last security check of this server, worked out
 * again for this reader. The checks themselves run in the background
 * (`POST /api/security/check`, and every six hours): this answer never runs a
 * command.
 *
 * Whoever holds `diagnostics` sees the verdicts; the commands to paste and the
 * one-click fixes are in the answer for the owner only. The request itself is
 * part of the verdict on HTTP: a page that arrived in clear from outside says
 * so. A request another panel of the cluster forwarded says nothing about the
 * reader's own connection, so it is left out.
 */
export async function GET(request: NextRequest) {
  const ctx = await requirePermission("diagnostics");
  if (isDenied(ctx)) return ctx;

  const forwarded = ctx.session.sessionId.startsWith("cluster:");
  const proto = (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.nextUrl.protocol.replace(/:$/, "")).toLowerCase();
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host");
  const context: RequestContext | null = forwarded ? null : { insecure: proto === "http" && !hostIsPrivate(host), clientIp: trustedClientIp(request) };

  const view = await securityView({ owner: ctx.principal.isOwner, request: context });
  return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
}
