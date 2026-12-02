import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { noteUpdateSchema } from "@/lib/validation";
import { deleteNote, updateNote } from "@/services/project-notes";
import { actorLabel } from "@/services/actor-label";

type Params = { params: Promise<{ projectId: string; noteId: string }> };

/**
 * One note: its text, its kind, its state and the reply on it. The panel and
 * the assistant change it the same way — the assistant marks it `doing` when
 * it starts, and `done` or `question` with a reply when it is through.
 */
export async function PATCH(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.note.update", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId, noteId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = noteUpdateSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json({ error: issue?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
    }

    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });

    const result = await updateNote(project, noteId, parsed.data, await actorLabel(denied.session));
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result.note);
  });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.note.delete", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId, noteId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });

    if (!(await deleteNote(project, noteId))) return NextResponse.json({ error: "Appunto non trovato" }, { status: 404 });
    return NextResponse.json({ success: true });
  });
}
