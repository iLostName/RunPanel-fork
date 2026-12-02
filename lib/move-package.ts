import { isBranchName, isCommitSha } from "./git-ref";
import { isReservedSlug } from "./project-slug";
import { isHostname, normalizeDomain, normalizeSubdomain } from "./proxy-names";
import { MAX_TASKS_PER_PROJECT } from "./tasks-rules";
import { isValidSlug } from "./utils";
import { createProjectSchema, oneTimeCommandSchema, runtimeTypes, taskSchema } from "./validation";

/**
 * A move's package, held on the server it arrives at to the rules of this
 * panel before anything is made of it (`readPackage` in
 * services/project-move/package.ts).
 *
 * The seal says a member of the cluster sent it, not that what it says is
 * sound. Its slug becomes folders and container names here, a volume's name
 * an argument of `docker volume create`, a name a file of nginx, a task a
 * command run on a schedule. So each is checked with what checks it when it
 * is typed into this panel — the slug of a new project, a name, the schemas
 * of a task and of a command run once — and a package that breaks one is
 * refused whole, saying which.
 */

/** A volume's name as Docker makes them: never something the CLI could read as an option. */
export const VOLUME_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VOLUME_NAME_MAX = 255;
/** A volume's name in a Compose file, kept as a label's value. */
const COMPOSE_VOLUME_PATTERN = /^[A-Za-z0-9._-]{1,255}$/;
/** The ids the panel makes (`nanoid`), which the rows keep over there. */
const ROW_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** A slug is made from a name of at most 100 characters (`createProjectSchema`). */
const SLUG_MAX = 100;
const URL_MAX = 2048;
/** The queue's own cap (`oneTimeCommandsSchema`). */
const ONE_TIME_MAX = 50;

export function isVolumeName(value: unknown): value is string {
  return typeof value === "string" && value.length <= VOLUME_NAME_MAX && VOLUME_NAME_PATTERN.test(value);
}

/** What the package says, as far as this checks it. */
export interface MovePackageFacts {
  options: { slug: unknown };
  project: { id?: unknown; name?: unknown; slug?: unknown; source_url?: unknown; source_branch?: unknown; pinned_sha?: unknown; runtime_type?: unknown };
  volumes: readonly unknown[];
  hosts: readonly unknown[];
  tasks: readonly unknown[];
  oneTime: readonly unknown[];
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const isRowId = (value: unknown) => typeof value === "string" && ROW_ID.test(value);

/** A value as a sentence quotes it: short, and with nothing that is not a character. */
function shown(value: unknown): string {
  const text = [...String(value)]
    .slice(0, 60)
    .map((char) => (char < " " || char === "\u007f" ? "?" : char))
    .join("");
  return `«${text}»`;
}

/**
 * A slug a project of this panel could have: the one it keeps over there, or —
 * `reserved` checked too — the one it gets here, which a new project may not
 * take in the namespace of the panel's own containers.
 */
function slugProblem(value: unknown, reserved: boolean): string | null {
  if (typeof value !== "string" || value.length > SLUG_MAX || !isValidSlug(value)) {
    return `il nome interno ${shown(value)} non è valido: solo lettere minuscole, numeri e trattini`;
  }
  if (reserved && isReservedSlug(value)) return `il nome interno ${shown(value)} è riservato ai container del pannello`;
  return null;
}

/** A repository's address that reaches `git clone` as one, never as an option. */
function isRepoUrl(value: string): boolean {
  if (value.length > URL_MAX) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** Italian whatever went wrong: the schemas' own messages, or this for a value of the wrong kind. */
const PARSE = { error: () => "un campo ha un valore che non può avere" };

function projectProblem(project: MovePackageFacts["project"]): string | null {
  if (!isRowId(project.id)) return "l'identificativo del progetto non è valido";
  if (!createProjectSchema.shape.name.safeParse(project.name).success) return `il nome del progetto ${shown(project.name)} non è valido`;
  const slug = slugProblem(project.slug, false);
  if (slug) return slug;
  if (typeof project.runtime_type !== "string" || !(runtimeTypes as readonly string[]).includes(project.runtime_type)) {
    return `il modo in cui gira il progetto ${shown(project.runtime_type)} non è uno di quelli del pannello`;
  }
  if (project.source_url !== null && project.source_url !== undefined && (typeof project.source_url !== "string" || !isRepoUrl(project.source_url))) {
    return `l'indirizzo del repository ${shown(project.source_url)} non è un indirizzo http(s)`;
  }
  if (typeof project.source_branch !== "string" || !isBranchName(project.source_branch)) {
    return `il ramo ${shown(project.source_branch)} non è valido`;
  }
  if (project.pinned_sha !== null && project.pinned_sha !== undefined && (typeof project.pinned_sha !== "string" || !isCommitSha(project.pinned_sha))) {
    return `il commit fissato ${shown(project.pinned_sha)} non è valido`;
  }
  return null;
}

function volumeProblem(volume: unknown): string | null {
  if (!isRow(volume) || !isVolumeName(volume.name)) {
    return `il nome del volume ${shown(isRow(volume) ? volume.name : volume)} non è valido: lettere, numeri e . _ -, senza un segno all'inizio`;
  }
  if (volume.origin !== "runpanel" && volume.origin !== "compose") return `il volume ${shown(volume.name)} non dice da dove viene`;
  if (volume.composeVolume !== null && volume.composeVolume !== undefined && (typeof volume.composeVolume !== "string" || !COMPOSE_VOLUME_PATTERN.test(volume.composeVolume))) {
    return `il nome Compose del volume ${shown(volume.name)} non è valido`;
  }
  return null;
}

function hostProblem(host: unknown): string | null {
  if (!isRow(host) || !isRowId(host.id)) return "un nome del progetto non ha un identificativo valido";
  if (typeof host.hostname !== "string" || !isHostname(host.hostname)) return `il nome ${shown(host.hostname)} non è valido`;
  if (typeof host.domain !== "string" || normalizeDomain(host.domain) !== host.domain) return `il dominio ${shown(host.domain)} non è valido`;
  if (typeof host.subdomain !== "string" || normalizeSubdomain(host.subdomain) !== host.subdomain) return `il sottodominio ${shown(host.subdomain)} non è valido`;
  if (host.redirectTo !== null && host.redirectTo !== undefined && !isRowId(host.redirectTo)) return `il nome ${shown(host.hostname)} rimanda a un nome che non è valido`;
  return null;
}

function taskProblem(task: unknown): string | null {
  if (!isRow(task) || !isRowId(task.id)) return "un'attività pianificata non ha un identificativo valido";
  const parsed = taskSchema.safeParse(
    {
      name: task.name,
      command: task.command,
      cron: task.cron,
      timezone: task.timezone,
      enabled: task.enabled === 1,
      timeoutSec: task.timeout_sec,
      service: task.service,
      watchMissed: task.watch_missed === 1,
    },
    PARSE
  );
  if (!parsed.success) return `l'attività ${shown(task.name)} non è valida: ${parsed.error.issues[0]?.message ?? "un campo non è valido"}`;
  if (task.runs_in !== "container" && task.runs_in !== "host") return `l'attività ${shown(task.name)} non dice dove gira`;
  return null;
}

function oneTimeProblem(command: unknown): string | null {
  if (!isRow(command) || !isRowId(command.id)) return "un comando da eseguire una volta non ha un identificativo valido";
  const parsed = oneTimeCommandSchema.safeParse(
    { id: command.id, phase: command.phase, command: command.command, label: command.label, continueOnError: command.continue_on_error === 1 },
    PARSE
  );
  const name = shown(command.label ?? command.command);
  if (!parsed.success) return `il comando da eseguire una volta ${name} non è valido: ${parsed.error.issues[0]?.message ?? "un campo non è valido"}`;
  if (!Number.isInteger(command.position) || (command.position as number) < 0) return `il comando da eseguire una volta ${name} non ha un posto valido`;
  if (command.commit_sha !== null && command.commit_sha !== undefined && (typeof command.commit_sha !== "string" || !isCommitSha(command.commit_sha))) {
    return `il comando da eseguire una volta ${name} non è legato a un commit valido`;
  }
  return null;
}

/** The first thing in a package this server will not take, in words; null when it takes all of it. */
export function movePackageProblem(pkg: MovePackageFacts): string | null {
  const project = projectProblem(pkg.project);
  if (project) return project;
  const slug = slugProblem(pkg.options.slug, true);
  if (slug) return slug;
  for (const volume of pkg.volumes) {
    const problem = volumeProblem(volume);
    if (problem) return problem;
  }
  for (const host of pkg.hosts) {
    const problem = hostProblem(host);
    if (problem) return problem;
  }
  if (pkg.tasks.length > MAX_TASKS_PER_PROJECT) return `più di ${MAX_TASKS_PER_PROJECT} attività pianificate`;
  for (const task of pkg.tasks) {
    const problem = taskProblem(task);
    if (problem) return problem;
  }
  if (pkg.oneTime.length > ONE_TIME_MAX) return `più di ${ONE_TIME_MAX} comandi da eseguire una volta`;
  for (const command of pkg.oneTime) {
    const problem = oneTimeProblem(command);
    if (problem) return problem;
  }
  return null;
}
