import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { noteCreateSchema } from "@/lib/validation";
import { createNote, listNotes, notesOwner, type NotesFilter } from "@/services/project-notes";
import { actorLabel } from "@/services/actor-label";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * A project's notes — what to fix, what to add — for its people and for an AI
 * assistant (see lib/project-notes.ts). An environment answers with its
 * production's notes.
 *
 * Reading needs to see the project. Writing needs to manage it: a note is an
 * instruction an assistant will act on in the project's code, so it carries
 * the weight of changing the project's settings.
 *
 *   ?status=pending   what is still to do (open, doing, question)
 *   ?status=done      what is done
 *   (nothing)         everything
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;

  const db = await getDb();
  const project = await db.selectFrom("projects").select(["id", "name", "environment_of"]).where("id", "=", projectId).executeTakeFirst();
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });

  const asked = request.nextUrl.searchParams.get("status");
  const filter: NotesFilter = asked === "pending" || asked === "done" ? asked : "all";
  const notes = await listNotes(project, filter);
  return NextResponse.json(
    {
      projectId: notesOwner(project),
      notes,
      canEdit: satisfies(denied.access, PROJECT_ACTIONS.settings),
    },
    NO_STORE
  );
}

export async function POST(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.note.create", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = noteCreateSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json({ error: issue?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
    }

    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });

    const result = await createNote(project, parsed.data, await actorLabel(denied.session));
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result.note, { status: 201 });
  });
}
