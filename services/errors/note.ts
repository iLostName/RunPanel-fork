import { redactValues } from "@/lib/redact";
import { NOTE_BODY_MAX } from "@/lib/project-notes";
import { isAppFrame, normalizeFile } from "@/lib/error-grouping";
import { createNote, pendingNoteOf, type NoteWrite } from "@/services/project-notes";
import { knownValues } from "@/services/project-env";
import type { IssueDetail } from "./view";

/**
 * «Crea un appunto» on an app's error: a «fix» note with what an AI
 * assistant needs to start — the title, where, the app's frames nearest the
 * error, and the link back to the error. A person's action, so it is signed
 * by whoever pressed it; the panel only writes the words. Written from the
 * event as it was stored, already cleaned (lib/error-scrub.ts), and cleaned
 * again of the project's values as they are now. One open note per error,
 * found by its origin: asking twice gives the same one back.
 */

export function errorOrigin(issueId: string): string {
  return `error:${issueId}`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) && Array.isArray(v.values) ? v.values : []);

/** The app's frames nearest the error, at most `max`, as «at fn (file:line)». */
export function frameLines(payload: Obj, max = 8): string[] {
  const exceptions = list(payload.exception).filter(isObj);
  const main = exceptions[exceptions.length - 1];
  const frames = (main && isObj(main.stacktrace) ? list(main.stacktrace.frames) : []).filter(isObj).reverse();
  const app = frames.filter((f) => isAppFrame(f as { in_app?: boolean; filename?: string; abs_path?: string; module?: string }));
  return (app.length > 0 ? app : frames).slice(0, max).map((f) => {
    const file = typeof f.filename === "string" ? normalizeFile(f.filename) : typeof f.module === "string" ? f.module : "?";
    const where = typeof f.lineno === "number" ? `${file}:${f.lineno}${typeof f.colno === "number" ? `:${f.colno}` : ""}` : file;
    return `  at ${typeof f.function === "string" && f.function ? f.function : "<anonima>"} (${where})`;
  });
}

export function noteBody(detail: IssueDetail, link: string | null, values: readonly string[]): string {
  const { issue, event } = detail;
  const lines = [
    `Errore: ${issue.title}`,
    issue.culprit ? `Dove: ${issue.culprit}` : null,
    `Ambiente: ${issue.environment}${issue.release ? ` · versione ${issue.release.short}` : ""} · ${issue.eventCount} ${issue.eventCount === 1 ? "evento" : "eventi"}, l'ultimo ${issue.lastSeen}`,
  ];
  const frames = event ? frameLines(event.payload) : [];
  if (frames.length > 0) lines.push("", "Stack, dal punto più vicino all'errore:", ...frames);
  lines.push("", "Correggi la causa nel codice. Il dettaglio completo, con i breadcrumb e la richiesta, è nella scheda Errori del progetto.");
  if (link) lines.push(link);
  return redactValues(lines.filter((l): l is string => l !== null).join("\n"), values).slice(0, NOTE_BODY_MAX);
}

/** `by`: who pressed «Crea un appunto», as the notes route says it (`actorLabel`). */
export async function createErrorNote(
  project: { id: string; environment_of: string | null },
  detail: IssueDetail,
  link: string | null,
  by: string | null
): Promise<NoteWrite & { existing?: boolean }> {
  const origin = errorOrigin(detail.issue.id);
  const pending = await pendingNoteOf(project, origin);
  if (pending) return { ok: true, note: pending.note, existing: true };
  const values = await knownValues(project.id).catch(() => [] as string[]);
  return createNote(
    project,
    { kind: "fix", body: noteBody(detail, link, values), urgent: detail.issue.status === "regressed" },
    by,
    { origin, meta: JSON.stringify({ issueId: detail.issue.id }) }
  );
}
