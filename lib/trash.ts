/**
 * The trash: the rules and the words, free of imports.
 *
 * Deleting a project or a database no longer takes it off the machine: it
 * stops, leaves every list and nginx, and waits seven days with its code,
 * data, volumes and backups — «Ripristina» puts it back as it was, the sweep
 * deletes it for good after that, and «Elimina per sempre» does so at once.
 * Everything that decides what happens lives here, so `trash-unit` proves it
 * without a store, Docker or a clock, and the pages say the server's words:
 *
 *  - when an entry goes for good (`purgeAfterOf`, `purgeDue`) and when
 *    «domani» is said (`warnDue`);
 *  - in which order the sweep takes them (`purgeOrder`): a database before
 *    the project it belongs to, whose delete would cascade its row away;
 *  - the settings switched off on the way in and put back on the way out
 *    (`projectSwitchesOff`, `projectSwitchesBack`), so nothing starts by
 *    itself while it waits;
 *  - which addresses come back (`planHostsRestore`): a name taken meanwhile
 *    or a domain gone stays out, and the outcome says so;
 *  - what a guard answers (`guardStatus`): 404 to whoever cannot see it,
 *    410 `in_trash` to whoever can;
 *  - which requests delete for good (`isPermanentDeleteCall`), refused to an
 *    API token, to MCP and to anything another server forwards for them.
 */

export const TRASH_DAYS = 7;
const DAY_MS = 86_400_000;
/** «Verrà eliminato per sempre domani»: said once, inside the last day. */
export const TRASH_WARN_MS = DAY_MS;
/** A restored entry stays readable this long, for the page that asked to poll it. */
export const RESTORED_KEEP_MS = DAY_MS;
/** What `DELETE /api/trash` wants in `confirm`. */
export const EMPTY_TRASH_CONFIRM = "svuota";
/** The purpose the snapshot is sealed for (lib/crypto.ts). */
export const TRASH_PURPOSE = "trash";
/** The 410's code, for a page or a script to tell it from any other refusal. */
export const IN_TRASH_CODE = "in_trash";

export type TrashKind = "project" | "service";
export type TrashReason = "deleted" | "moved";
/**
 * `trashed` waiting; `restoring` / `purging` while that runs; `restored` done
 * (kept a day, for whoever polls it); `failed` a restore or a purge that
 * stopped half-way — still in the trash, with `error`, and tried again.
 */
export type TrashState = "trashed" | "restoring" | "purging" | "restored" | "failed";

export const TRASH_KINDS: readonly TrashKind[] = ["project", "service"];
export const TRASH_STATES: readonly TrashState[] = ["trashed", "restoring", "purging", "restored", "failed"];

export function isTrashKind(value: unknown): value is TrashKind {
  return value === "project" || value === "service";
}

export function isTrashState(value: unknown): value is TrashState {
  return TRASH_STATES.includes(value as TrashState);
}

/** In the trash still: everything but `restored`. */
export function inTrash(state: string): boolean {
  return isTrashState(state) && state !== "restored";
}

/** Nothing is running on it: it can be restored or deleted. */
export function isIdle(state: string): boolean {
  return state === "trashed" || state === "failed";
}

// --- Dates ---------------------------------------------------------------------------

/** When an entry put in the trash at `trashedAt` (ms) goes for good. */
export function purgeAfterOf(trashedAt: number, days = TRASH_DAYS): string {
  return new Date(trashedAt + days * DAY_MS).toISOString();
}

/** The same for something put in now: what a dialog promises before it is asked. */
export function purgeAfterFromNow(): string {
  return purgeAfterOf(Date.now());
}

interface Timed {
  state: string;
  purge_after: string;
  warned_at?: string | null;
}

/** The sweep deletes it now: past its date and nothing running on it. */
export function purgeDue(item: Timed, now: number): boolean {
  const at = Date.parse(item.purge_after);
  return isIdle(item.state) && Number.isFinite(at) && at <= now;
}

/** «Domani»: inside the last day, not yet said, and not already due (that one goes now). */
export function warnDue(item: Timed, now: number): boolean {
  const at = Date.parse(item.purge_after);
  if (!isIdle(item.state) || item.warned_at || !Number.isFinite(at)) return false;
  return at > now && at - now <= TRASH_WARN_MS;
}

/** A restored entry the sweep may forget. */
export function restoredExpired(item: { state: string; updated_at: string }, now: number): boolean {
  const at = Date.parse(item.updated_at);
  return item.state === "restored" && Number.isFinite(at) && now - at >= RESTORED_KEEP_MS;
}

// --- Members ---------------------------------------------------------------------------

/** What went in together and comes back together. */
export interface TrashMembers {
  projects: string[];
  services: string[];
}

export function membersJson(members: TrashMembers): string {
  return JSON.stringify({ projects: [...new Set(members.projects)], services: [...new Set(members.services)] });
}

export function parseMembers(raw: string | null | undefined): TrashMembers {
  try {
    const parsed = JSON.parse(raw ?? "") as Partial<TrashMembers>;
    const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
    return { projects: ids(parsed?.projects), services: ids(parsed?.services) };
  } catch {
    return { projects: [], services: [] };
  }
}

/**
 * The order the sweep empties the trash in.
 *
 * Databases first: a database in the trash can still belong to a project
 * that went in after it, as its own entry, and deleting that project cascades
 * `services.project_id` — the row would go and its volume stay with nothing
 * naming it. Then the projects, oldest date first.
 */
export function purgeOrder<T extends { kind: string; purge_after: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const rank = (item: T) => (item.kind === "service" ? 0 : 1);
    return rank(a) - rank(b) || a.purge_after.localeCompare(b.purge_after);
  });
}

// --- What is switched off and put back ------------------------------------------------

/** An address as it was, with its domain by name: the domain's row may be gone at restore. */
export interface SnapshotHost {
  id: string;
  hostname: string;
  domainId: string;
  domainName: string;
  subdomain: string;
  publicAccess: number;
  checkToken: string;
  status: string;
  certExpiresAt: string | null;
  authUser: string | null;
  authHash: string | null;
  /** The id of the name this one only redirects to. */
  redirectTo: string | null;
  createdAt: string;
}

export interface SnapshotMaintenance {
  planned: number;
  note: string | null;
  until: string | null;
  since: string | null;
}

/** A database detached by «staccali»: linked again at restore if still free. */
export interface SnapshotDetached {
  id: string;
  name: string;
  injectEnv: number | null;
  envKey: string | null;
  folderId: string | null;
}

/** What a project's entry keeps, sealed: one per project of the entry. */
export interface ProjectSnapshot {
  v: 1;
  projectId: string;
  /** It was up (running, asleep, or serving after a failed deploy): it starts again at restore. */
  wasUp: boolean;
  autostart: number | null;
  autoDeploy: number;
  restartCron: string | null;
  /** Ids of the scheduled tasks that were on. */
  tasks: string[];
  maintenance: SnapshotMaintenance | null;
  hosts: SnapshotHost[];
  /** The shared variable groups attached, by name, to say which went meanwhile. */
  groups: { id: string; name: string }[];
  folder: { id: string; name: string } | null;
  detached: SnapshotDetached[];
  /**
   * The app's containers whose restart policy was set to `no` while it waits:
   * a stopped container under `always` comes back by itself when Docker
   * restarts, and nothing would see it. Put back before it starts again.
   */
  restartPolicies: { container: string; policy: string }[];
}

/** What a database's entry keeps. */
export interface ServiceSnapshot {
  v: 1;
  serviceId: string;
  wasUp: boolean;
  autostart: number | null;
  restartCron: string | null;
}

export interface TrashSnapshot {
  projects: ProjectSnapshot[];
  services: ServiceSnapshot[];
}

export function encodeSnapshot(snapshot: TrashSnapshot): string {
  return JSON.stringify(snapshot);
}

/** The snapshot, or null when it does not read as one. */
export function decodeSnapshot(text: string | null | undefined): TrashSnapshot | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as TrashSnapshot;
    if (!parsed || !Array.isArray(parsed.projects) || !Array.isArray(parsed.services)) return null;
    if (!parsed.projects.every((p) => p && p.v === 1 && typeof p.projectId === "string" && Array.isArray(p.hosts) && Array.isArray(p.tasks))) return null;
    if (!parsed.services.every((s) => s && s.v === 1 && typeof s.serviceId === "string")) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The project's own columns, off while it waits: nothing restarts, deploys or wakes it. */
export function projectSwitchesOff(): { autostart: number; auto_deploy: number; restart_cron: string; restart_next_at: null } {
  return { autostart: 0, auto_deploy: 0, restart_cron: "", restart_next_at: null };
}

/** The same columns as they were. The next scheduled restart is worked out again by the caller. */
export function projectSwitchesBack(snapshot: ProjectSnapshot): { autostart: number | null; auto_deploy: number; restart_cron: string } {
  return { autostart: snapshot.autostart, auto_deploy: snapshot.autoDeploy, restart_cron: snapshot.restartCron ?? "" };
}

export function serviceSwitchesOff(): { autostart: number; restart_cron: string; restart_next_at: null } {
  return { autostart: 0, restart_cron: "", restart_next_at: null };
}

export function serviceSwitchesBack(snapshot: ServiceSnapshot): { autostart: number | null; restart_cron: string } {
  return { autostart: snapshot.autostart, restart_cron: snapshot.restartCron ?? "" };
}

// --- Addresses at restore --------------------------------------------------------------

export type LostHost =
  | { hostname: string; reason: "taken"; owner: string }
  | { hostname: string; reason: "domain"; domain: string }
  | { hostname: string; reason: "redirect"; target: string };

export interface HostsRestorePlan {
  /** Put back, with the domain's id as it is now. */
  restore: SnapshotHost[];
  lost: LostHost[];
}

/**
 * Which of a project's addresses come back.
 *
 * Addresses are freed the moment a project goes in the trash — whoever makes
 * the project again usually wants the same name — so at restore a name may
 * belong to someone else, or its domain may be gone. Those stay out, and so
 * does a `www.` twin whose name it redirected to stayed out: it would
 * redirect to nothing. Nothing is silent: each one is in `lost`.
 *
 * `taken` maps a hostname in use now to the name of whoever holds it;
 * `domains` maps a domain's name to its id now.
 */
export function planHostsRestore(
  hosts: readonly SnapshotHost[],
  taken: ReadonlyMap<string, string>,
  domains: ReadonlyMap<string, string>
): HostsRestorePlan {
  const restore: SnapshotHost[] = [];
  const lost: LostHost[] = [];
  const back = new Set<string>();
  // Main names first, so a twin knows whether its target came back.
  const ordered = [...hosts].sort((a, b) => Number(a.redirectTo !== null) - Number(b.redirectTo !== null));
  for (const host of ordered) {
    const owner = taken.get(host.hostname);
    if (owner !== undefined) {
      lost.push({ hostname: host.hostname, reason: "taken", owner });
      continue;
    }
    const domainId = domains.get(host.domainName);
    if (domainId === undefined) {
      lost.push({ hostname: host.hostname, reason: "domain", domain: host.domainName });
      continue;
    }
    if (host.redirectTo !== null && !back.has(host.redirectTo)) {
      const target = hosts.find((other) => other.id === host.redirectTo)?.hostname ?? "";
      lost.push({ hostname: host.hostname, reason: "redirect", target });
      continue;
    }
    restore.push({ ...host, domainId });
    back.add(host.id);
  }
  return { restore, lost };
}

/** One line of a restore's outcome per address that stayed out. */
export function lostHostLine(lost: LostHost, projectName: string): string {
  switch (lost.reason) {
    case "taken":
      return `${lost.hostname} ora è di «${lost.owner}»: «${projectName}» torna senza quell'indirizzo.`;
    case "domain":
      return `Il dominio ${lost.domain} non c'è più: «${projectName}» torna senza ${lost.hostname}.`;
    case "redirect":
      return `${lost.hostname} rimandava a ${lost.target}, che non torna: resta fuori anche lui.`;
  }
}

// --- Guards ---------------------------------------------------------------------------

/**
 * What a guard answers about a project or a database.
 *
 * Whoever cannot see it gets the 404 of one that does not exist, trash or no
 * trash: the trash must not say that a project nobody gave them exists. Whoever
 * can see it gets 410 `in_trash` for anything but the trash's own actions, so
 * nothing runs, deploys or changes on it while it waits — before the
 * permission, so the answer says where it is rather than «non hai il permesso».
 */
export function guardStatus(input: { visible: boolean; trashed: boolean; trashAction: boolean; allowed: boolean }): 200 | 403 | 404 | 410 {
  if (!input.visible) return 404;
  if (input.trashed && !input.trashAction) return 410;
  if (!input.allowed) return 403;
  return 200;
}

export function inTrashMessage(kind: TrashKind, name: string | null): string {
  const what = kind === "project" ? "Il progetto" : "Il database";
  return name ? `«${name}» è nel cestino` : `${what} è nel cestino`;
}

/**
 * Whether a request deletes for good: the trash's own deletes, and the
 * `permanent=1` of a project's or a database's DELETE. Read by whatever passes
 * requests on for someone (`/api/nodes/<id>/…`, the MCP tools), which refuse
 * them to a token before they leave.
 */
export function isPermanentDeleteCall(method: string, path: string, search: string): boolean {
  if (method.toUpperCase() !== "DELETE") return false;
  const clean = path.replace(/\/+$/, "");
  if (/^\/api\/trash(\/[^/]+)?$/.test(clean)) return true;
  if (!/^\/api\/(projects|services)\/[^/]+$/.test(clean)) return false;
  return new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("permanent") === "1";
}

export const BROWSER_ONLY_MESSAGE = "Si elimina per sempre solo dal pannello, con il browser: non con un token né dall'MCP";

// --- Words ------------------------------------------------------------------------------

/** «9 dicembre», in the zone given (the browser's, or the panel's). */
export function dayLabel(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleDateString("it-IT", { day: "numeric", month: "long", ...(timeZone ? { timeZone } : {}) });
}

/** The dialog's promise: what stays, and until when. */
export function trashPromise(purgeAfter: string, timeZone?: string): string {
  return `Si ferma e sparisce dalle liste. Codice, dati, volumi e backup restano per ${TRASH_DAYS} giorni: fino al ${dayLabel(purgeAfter, timeZone)} lo rimetti com'era con un clic.`;
}

/** The same for a database, whose data stays only if it was not asked to go. */
export function serviceTrashPromise(purgeAfter: string, deleteData: boolean, timeZone?: string): string {
  const until = dayLabel(purgeAfter, timeZone);
  return deleteData
    ? `Si ferma e sparisce dalle liste. Fino al ${until} lo rimetti com'era con un clic; dopo se ne vanno container e dati.`
    : `Si ferma e sparisce dalle liste. Fino al ${until} lo rimetti com'era con un clic; dopo se ne va il container e il volume con i dati resta.`;
}

/** The page a link to it opens: «Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre». */
export function trashedNotice(name: string, trashedAt: string, purgeAfter: string, timeZone?: string): string {
  return `${name} è nel cestino dal ${dayLabel(trashedAt, timeZone)}. Si elimina per sempre il ${dayLabel(purgeAfter, timeZone)}.`;
}

export const EMPTY_TRASH_TEXT = `Il cestino è vuoto. Quello che elimini resta qui ${TRASH_DAYS} giorni.`;

/** A new project or database whose name is held by one in the trash. */
export function nameInTrashMessage(kind: TrashKind): string {
  return kind === "project"
    ? "C'è un progetto con questo nome nel cestino: ripristinalo o eliminalo per sempre"
    : "C'è un database con questo nome nel cestino: ripristinalo o eliminalo per sempre";
}

export const STAGING_IN_TRASH_MESSAGE = "Lo staging di questo progetto è nel cestino: ripristinalo o eliminalo per sempre prima di crearne un altro";

/** «Cestino · 2», for the lists. */
export function trashLinkLabel(count: number): string {
  return `Cestino · ${count}`;
}

/** The notification's sentence, for the trash's own sweep. */
export function expiringSentence(name: string): string {
  return `«${name}» verrà eliminato per sempre domani`;
}

export function purgeFailedSentence(name: string, error: string): string {
  return `Pulizia del cestino non riuscita per «${name}»: ${error}`;
}
