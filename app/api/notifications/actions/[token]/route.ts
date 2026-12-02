import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject, requireUser } from "@/lib/auth-guard";
import { getDb } from "@/lib/db";
import { restartOutcome, shortSha } from "@/lib/notify-actions";
import { readAction, stateOf, type ActionRecord } from "@/services/notify/actions";
import { runAction } from "@/services/notify/run-action";

/**
 * A button of a push notification (lib/notify-actions.ts), by its token.
 *
 *   GET   what it would do, for the confirmation on the project's page, and
 *         for a restart already asked, how it went (`state`)
 *   POST  do it: 202 { status, deploymentId?, message }; 410 when it was used
 *         or expired, 403 when it is another account's
 *
 * The token is bound to the account of the device it went to, and this wants
 * that account's session as well: a token copied from a lock screen does
 * nothing without it. The buttons of a Telegram message are pressed in
 * Telegram, never here.
 */

type Params = { params: Promise<{ token: string }> };

const notFound = () => NextResponse.json({ error: "Azione non trovata" }, { status: 404 });

async function ownAction(token: string, userId: string): Promise<ActionRecord | NextResponse> {
  const record = await readAction(token);
  if (!record || record.channel_id || !record.project_id) return notFound();
  if (record.user_id && record.user_id !== userId) {
    return NextResponse.json({ error: "Questo bottone è di un altro account" }, { status: 403 });
  }
  return record;
}

export async function GET(_request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { token } = await params;
  const record = await ownAction(token, ctx.session.user.id);
  if (record instanceof NextResponse) return record;
  const visible = await requireProject(record.project_id!, "view");
  if (isDenied(visible)) return visible;

  const db = await getDb();
  const project = await db.selectFrom("projects").select(["id", "name"]).where("id", "=", record.project_id!).executeTakeFirst();
  if (!project) return notFound();
  const subject = record.commit_sha
    ? await db
        .selectFrom("deployments")
        .select("commit_message")
        .where("project_id", "=", project.id)
        .where("commit_sha", "=", record.commit_sha)
        .where("commit_message", "is not", null)
        .orderBy("started_at", "desc")
        .limit(1)
        .executeTakeFirst()
    : undefined;

  const state = stateOf(record);
  const outcome = record.result === "ok" ? "done" : record.result === "failed" ? "failed" : record.used_at ? "running" : null;
  return NextResponse.json(
    {
      kind: record.kind,
      project: { id: project.id, name: project.name },
      commit: record.commit_sha
        ? {
            sha: record.commit_sha,
            short: shortSha(record.commit_sha),
            subject: subject?.commit_message?.split("\n")[0]?.trim().slice(0, 120) || null,
          }
        : null,
      expiresAt: record.expires_at,
      usable: state === "open",
      used: state === "used",
      expired: state === "expired",
      state: record.kind === "restart" ? outcome : null,
      message: record.kind === "restart" && outcome ? restartOutcome(project.name, outcome) : null,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(_request: NextRequest, { params }: Params) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const { token } = await params;
  const record = await ownAction(token, ctx.session.user.id);
  if (record instanceof NextResponse) return record;

  const result = await runAction(record, { userId: ctx.session.user.id, principal: ctx.principal, via: "da una notifica push" });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  if (result.kind === "restart") {
    // Answered now; the device asks again for the outcome, written on the row.
    void result.done.catch(() => undefined);
    return NextResponse.json({ status: "started", message: restartOutcome(result.name, "running") }, { status: 202 });
  }
  return NextResponse.json(
    {
      status: result.status,
      deploymentId: result.deploymentId,
      message: result.status === "queued" ? "Deploy in coda dopo l'operazione in corso" : "Deploy avviato",
    },
    { status: 202 }
  );
}
