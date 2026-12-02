import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { getDb } from "@/lib/db";
import { json, refusal } from "@/services/project-move/http";
import { checkMove } from "@/services/project-move/source";

type Params = { params: Promise<{ projectId: string }> };

/**
 * The check before a move to another server (lib/project-move.ts): what
 * blocks, what asks to be confirmed, what is fine — room, Docker and nginx
 * there, the port and the slug it gets, the variable groups it lacks, the
 * databases other projects read, the names and their DNS, the time in
 * maintenance — and the backup policies of that server. Touches nothing.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "move");
  if (isDenied(denied)) return denied;
  const target = request.nextUrl.searchParams.get("target") ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(target)) return NextResponse.json({ error: "Scegli il server di arrivo" }, { status: 400 });
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  try {
    return json(await checkMove(project, denied.session.user.id, target));
  } catch (err) {
    return refusal(err);
  }
}
