/**
 * A failed deploy, written down as a note («Appunti», lib/project-notes.ts)
 * for whoever fixes it — usually an AI assistant reading the notes over MCP.
 * The rules half; the store half is services/deploy-notes.ts.
 *
 * One note per environment that fails: production and its staging each keep
 * their own (`origin` is `deploy:<project id>`), a preview never gets one —
 * its pull request already shows the state — and neither does a deploy that
 * was cancelled, or a push that never became a deploy (a red CI, no watched
 * folder touched: those rows are `skipped` and never reach here). While the
 * note is pending, every new failure updates it, with how many there were;
 * the first deploy of the branch that works closes it. A rebuild, or a
 * project held at a commit, proves nothing about the branch and closes nothing.
 *
 * «Automatico», the default, turns it on only for a project that already
 * uses the notes: someone who never wrote one does not find them filling up.
 *
 * Zero imports: the unit suite loads this file directly, and the browser uses it.
 */

export type DeployNotesSetting = "auto" | "on" | "off";

/** `projects.deploy_notes`: NULL automatic, 1 always, 0 never. */
export function deployNotesSetting(column: number | null | undefined): DeployNotesSetting {
  return column === 1 ? "on" : column === 0 ? "off" : "auto";
}

export function deployNotesColumn(setting: DeployNotesSetting): number | null {
  return setting === "on" ? 1 : setting === "off" ? 0 : null;
}

/** Whether a failure opens a note: «Automatico» when a person has written one. */
export function deployNotesEnabled(setting: DeployNotesSetting, hasHumanNotes: boolean): boolean {
  return setting === "on" || (setting === "auto" && hasHumanNotes);
}

// --- where a note comes from ------------------------------------------------------------------

const DEPLOY_ORIGIN = "deploy:";

/** The origin of the notes a project's failed deploys open. */
export function deployOrigin(projectId: string): string {
  return `${DEPLOY_ORIGIN}${projectId}`;
}

/** What the API says of a note's origin: the part before the colon (`deploy`), null for a person's. */
export function originKind(origin: string | null | undefined): string | null {
  if (!origin) return null;
  const colon = origin.indexOf(":");
  return colon > 0 ? origin.slice(0, colon) : origin;
}

/** What a deploy note knows besides its text: `project_notes.origin_meta`. */
export interface DeployNoteMeta {
  /** The last deploy that failed (or, once closed, the one that worked). */
  deploymentId: string;
  commit: string | null;
  /** Failures since the note opened. */
  failures: number;
  /** When the first of them happened. */
  firstAt: string;
  /** `explainDeployError`'s code of the last one. */
  code: string;
}

export function parseNoteMeta(json: string | null | undefined): DeployNoteMeta | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<DeployNoteMeta> | null;
    if (!raw || typeof raw !== "object" || typeof raw.deploymentId !== "string") return null;
    return {
      deploymentId: raw.deploymentId,
      commit: typeof raw.commit === "string" ? raw.commit : null,
      failures: typeof raw.failures === "number" && raw.failures > 0 ? Math.floor(raw.failures) : 1,
      firstAt: typeof raw.firstAt === "string" ? raw.firstAt : "",
      code: typeof raw.code === "string" ? raw.code : "unknown",
    };
  } catch {
    return null;
  }
}

// --- what to do ---------------------------------------------------------------------------------

/**
 * Causes fixed in the panel rather than in the code: a variable missing or
 * not resolving, a repository the panel cannot read, a branch that is not
 * there, a start command, memory, no code at all, an app folder the commit
 * does not have. Their note is a «Nota» saying so, so an assistant does not
 * go and change the code for them.
 */
const PANEL_CAUSES: ReadonlySet<string> = new Set([
  "env-unresolved",
  "env-missing",
  "repo-access",
  "branch-missing",
  "start-command-missing",
  "out-of-memory",
  "no-source",
  "app-folder-missing",
]);

/** `fix` for a cause in the code, `note` for one fixed in the panel. */
export function noteKindFor(code: string): "fix" | "note" {
  return PANEL_CAUSES.has(code) ? "note" : "fix";
}

export type DeployNoteAction = "create" | "update" | "close" | "none";

export interface DeployNoteFacts {
  setting: DeployNotesSetting;
  /** The project has a note a person wrote (`origin` NULL). */
  hasHumanNotes: boolean;
  environment: "production" | "staging" | "preview";
  outcome: "failed" | "cancelled" | "succeeded";
  /**
   * A deploy of the branch: `mode === "deploy"` on a project not held at a
   * commit. Only that proves the branch works again.
   */
  branchDeploy: boolean;
  /** This origin has a note still open, doing or in question. */
  pending: boolean;
}

export function decideDeployNote(facts: DeployNoteFacts): DeployNoteAction {
  if (facts.environment === "preview" || facts.outcome === "cancelled") return "none";
  // Closed whatever the setting says now: a note left open would be about a
  // failure that is over.
  if (facts.outcome === "succeeded") return facts.pending && facts.branchDeploy ? "close" : "none";
  if (!deployNotesEnabled(facts.setting, facts.hasHumanNotes)) return "none";
  return facts.pending ? "update" : "create";
}

/**
 * Whether a failure's note is urgent: production went down. It had been
 * online — a deploy of it worked before, a version that ran — and after the
 * failure nothing serves. A project whose very first deploy fails is not
 * urgent, since nothing that worked went down; nor is one still serving, the
 * previous version put back or never stopped; nor staging.
 */
export function deployNoteUrgent(facts: {
  environment: "production" | "staging";
  /** A deploy of this project worked before: a `running` or `superseded` row. */
  wasOnline: boolean;
  /** The app answers after the failure: status `running` or `error`. */
  serving: boolean;
}): boolean {
  return facts.environment === "production" && facts.wasOnline && !facts.serving;
}

// --- the text -------------------------------------------------------------------------------------

/** The longest a note's text gets, well under `NOTE_BODY_MAX`. */
export const DEPLOY_NOTE_MAX = 6_000;
/** The lines of the log a note copies, ending where the deploy failed. */
export const NOTE_LOG_LINES = 30;
const LOG_LINE_MAX = 300;

/** «2 dic alle 10:12», in the panel's zone. */
export function dayAndTime(at: Date, timeZone: string): string {
  try {
    const day = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "short", timeZone }).format(at).replace(/\.$/, "");
    const time = new Intl.DateTimeFormat("it-IT", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(at);
    return `${day} alle ${time}`;
  } catch {
    return at.toISOString().slice(0, 16).replace("T", " ");
  }
}

/**
 * The last lines of a deploy's log before its failure: what the build said,
 * not the panel's own `=== … FAILED` line and stack after it, which the note
 * already says better. Long lines are cut.
 */
export function logTailForNote(log: string, max = NOTE_LOG_LINES): string[] {
  const failed = log.search(/^\s*=== .* FAILED/m);
  const before = failed >= 0 ? log.slice(0, failed) : log;
  return before
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-max)
    .map((line) => (line.length > LOG_LINE_MAX ? `${line.slice(0, LOG_LINE_MAX - 1)}…` : line));
}

export interface FailureNoteInput {
  environment: "production" | "staging";
  branch: string | null;
  commit: { sha: string | null; message: string | null };
  /** The phase it failed in, in words («Installo e compilo»); null before any. */
  phase: string | null;
  /** The deploy's error, already cleaned of every known value. */
  error: string;
  /** `explainDeployError`: what went wrong and what to do, in words. */
  title: string;
  hint: string;
  kind: "fix" | "note";
  /** `logTailForNote`, already cleaned. */
  log: string[];
  /** The deploys tab: the panel's address when it is set, else the path. */
  link: string;
  failures: number;
  /** «2 dic alle 10:12» of the first failure. */
  firstAt: string;
}

/**
 * The note: a title, the facts, the error, the log's last lines, what the
 * panel suggests, the link and the count. At most `DEPLOY_NOTE_MAX`: the log
 * gives way first, from its oldest lines.
 */
export function noteForFailure(input: FailureNoteInput): string {
  const commit = input.commit.sha
    ? `${input.commit.sha.slice(0, 7)}${input.commit.message ? ` — ${oneLine(input.commit.message, 200)}` : ""}`
    : null;
  const head = [
    `Il deploy non riesce: ${input.title}`,
    "",
    ...(input.kind === "note" ? ["Da sistemare nel pannello, non nel codice.", ""] : []),
    `Ambiente: ${input.environment === "staging" ? "staging" : "produzione"}${input.branch ? ` · branch ${input.branch}` : ""}`,
    ...(commit ? [`Commit: ${commit}`] : []),
    ...(input.phase ? [`Fase: ${input.phase}`] : []),
    `Errore: ${oneLine(input.error, 1_000)}`,
    `Suggerimento: ${input.hint}`,
  ];
  const tail = [
    "",
    `Deploy: ${input.link}`,
    input.failures === 1 ? `Fallito il ${input.firstAt}.` : `${input.failures} tentativi falliti dal ${input.firstAt}.`,
  ];
  const fixed = [...head, ...tail].join("\n").length;
  let log = [...input.log];
  const withLog = () => (log.length > 0 ? ["", "Ultime righe del log:", "```", ...log, "```"] : []);
  while (log.length > 0 && fixed + withLog().join("\n").length + 1 > DEPLOY_NOTE_MAX) log = log.slice(1);
  const body = [...head, ...withLog(), ...tail].join("\n");
  return body.length > DEPLOY_NOTE_MAX ? `${body.slice(0, DEPLOY_NOTE_MAX - 1)}…` : body;
}

/** What the note answers when a deploy of the branch works again. */
export function resolvedReply(commit: string | null, at: string): string {
  return `Risolto: il deploy${commit ? ` di ${commit.slice(0, 7)}` : ""} è riuscito il ${at}.`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s*\r?\n\s*/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
