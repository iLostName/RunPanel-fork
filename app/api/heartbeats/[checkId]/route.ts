import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb, nowIso } from "@/lib/db";
import type { HeartbeatChecksTable } from "@/lib/db/schema";
import { resumeCheck } from "@/lib/heartbeat-rules";
import { heartbeatUpdateSchema } from "@/lib/validation";
import { HeartbeatAccess, notFound } from "@/services/heartbeats/access";
import { dueFor, getCheck, patchOf, recordOf, withCheck } from "@/services/heartbeats/store";
import { addressFor, viewFor } from "@/services/heartbeats/views";

type Params = { params: Promise<{ checkId: string }> };

const forbidden = () => NextResponse.json({ error: "Non hai il permesso per questa operazione" }, { status: 403 });

/** One check, for whoever may see it; its address only for whoever manages it. */
export async function GET(request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { checkId } = await params;
  const row = await getCheck(checkId);
  const access = await HeartbeatAccess.load(ctx.principal);
  if (!row || !access.sees(row)) return notFound();
  return NextResponse.json({ check: await viewFor(row, access), address: await addressFor(request) }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Change a check: its name, its project, its schedule, its tolerance, or
 * pause and resume it (`paused`). Only what is sent is written. A new
 * schedule, like a resume, gives the next ping a whole period from now: the
 * old deadline belonged to the old schedule.
 */
export async function PATCH(request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { checkId } = await params;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = heartbeatUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }
  const data = parsed.data;

  const access = await HeartbeatAccess.load(ctx.principal);
  const current = await getCheck(checkId);
  if (!current || !access.sees(current)) return notFound();
  if (!access.manages(current.project_id)) return forbidden();
  if (data.projectId !== undefined && data.projectId !== current.project_id) {
    // Another project: it must be there, visible, and managed by this account.
    if (data.projectId !== null && (!access.projectExists(data.projectId) || !access.seesProject(data.projectId))) {
      return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    }
    if (!access.manages(data.projectId)) return forbidden();
  }

  const scheduleKind = data.scheduleKind ?? current.schedule_kind;
  const periodSec = data.periodSec !== undefined ? data.periodSec : current.period_sec;
  const cron = data.cron !== undefined ? data.cron : current.cron;
  if (scheduleKind === "period" && !periodSec) {
    return NextResponse.json({ error: "Scegli ogni quanto deve chiamare" }, { status: 400 });
  }
  if (scheduleKind === "cron" && !cron) {
    return NextResponse.json({ error: "Scrivi quando gira, come una riga di crontab" }, { status: 400 });
  }

  const result = await withCheck(checkId, async () => {
    const row = await getCheck(checkId);
    if (!row) return null;
    const patch: Partial<HeartbeatChecksTable> = { updated_at: nowIso() };
    if (data.name !== undefined) patch.name = data.name;
    if (data.projectId !== undefined) patch.project_id = data.projectId;
    if (data.graceSec !== undefined) patch.grace_sec = data.graceSec;

    const scheduleChanged =
      scheduleKind !== row.schedule_kind ||
      (scheduleKind === "period" && periodSec !== row.period_sec) ||
      (scheduleKind === "cron" && (cron !== row.cron || (data.timezone !== undefined && data.timezone !== row.timezone)));
    if (scheduleChanged) {
      patch.schedule_kind = scheduleKind;
      patch.period_sec = scheduleKind === "period" ? periodSec : null;
      patch.cron = scheduleKind === "cron" ? cron : null;
      patch.timezone = scheduleKind === "cron" ? (data.timezone !== undefined ? data.timezone : row.timezone) : null;
    }

    const now = Date.now();
    const next = { ...row, ...patch } as HeartbeatChecksTable;
    const due = await dueFor(next);
    const record = recordOf(next);
    const pausing = data.paused === true && row.paused !== 1;
    const resuming = data.paused === false && row.paused === 1;
    if (pausing) Object.assign(patch, patchOf({ ...record, paused: true }));
    else if (resuming) Object.assign(patch, patchOf(resumeCheck(record, now, due)));
    else if (scheduleChanged && record.status !== "down" && record.lastPingAt !== null) {
      Object.assign(patch, patchOf({ ...record, dueAt: due(now) }));
    }

    const db = await getDb();
    await db.updateTable("heartbeat_checks").set(patch).where("id", "=", row.id).execute();
    return { row: (await getCheck(row.id)) ?? next, pausing, resuming, edited: Object.keys(data).some((key) => key !== "paused") };
  });
  if (!result) return notFound();

  const userId = ctx.session.user.id;
  const scope = result.row.project_id ? ("project" as const) : null;
  if (result.pausing || result.resuming) {
    await audit({
      userId,
      category: "config",
      action: "heartbeat.pause",
      scope,
      scopeId: result.row.project_id,
      detail: `${result.row.name}: ${result.pausing ? "in pausa" : "ripreso"}`,
      request,
    });
  }
  if (result.edited) {
    await audit({ userId, category: "config", action: "heartbeat.update", scope, scopeId: result.row.project_id, detail: result.row.name, request });
  }

  return NextResponse.json({ check: await viewFor(result.row, access) });
}

/** Delete a check and its pings. Its address answers 404 from now on. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { checkId } = await params;
  const access = await HeartbeatAccess.load(ctx.principal);
  const row = await getCheck(checkId);
  if (!row || !access.sees(row)) return notFound();
  if (!access.manages(row.project_id)) return forbidden();

  await withCheck(checkId, async () => {
    const db = await getDb();
    await db.deleteFrom("heartbeat_checks").where("id", "=", checkId).execute();
  });
  await audit({
    userId: ctx.session.user.id,
    category: "config",
    action: "heartbeat.delete",
    scope: row.project_id ? "project" : null,
    scopeId: row.project_id,
    detail: row.name,
    request,
  });
  return NextResponse.json({ ok: true });
}
