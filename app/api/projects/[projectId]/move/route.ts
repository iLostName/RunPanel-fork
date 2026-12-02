import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { getDb } from "@/lib/db";
import { json, refusal } from "@/services/project-move/http";
import { startMove, viewOf } from "@/services/project-move/source";
import { latestMoveOf } from "@/services/project-move/store";

type Params = { params: Promise<{ projectId: string }> };

/**
 * The project's move to another server of the cluster, the last one, either
 * way: here it leaves (`direction: out`), or it arrives (`in`). The steps,
 * the time in maintenance, the records to change; for expert mode, the
 * journal, the archive's size and sha256, the records before and after.
 * Never a value or a password.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;
  const move = await latestMoveOf(projectId);
  return json({ move: move ? viewOf(move, true) : null });
}

const startSchema = z.object({
  target: z.string().min(1).max(64),
  confirm: z.string().max(200),
  accept: z.array(z.string().max(300)).max(200).default([]),
  dns: z.enum(["cloudflare", "manual"]).nullable().optional(),
  backupPolicyId: z.string().max(64).nullable().optional(),
});

/**
 * Move the project to another server of the cluster. The check runs again
 * first: anything that blocks refuses it, every warning must be in
 * `accept`, and `confirm` is the project's name. Answers 202 with the move's
 * id; `GET` follows it. The same permission as deleting the project, which
 * the end of the move does here: into the trash, for seven days.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "move");
  if (isDenied(denied)) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = startSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi" }, { status: 400 });
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  try {
    const { moveId } = await startMove(project, { principal: denied.principal, userId: denied.session.user.id }, parsed.data);
    return json({ moveId }, 202);
  } catch (err) {
    return refusal(err);
  }
}
