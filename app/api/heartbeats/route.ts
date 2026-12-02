import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireOwner, requireProject, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { GRACE_DEFAULT_SEC, MAX_CHECKS } from "@/lib/heartbeat-rules";
import { heartbeatCreateSchema } from "@/lib/validation";
import { HeartbeatAccess } from "@/services/heartbeats/access";
import { newCheckRow } from "@/services/heartbeats/store";
import { addressFor, heartbeatsList, viewFor } from "@/services/heartbeats/views";

/**
 * The checks of the cron jobs (Salute › Cron), and the projects' scheduled
 * tasks beside them, read-only.
 *
 * Whoever holds the Monitor sees every check; anyone else the checks of the
 * projects they can see — `?projectId=` narrows to one, for the project's
 * own page. A check's address is in the answer only for whoever manages it.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const projectId = request.nextUrl.searchParams.get("projectId");
  if (projectId) {
    const denied = await requireProject(projectId, "view");
    if (isDenied(denied)) return denied;
  }
  const access = await HeartbeatAccess.load(ctx.principal);
  return NextResponse.json(await heartbeatsList(access, request, projectId ?? undefined), {
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * A new check: its address is in the answer, to be copied into the crontab.
 * Attached to a project: whoever manages the project. Of its own: the owner.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = heartbeatCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }
  const data = parsed.data;
  const projectId = data.projectId ?? null;
  const denied = projectId ? await requireProject(projectId, "settings") : await requireOwner();
  if (isDenied(denied)) return denied;

  const db = await getDb();
  const count = await db
    .selectFrom("heartbeat_checks")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .executeTakeFirst();
  if (Number(count?.count ?? 0) >= MAX_CHECKS) {
    return NextResponse.json({ error: `Il pannello tiene al massimo ${MAX_CHECKS} controlli dei cron` }, { status: 409 });
  }

  const { row } = newCheckRow({
    name: data.name,
    projectId,
    scheduleKind: data.scheduleKind,
    periodSec: data.periodSec ?? null,
    cron: data.cron ?? null,
    timezone: data.timezone ?? null,
    graceSec: data.graceSec ?? GRACE_DEFAULT_SEC,
    createdBy: ctx.session.user.id,
  });
  await db.insertInto("heartbeat_checks").values(row).execute();
  await audit({
    userId: ctx.session.user.id,
    category: "config",
    action: "heartbeat.create",
    scope: projectId ? "project" : null,
    scopeId: projectId,
    detail: row.name,
    request,
  });

  const access = await HeartbeatAccess.load(ctx.principal);
  return NextResponse.json({ check: await viewFor(row, access), address: await addressFor(request) }, { status: 201 });
}
