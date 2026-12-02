import { getDb, nowIso } from "@/lib/db";
import type { ProjectNotesTable, ProjectsTable } from "@/lib/db/schema";
import {
  applyNoteChange,
  compareNotes,
  isNoteKind,
  isNoteStatus,
  NOTES_PER_PROJECT_MAX,
  PANEL_AUTHOR,
  PENDING_STATUSES,
  type Note,
  type NoteKind,
  type NoteStatus,
} from "@/lib/project-notes";
import { originKind, parseNoteMeta } from "@/lib/deploy-notes";
import { generateId } from "@/lib/utils";

/**
 * A project's notes in the store — see `lib/project-notes.ts` for what they
 * are and the rules of their states.
 *
 * Notes belong to the production project: a staging copy or a preview is the
 * same application on another branch, and what is to fix in it is what is to
 * fix in production. Every function here takes the row it was asked about and
 * works on its production's notes.
 */

type ProjectKey = Pick<ProjectsTable, "id" | "environment_of">;

/** The project whose notes these are: production for an environment, the project itself otherwise. */
export function notesOwner(project: ProjectKey): string {
  return project.environment_of ?? project.id;
}

function toNote(row: ProjectNotesTable): Note {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: isNoteKind(row.kind) ? row.kind : "note",
    status: isNoteStatus(row.status) ? row.status : "open",
    body: row.body,
    urgent: row.urgent === 1,
    reply: row.reply,
    replyBy: row.reply_by,
    replyAt: row.reply_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: row.done_at,
    origin: originKind(row.origin),
    deploymentId: parseNoteMeta(row.origin_meta)?.deploymentId ?? null,
  };
}

export type NotesFilter = "pending" | "done" | "all";

/** A project's notes in the order of `compareNotes`. */
export async function listNotes(project: ProjectKey, filter: NotesFilter = "all"): Promise<Note[]> {
  const db = await getDb();
  let query = db.selectFrom("project_notes").selectAll().where("project_id", "=", notesOwner(project));
  if (filter === "pending") query = query.where("status", "in", [...PENDING_STATUSES]);
  if (filter === "done") query = query.where("status", "=", "done");
  return (await query.execute()).map(toNote).sort(compareNotes);
}

/** How many notes wait, and how many of them wait on an answer, for the tab's count. */
export async function notesSummary(project: ProjectKey): Promise<{ pending: number; question: number }> {
  const db = await getDb();
  const rows = await db
    .selectFrom("project_notes")
    .select((eb) => ["status", eb.fn.count("id").as("n")])
    .where("project_id", "=", notesOwner(project))
    .where("status", "in", [...PENDING_STATUSES])
    .groupBy("status")
    .execute();
  let pending = 0;
  let question = 0;
  for (const row of rows) {
    pending += Number(row.n);
    if (row.status === "question") question += Number(row.n);
  }
  return { pending, question };
}

export async function getNote(project: ProjectKey, noteId: string): Promise<Note | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("project_notes")
    .selectAll()
    .where("id", "=", noteId)
    .where("project_id", "=", notesOwner(project))
    .executeTakeFirst();
  return row ? toNote(row) : null;
}

export type NoteWrite = { ok: true; note: Note } | { ok: false; status: number; error: string };

/** Where a note the panel writes comes from: `origin` and what it knows, both stored with the note. */
export interface NoteOrigin {
  /** e.g. `deploy:<project id>` (lib/deploy-notes.ts). */
  origin: string;
  /** JSON, or null. */
  meta?: string | null;
}

export async function createNote(
  project: ProjectKey,
  input: { kind: NoteKind; body: string; urgent?: boolean },
  by: string | null,
  from: NoteOrigin | null = null
): Promise<NoteWrite> {
  const db = await getDb();
  const owner = notesOwner(project);
  const count = await db
    .selectFrom("project_notes")
    .select((eb) => eb.fn.count("id").as("n"))
    .where("project_id", "=", owner)
    .executeTakeFirst();
  if (Number(count?.n ?? 0) >= NOTES_PER_PROJECT_MAX) {
    return { ok: false, status: 409, error: `Il progetto ha già ${NOTES_PER_PROJECT_MAX} appunti: elimina quelli fatti che non servono più` };
  }
  const now = nowIso();
  const row: ProjectNotesTable = {
    id: generateId(),
    project_id: owner,
    kind: input.kind,
    status: "open",
    body: input.body.trim(),
    urgent: input.urgent ? 1 : 0,
    reply: null,
    reply_by: null,
    reply_at: null,
    created_by: by,
    created_at: now,
    updated_at: now,
    done_at: null,
    origin: from?.origin ?? null,
    origin_meta: from?.meta ?? null,
  };
  await db.insertInto("project_notes").values(row).execute();
  return { ok: true, note: toNote(row) };
}

/**
 * A note the panel writes by itself, signed «RunPanel» and marked with where
 * it comes from, so it never counts as one a person wrote: a failed deploy
 * (services/deploy-notes.ts), and whatever else the panel learns that someone
 * should fix. The one way the panel writes a note; the limit of
 * `NOTES_PER_PROJECT_MAX` holds for it like for anyone. Not in the activity
 * log: that records what people do.
 */
export function createPanelNote(
  project: ProjectKey,
  input: { kind: NoteKind; body: string; urgent?: boolean },
  from: NoteOrigin
): Promise<NoteWrite> {
  return createNote(project, input, PANEL_AUTHOR, from);
}

/** Whether a person wrote any of the project's notes: what «Automatico» turns on with (lib/deploy-notes.ts). */
export async function hasHumanNotes(project: ProjectKey): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .selectFrom("project_notes")
    .select("id")
    .where("project_id", "=", notesOwner(project))
    .where("origin", "is", null)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** The pending note (open, doing, question) of an origin, with what it knows: one at most is ever written. */
export async function pendingNoteOf(project: ProjectKey, origin: string): Promise<{ note: Note; meta: string | null } | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("project_notes")
    .selectAll()
    .where("project_id", "=", notesOwner(project))
    .where("origin", "=", origin)
    .where("status", "in", [...PENDING_STATUSES])
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? { note: toNote(row), meta: row.origin_meta } : null;
}

/** What the origin knows, written again: for a deploy note, the last failure and the count. */
export async function setNoteMeta(project: ProjectKey, noteId: string, meta: string | null): Promise<void> {
  const db = await getDb();
  await db.updateTable("project_notes").set({ origin_meta: meta }).where("id", "=", noteId).where("project_id", "=", notesOwner(project)).execute();
}

export async function updateNote(
  project: ProjectKey,
  noteId: string,
  change: { kind?: NoteKind; body?: string; urgent?: boolean; status?: NoteStatus; reply?: string | null },
  by: string | null
): Promise<NoteWrite> {
  const note = await getNote(project, noteId);
  if (!note) return { ok: false, status: 404, error: "Appunto non trovato" };
  const now = nowIso();
  const body = change.body === undefined ? undefined : change.body.trim();
  const next = applyNoteChange(note, { body, status: change.status, reply: change.reply }, by, now);
  const db = await getDb();
  await db
    .updateTable("project_notes")
    .set({
      ...(change.kind !== undefined ? { kind: change.kind } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(change.urgent !== undefined ? { urgent: change.urgent ? 1 : 0 } : {}),
      status: next.status,
      done_at: next.doneAt,
      ...(next.reply ? { reply: next.reply.text, reply_by: next.reply.by, reply_at: next.reply.at } : {}),
      updated_at: now,
    })
    .where("id", "=", note.id)
    .execute();
  const saved = await getNote(project, noteId);
  return saved ? { ok: true, note: saved } : { ok: false, status: 404, error: "Appunto non trovato" };
}

export async function deleteNote(project: ProjectKey, noteId: string): Promise<boolean> {
  const db = await getDb();
  const res = await db
    .deleteFrom("project_notes")
    .where("id", "=", noteId)
    .where("project_id", "=", notesOwner(project))
    .executeTakeFirst();
  return Number(res.numDeletedRows ?? 0) > 0;
}

/** Every note of a project, for its export: restored with it, on this panel or another. */
export async function exportedNotes(projectId: string): Promise<ProjectNotesTable[]> {
  const db = await getDb();
  return db.selectFrom("project_notes").selectAll().where("project_id", "=", projectId).orderBy("created_at", "asc").execute();
}

/**
 * Put back the notes of an exported project, under the id it has now. A note
 * the project still has is left as it is; one held by another project — the
 * original, when the archive is restored next to it — comes back under a fresh
 * id. Returns how many were added.
 */
export async function restoreNotes(projectId: string, notes: readonly unknown[]): Promise<number> {
  const db = await getDb();
  let restored = 0;
  for (const raw of notes.slice(0, NOTES_PER_PROJECT_MAX)) {
    const n = (raw ?? {}) as Partial<ProjectNotesTable>;
    if (typeof n.body !== "string" || !n.body.trim() || typeof n.created_at !== "string") continue;
    const id = typeof n.id === "string" && /^[\w-]{1,40}$/.test(n.id) ? n.id : null;
    const holder = id ? await db.selectFrom("project_notes").select("project_id").where("id", "=", id).executeTakeFirst() : undefined;
    if (holder?.project_id === projectId) continue;
    await db
      .insertInto("project_notes")
      .values({
        id: id && !holder ? id : generateId(),
        project_id: projectId,
        kind: isNoteKind(n.kind) ? n.kind : "note",
        status: isNoteStatus(n.status) ? n.status : "open",
        body: n.body.slice(0, 10_000),
        urgent: n.urgent === 1 ? 1 : 0,
        reply: typeof n.reply === "string" ? n.reply.slice(0, 10_000) : null,
        reply_by: typeof n.reply_by === "string" ? n.reply_by : null,
        reply_at: typeof n.reply_at === "string" ? n.reply_at : null,
        created_by: typeof n.created_by === "string" ? n.created_by : null,
        created_at: n.created_at,
        updated_at: typeof n.updated_at === "string" ? n.updated_at : n.created_at,
        done_at: typeof n.done_at === "string" ? n.done_at : null,
        // A note the panel wrote stays one: it never turns into one a person wrote.
        origin: typeof n.origin === "string" ? n.origin.slice(0, 200) : null,
        origin_meta: typeof n.origin_meta === "string" ? n.origin_meta.slice(0, 10_000) : null,
      })
      .execute();
    restored++;
  }
  return restored;
}
