import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { HeartbeatAccess, notFound } from "@/services/heartbeats/access";
import { getCheck, listPings } from "@/services/heartbeats/store";

type Params = { params: Promise<{ checkId: string }> };

/**
 * The last hundred pings of a check, newest first. What a POST carried is in
 * `body` only for whoever may read the project's logs — a script prints what
 * it prints — and for a check of its own only for the owner; the others see
 * that there was some (`hasBody`).
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { checkId } = await params;
  const access = await HeartbeatAccess.load(ctx.principal);
  const row = await getCheck(checkId);
  if (!row || !access.sees(row)) return notFound();
  const bodies = access.readsBodies(row);
  return NextResponse.json({ pings: await listPings(row.id, bodies), bodies }, { headers: { "Cache-Control": "no-store" } });
}
