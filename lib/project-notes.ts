/**
 * A project's notes — "Appunti" — the rules half. What to fix, what to add,
 * anything to remember: written in the panel, from a phone as easily as from a
 * desk, and read by an AI assistant over MCP (`services/mcp/server.ts`), which
 * works through them in the project's code and answers on each one.
 *
 * A note moves through four states:
 *
 *   open      written, nobody on it yet
 *   doing     someone — usually the assistant — is working on it
 *   question  it cannot be done as written: the reply says what is missing,
 *             and editing the note puts it back to open
 *   done      done; the reply says what was changed
 *
 * No imports: the unit suite and the client components load this file as is.
 */

export const NOTE_KINDS = ["fix", "feature", "note"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export const NOTE_STATUSES = ["open", "doing", "question", "done"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** Still waiting on someone: everything but done. */
export const PENDING_STATUSES: readonly NoteStatus[] = ["open", "doing", "question"];

export const NOTE_BODY_MAX = 10_000;
export const NOTE_REPLY_MAX = 10_000;
/** Per project. A list longer than this is not a list anyone reads. */
export const NOTES_PER_PROJECT_MAX = 500;

/** Who signs the notes the panel writes by itself (services/project-notes.ts, `createPanelNote`). */
export const PANEL_AUTHOR = "RunPanel";

export const KIND_TEXT: Record<NoteKind, { label: string; icon: string; forAi: string }> = {
  fix: { label: "Da sistemare", icon: "solar:bug-linear", forAi: "fix: something broken to repair" },
  feature: { label: "Da aggiungere", icon: "solar:add-square-linear", forAi: "feature: something new to build" },
  note: { label: "Nota", icon: "solar:notes-linear", forAi: "note: context or a reminder; act on it only if it asks for something" },
};

export const STATUS_TEXT: Record<NoteStatus, { label: string; tone: "default" | "accent" | "warning" | "success" }> = {
  open: { label: "Da fare", tone: "default" },
  doing: { label: "In corso", tone: "accent" },
  question: { label: "Serve una risposta", tone: "warning" },
  done: { label: "Fatto", tone: "success" },
};

export function isNoteKind(value: unknown): value is NoteKind {
  return typeof value === "string" && (NOTE_KINDS as readonly string[]).includes(value);
}

export function isNoteStatus(value: unknown): value is NoteStatus {
  return typeof value === "string" && (NOTE_STATUSES as readonly string[]).includes(value);
}

/** The first line with something on it, as a title for lists and notifications. */
export function noteTitle(body: string, max = 120): string {
  const line = body.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** A note as the API returns it. */
export interface Note {
  id: string;
  projectId: string;
  kind: NoteKind;
  status: NoteStatus;
  body: string;
  urgent: boolean;
  reply: string | null;
  replyBy: string | null;
  replyAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
  /**
   * What wrote it, when the panel did: `deploy` for a failed deploy
   * (lib/deploy-notes.ts). Null for a note a person wrote.
   */
  origin: string | null;
  /** For a deploy note, the last deploy it is about: what `get_deployment` reads. */
  deploymentId: string | null;
}

const STATUS_ORDER: Record<NoteStatus, number> = { question: 0, doing: 1, open: 2, done: 3 };

/**
 * The order of the list, and of the assistant's work: what waits on an answer
 * first, so it is not forgotten; then what is in progress; then the rest of
 * what is to do, urgent first and otherwise in the order it was written. What
 * is done comes last, the most recent first.
 */
export function compareNotes(a: Note, b: Note): number {
  if (a.status !== b.status) return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
  if (a.status === "done") return (b.doneAt ?? b.updatedAt).localeCompare(a.doneAt ?? a.updatedAt);
  if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * What a change from the panel or the assistant does to the dates and the
 * state, given what it asked for. Pure so both doors agree:
 *
 * - reaching `done` stamps `doneAt`; leaving it clears it;
 * - a new reply stamps who and when;
 * - editing the text of a note that waits on an answer is the answer: back
 *   to `open`, unless the same change says otherwise.
 */
export function applyNoteChange(
  note: Pick<Note, "status" | "body" | "reply" | "doneAt">,
  change: { body?: string; status?: NoteStatus; reply?: string | null },
  by: string | null,
  now: string
): { status: NoteStatus; doneAt: string | null; reply?: { text: string | null; by: string | null; at: string | null } } {
  let status = change.status ?? note.status;
  if (change.status === undefined && change.body !== undefined && change.body !== note.body && note.status === "question") {
    status = "open";
  }
  const doneAt = status === "done" ? (note.status === "done" && note.doneAt ? note.doneAt : now) : null;
  if (change.reply === undefined) return { status, doneAt };
  const text = change.reply === null ? null : change.reply.trim() || null;
  return { status, doneAt, reply: { text, by: text ? by : null, at: text ? now : null } };
}
