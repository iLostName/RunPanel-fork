import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb, nowIso } from "@/lib/db";
import { HeartbeatAccess, notFound } from "@/services/heartbeats/access";
import { getCheck, hashToken, newToken, sealToken, withCheck } from "@/services/heartbeats/store";
import { addressFor, viewFor } from "@/services/heartbeats/views";

type Params = { params: Promise<{ checkId: string }> };

/**
 * A new address for a check: the old one answers 404 from this moment, for
 * the next ping already. For an address that leaked — a log, a screenshot.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { checkId } = await params;
  const access = await HeartbeatAccess.load(ctx.principal);
  const row = await getCheck(checkId);
  if (!row || !access.sees(row)) return notFound();
  if (!access.manages(row.project_id)) {
    return NextResponse.json({ error: "Non hai il permesso per questa operazione" }, { status: 403 });
  }

  const token = newToken();
  await withCheck(checkId, async () => {
    const db = await getDb();
    await db
      .updateTable("heartbeat_checks")
      .set({ token_hash: hashToken(token), token_sealed: sealToken(token), updated_at: nowIso() })
      .where("id", "=", checkId)
      .execute();
  });
  await audit({
    userId: ctx.session.user.id,
    category: "config",
    action: "heartbeat.token",
    scope: row.project_id ? "project" : null,
    scopeId: row.project_id,
    detail: row.name,
    request,
  });

  const fresh = (await getCheck(checkId)) ?? row;
  return NextResponse.json({ check: await viewFor(fresh, access), address: await addressFor(request) });
}
