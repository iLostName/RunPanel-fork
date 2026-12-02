import crypto from "crypto";
import { readBadgeSettings, type BadgeSettings } from "@/lib/badge";
import { decrypt, encrypt } from "@/lib/crypto";
import { getDb } from "@/lib/db";
import type { OneTimeCommandsTable, ProjectNotesTable, ProjectTasksTable, ProjectsTable, ServicesTable } from "@/lib/db/schema";
import { normalizeOrigin } from "@/lib/error-envelope";
import { readErrorSettings, type ErrorSettings } from "@/lib/error-rules";
import type { HistoryEntry } from "@/lib/env-history";
import { movePackageProblem } from "@/lib/move-package";
import type { MaintenanceBefore } from "@/lib/project-move";
import { isInstantHostname } from "@/lib/proxy-names";
import { parseSleepSettings } from "@/lib/sleep";
import { exportedBadges } from "../badges/store";
import { openContract } from "../build-env";
import { serviceContainerName } from "../docker/labels";
import { exportForMove, type MovedVersion } from "../env-writes";
import { exportedErrorSource } from "../errors/store";
import { exportedDesign } from "../maintenance";
import { exportedNotes } from "../project-notes";
import { loadSleepRow } from "../sleep/store";
import { projectVolumes } from "../backup/project-export";
import type { ProjectVolume } from "../backup/volume-ops";

/**
 * What a move hands the server the project goes to, before a byte of data
 * moves: the project's row as it is, its variables and their history, the
 * shared groups by name, its databases with their credentials, its names, its
 * tasks, its notes, its maintenance page, its badges, how its errors are
 * collected and how it sleeps.
 *
 * Everything secret is opened here with this server's key and travels inside
 * the move's seal (lib/move-seal.ts); the other server seals it again with
 * its own. The data — databases, volumes, the code — follows in the archive.
 *
 * What stays here, in the trash with the project: the deploys and their logs,
 * the metrics, the uptime, the traffic, the errors collected, the activity.
 */

export interface MovedService {
  row: Omit<ServicesTable, "credentials"> & { credentials: { user: string; password: string; database: string } | null };
  databases: string[];
}

export interface MovedHost {
  id: string;
  hostname: string;
  domain: string;
  subdomain: string;
  publicAccess: number;
  authUser: string | null;
  authHash: string | null;
  redirectTo: string | null;
  instant: boolean;
}

export interface MovePackage {
  v: 1;
  moveId: string;
  sourceName: string;
  /** The row as it is here, its build contract opened. */
  project: ProjectsTable;
  options: {
    slug: string;
    port: number | null;
    servicePorts: Record<string, number>;
    backupPolicyId: string | null;
    newDomains: string[];
  };
  env: { vars: HistoryEntry[]; versions: MovedVersion[] };
  previewEnv: { vars: HistoryEntry[]; versions: MovedVersion[] };
  groups: string[];
  services: MovedService[];
  volumes: ProjectVolume[];
  hosts: MovedHost[];
  tasks: ProjectTasksTable[];
  maintenance: { design: string | null; before: MaintenanceBefore | null };
  notes: ProjectNotesTable[];
  badges: BadgeSettings | null;
  errors: { settings: ErrorSettings; dsnId: number; publicKey: string } | null;
  sleep: { enabled: boolean; idleMinutes: number } | null;
  oneTime: OneTimeCommandsTable[];
  /** The cron checks tied to it, by name: they stay over there, and the page here offers to tie them again. */
  heartbeats: string[];
}

function openCredentials(value: string): MovedService["row"]["credentials"] {
  try {
    const parsed = JSON.parse(decrypt(value)) as Record<string, unknown>;
    return {
      user: typeof parsed.user === "string" ? parsed.user : "",
      password: typeof parsed.password === "string" ? parsed.password : "",
      database: typeof parsed.database === "string" ? parsed.database : "",
    };
  } catch {
    // A credential this key cannot read cannot be carried either: the other
    // server makes the database with new ones, and the restore says so.
    return null;
  }
}

/** The package, on the server the project leaves. */
export async function buildPackage(
  project: ProjectsTable,
  input: { moveId: string; sourceName: string; options: MovePackage["options"] }
): Promise<MovePackage> {
  const db = await getDb();
  const [groups, services, hosts, tasks, maintenance, oneTime, heartbeats] = await Promise.all([
    db
      .selectFrom("project_env_groups")
      .innerJoin("env_groups", "env_groups.id", "project_env_groups.group_id")
      .select(["env_groups.name as name"])
      .where("project_env_groups.project_id", "=", project.id)
      .orderBy("project_env_groups.position")
      .execute(),
    // A database of the project in the trash stays here, in its own entry.
    db.selectFrom("services").selectAll().where("project_id", "=", project.id).where("trashed_at", "is", null).execute(),
    db
      .selectFrom("project_hosts")
      .innerJoin("domains", "domains.id", "project_hosts.domain_id")
      .select([
        "project_hosts.id",
        "project_hosts.hostname",
        "project_hosts.subdomain",
        "project_hosts.public_access",
        "project_hosts.auth_user",
        "project_hosts.auth_hash",
        "project_hosts.redirect_to",
        "domains.name as domain",
      ])
      .where("project_hosts.project_id", "=", project.id)
      .execute(),
    db.selectFrom("project_tasks").selectAll().where("project_id", "=", project.id).execute(),
    db.selectFrom("project_maintenance").selectAll().where("project_id", "=", project.id).executeTakeFirst(),
    db.selectFrom("one_time_commands").selectAll().where("project_id", "=", project.id).where("status", "=", "queued").execute(),
    db.selectFrom("heartbeat_checks").select("name").where("project_id", "=", project.id).execute(),
  ]);

  const movedServices: MovedService[] = [];
  for (const service of services) {
    const databases = await db.selectFrom("service_databases").select("name").where("service_id", "=", service.id).execute();
    movedServices.push({ row: { ...service, credentials: openCredentials(service.credentials) }, databases: databases.map((d) => d.name) });
  }

  let volumes: ProjectVolume[] = [];
  if (project.runtime_type === "docker" || project.runtime_type === "compose") {
    try {
      volumes = await projectVolumes(project.slug);
    } catch (err) {
      // Never a move that leaves a volume behind without saying so.
      throw new Error(`I volumi del progetto non si leggono: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const sleepRow = await loadSleepRow(project.id);

  return {
    v: 1,
    moveId: input.moveId,
    sourceName: input.sourceName,
    project: { ...project, builder_config: openContract(project.builder_config, project.id) },
    options: input.options,
    env: await exportForMove({ scope: "project", projectId: project.id }),
    previewEnv: await exportForMove({ scope: "previews", projectId: project.id }),
    groups: groups.map((group) => group.name),
    services: movedServices,
    volumes,
    hosts: hosts.map((host) => ({
      id: host.id,
      hostname: host.hostname,
      domain: host.domain,
      subdomain: host.subdomain,
      publicAccess: host.public_access,
      authUser: host.auth_user,
      authHash: host.auth_hash,
      redirectTo: host.redirect_to,
      instant: isInstantHostname(host.hostname),
    })),
    tasks,
    maintenance: {
      design: await exportedDesign(project.id),
      before: maintenance
        ? { planned: maintenance.planned, note: maintenance.planned_note, until: maintenance.planned_until, since: maintenance.planned_since }
        : null,
    },
    notes: await exportedNotes(project.id),
    badges: await exportedBadges(project.id),
    errors: await exportedErrorSource(project.id),
    sleep: sleepRow ? parseSleepSettings(sleepRow) : null,
    oneTime,
    heartbeats: heartbeats.map((check) => check.name),
  };
}

/**
 * What a package says, read again on the other side: nothing in it is trusted
 * as it came. Its slug, its volumes, its names, its tasks and its commands are
 * held to this panel's own rules (lib/move-package.ts), and a package that
 * breaks one is refused whole.
 */
export function readPackage(raw: unknown): MovePackage {
  const pkg = raw as Partial<MovePackage> | null;
  if (!pkg || pkg.v !== 1 || typeof pkg.moveId !== "string" || !pkg.project || typeof pkg.project.id !== "string") {
    throw new Error("Il pacchetto del trasloco non è di una versione che questo server conosce");
  }
  const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  const env = (value: unknown) => {
    const v = (value ?? {}) as { vars?: unknown; versions?: unknown };
    return { vars: list<HistoryEntry>(v.vars), versions: list<MovedVersion>(v.versions) };
  };
  const read: MovePackage = {
    v: 1,
    moveId: pkg.moveId,
    sourceName: typeof pkg.sourceName === "string" ? pkg.sourceName.slice(0, 100) : "un altro server",
    project: pkg.project,
    options: {
      slug: String(pkg.options?.slug ?? pkg.project.slug),
      port: typeof pkg.options?.port === "number" ? pkg.options.port : null,
      servicePorts: (pkg.options?.servicePorts ?? {}) as Record<string, number>,
      backupPolicyId: typeof pkg.options?.backupPolicyId === "string" ? pkg.options.backupPolicyId : null,
      newDomains: list<string>(pkg.options?.newDomains).filter((name) => typeof name === "string"),
    },
    env: env(pkg.env),
    previewEnv: env(pkg.previewEnv),
    groups: list<string>(pkg.groups).filter((name) => typeof name === "string"),
    services: list<MovedService>(pkg.services),
    volumes: list<ProjectVolume>(pkg.volumes),
    hosts: list<MovedHost>(pkg.hosts),
    tasks: list<ProjectTasksTable>(pkg.tasks),
    maintenance: {
      design: typeof pkg.maintenance?.design === "string" ? pkg.maintenance.design : null,
      before: pkg.maintenance?.before ?? null,
    },
    notes: list<ProjectNotesTable>(pkg.notes),
    badges: pkg.badges === null || pkg.badges === undefined ? null : readBadgeSettings(pkg.badges),
    errors:
      pkg.errors && typeof pkg.errors === "object"
        ? (() => {
            const settings = readErrorSettings((pkg.errors as { settings?: unknown }).settings, normalizeOrigin);
            const { dsnId, publicKey } = pkg.errors as { dsnId?: unknown; publicKey?: unknown };
            return settings && typeof dsnId === "number" && typeof publicKey === "string" ? { settings, dsnId, publicKey } : null;
          })()
        : null,
    sleep: pkg.sleep && typeof pkg.sleep === "object" ? { enabled: pkg.sleep.enabled === true, idleMinutes: Number(pkg.sleep.idleMinutes) } : null,
    oneTime: list<OneTimeCommandsTable>(pkg.oneTime),
    heartbeats: list<string>(pkg.heartbeats).filter((name) => typeof name === "string").map((name) => name.slice(0, 100)).slice(0, 50),
  };
  const problem = movePackageProblem(read);
  if (problem) throw new Error(`Pacchetto del trasloco rifiutato: ${problem}`);
  return read;
}

/** The container a database gets over there, under the project's slug there. */
export function containerOn(service: Pick<ServicesTable, "name">, slug: string): string {
  return serviceContainerName(service.name, slug);
}

/** Credentials sealed again with this server's key, the connection string with the port it publishes here. */
export function sealCredentials(credentials: { user: string; password: string; database: string; connectionString: string }): string {
  return encrypt(JSON.stringify(credentials));
}

/** A webhook secret of this server's own: the hook is pointed here with it at the end. */
export function newWebhookSecret(): string {
  return crypto.randomBytes(20).toString("hex");
}
