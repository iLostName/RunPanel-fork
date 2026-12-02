import fs from "fs";
import type { Transaction } from "kysely";
import { audit } from "@/lib/audit";
import { parseContractJson } from "@/lib/deploy-contract";
import { getDb, nowIso } from "@/lib/db";
import type { Database, ProjectHostStatus, ProjectsTable, ServicesTable } from "@/lib/db/schema";
import { environmentKindOf } from "@/lib/environments";
import { resolveInside } from "@/lib/fs-safe";
import { serviceEnvKey } from "@/lib/service-env";
import { serviceDisplayName } from "@/lib/service-name";
import {
  isIdle,
  lostHostLine,
  membersJson,
  planHostsRestore,
  projectSwitchesBack,
  projectSwitchesOff,
  purgeAfterOf,
  serviceSwitchesBack,
  serviceSwitchesOff,
  type ProjectSnapshot,
  type ServiceSnapshot,
  type SnapshotDetached,
  type SnapshotHost,
  type TrashSnapshot,
} from "@/lib/trash";
import { generateId } from "@/lib/utils";
import { deleteGrantsFor } from "@/lib/users";
import { syncGate } from "../access";
import { closeGate } from "../access-gate";
import { invalidateBadges } from "../badges/serve";
import { forgetSources } from "../errors/store";
import { cancelDeploy, clearQueuedDeploy } from "../deploy-queue";
import { connectToNetwork, disconnectFromNetwork, ensureProjectNetwork } from "../docker-network";
import { dockerTry } from "../docker/cli";
import { composeProjectName } from "../docker/compose";
import { appContainerName } from "../docker/labels";
import { ENV_FILE_MARKER, removeEnvFile } from "../env-file";
import { environmentsOf } from "../environments";
import { getRepoPath } from "../git-manager";
import { pm2ArtifactPaths } from "../process-drivers/pm2-driver";
import { processLogHub } from "../process-logs";
import { processManager } from "../process-manager";
import { deleteProject } from "../project-delete";
import { busyMessage, tryLock, type ReleaseLock } from "../project-lock";
import { projectWorkDir } from "../project-releases";
import { appIsUp, restartFromLastDeployment } from "../project-restart";
import { applyProxy, forgetCertificate } from "../proxy";
import { restartScheduleColumns } from "../restart-scheduler";
import { removeService, startService, stopService } from "../service-provisioner";
import { syncMoveBackupPins } from "../project-move/store";
import { measureItem } from "./size";
import * as store from "./store";
import type { TrashItem } from "./store";

/**
 * The trash: putting a project or a database in it, bringing it back, and
 * deleting it for good. The rules are `lib/trash.ts`; the rows `store.ts`.
 *
 * Into the trash, a project stops like «Ferma» and loses what would start it
 * again by itself — autostart, auto-deploy, the scheduled restart, its tasks,
 * a planned maintenance, a restart policy of `always` — each saved in the
 * entry's snapshot. Its addresses are freed and nginx forgets them; its
 * gate closes; the files holding its variables in clear go (a start writes
 * them again). Its code, images, volumes, checkout, backups and row stay, so
 * its port, slug and names stay taken. A staging copy goes with production,
 * in the same entry; previews are deleted for real, as before, and come back
 * with the next push. Databases go with it or are detached, as asked.
 *
 * The delete for good is still `deleteProject`, run by the sweep after seven
 * days or by «Elimina per sempre»: it does exactly what deleting did before.
 */

const CANCEL_WAIT_MS = 15_000;
const SKIPPED_REASON = "Progetto nel cestino";

export type TrashOutcome =
  | {
      ok: true;
      item: TrashItem;
      servicesKept: number;
      environmentsTrashed: number;
      /** Previews are deleted for real, as before: they come back with the next push. */
      previewsDeleted: { id: string; name: string }[];
    }
  | { ok: false; status: 409; error: string; previewsDeleted: { id: string; name: string }[] };

async function settleDeploy(projectId: string): Promise<void> {
  const deploy = cancelDeploy(projectId);
  if (deploy) await Promise.race([deploy, new Promise((resolve) => setTimeout(resolve, CANCEL_WAIT_MS))]);
}

// --- Into the trash -------------------------------------------------------------------------

/**
 * Put a project in the trash: production with its staging (and a staging
 * already in the trash, whose entry joins this one), or an environment alone.
 * The caller has checked the permission and, for a production with
 * environments, that they were asked to go with it.
 */
export async function trashProject(
  project: ProjectsTable,
  opts: {
    deleteServices: boolean;
    userId: string | null;
    /**
     * The server it moved to (services/project-move): the entry says
     * «spostato su …», and bringing it back asks a confirmation more.
     */
    movedTo?: string;
    /** Taken by the caller already, as a move holds it for its last step. */
    underLock?: boolean;
    /** Whether it answered before the caller stopped it: what «Ripristina» starts again. */
    wasUp?: boolean;
  }
): Promise<TrashOutcome> {
  const environments = project.environment_of ? [] : await environmentsOf(project.id);
  const previews = environments.filter((row) => environmentKindOf(row) === "preview");
  const stagings = environments.filter((row) => environmentKindOf(row) !== "preview");
  // Staging first, as the delete takes them: production last.
  const asked = [...stagings.filter((row) => !row.trashed_at), project];
  const alreadyIn = stagings.filter((row) => row.trashed_at);

  // A deploy that went on running would put back what is being stopped.
  for (const row of asked) await settleDeploy(row.id);
  // Read again: a deploy just cancelled has changed the status it left.
  const db = await getDb();
  const going: ProjectsTable[] = [];
  for (const row of asked) {
    const now = await db.selectFrom("projects").selectAll().where("id", "=", row.id).executeTakeFirst();
    if (now && !now.trashed_at) going.push(now);
  }
  if (!going.some((row) => row.id === project.id)) {
    return { ok: false, status: 409, error: "Il progetto è già nel cestino, o non c'è più", previewsDeleted: [] };
  }

  const releases: ReleaseLock[] = [];
  const release = () => releases.splice(0).forEach((free) => free());
  for (const row of going) {
    if (opts.underLock && row.id === project.id) continue;
    const free = tryLock(row.id, "trash");
    if (!free) {
      release();
      return { ok: false, status: 409, error: busyMessage(row.id), previewsDeleted: [] };
    }
    releases.push(free);
  }

  const previewsDeleted: { id: string; name: string }[] = [];
  try {
    for (const preview of previews) {
      const outcome = await deleteProject(preview, { deleteServices: opts.deleteServices });
      if (!outcome.ok) return { ok: false, status: 409, error: `«${preview.name}»: ${outcome.error}`, previewsDeleted };
      previewsDeleted.push({ id: preview.id, name: preview.name });
    }

    const now = Date.now();
    const at = new Date(now).toISOString();
    const snapshot: TrashSnapshot = { projects: [], services: [] };
    const memberServices: string[] = [];
    let servicesKept = 0;
    let hadHosts = false;

    // One that fails half-way leaves the ones already in the trash in an
    // entry all the same: a row marked with no entry would be a project
    // nobody could see or bring back.
    let failure: unknown = null;
    for (const row of going) {
      try {
        const away = await putProjectAway(row, opts.deleteServices, at, row.id === project.id ? opts.wasUp : undefined);
        snapshot.projects.push(away.snapshot);
        snapshot.services.push(...away.services);
        memberServices.push(...away.services.map((s) => s.serviceId));
        servicesKept += away.snapshot.detached.length;
        hadHosts ||= away.snapshot.hosts.length > 0;
      } catch (err) {
        failure = err;
        break;
      }
    }
    if (snapshot.projects.length === 0) throw failure ?? new Error("Niente da mettere nel cestino");

    // A staging already in the trash joins this entry: it comes back, and goes, with production.
    const projects = snapshot.projects.map((p) => p.projectId);
    const holder = projects.includes(project.id) ? project : going.find((row) => row.id === projects[0]) ?? project;
    const merged: TrashItem[] = [];
    for (const staging of alreadyIn) {
      const held = await store.itemHolding("project", staging.id);
      if (!held || held.kind !== "project" || !isIdle(held.state)) continue;
      const theirs = store.openSnapshot(held);
      const members = store.membersOf(held);
      snapshot.projects.push(...theirs.projects);
      snapshot.services.push(...theirs.services);
      projects.push(...members.projects);
      memberServices.push(...members.services);
      merged.push(held);
    }

    const item: TrashItem = {
      id: generateId(),
      kind: "project",
      ref_id: holder.id,
      name: holder.name,
      members: membersJson({ projects, services: memberServices }),
      reason: opts.movedTo ? "moved" : "deleted",
      moved_to: opts.movedTo ?? null,
      delete_data: 0,
      snapshot: store.sealSnapshot(snapshot),
      bytes: null,
      kept: null,
      state: "trashed",
      outcome: null,
      error: null,
      trashed_by: opts.userId,
      trashed_at: at,
      purge_after: purgeAfterOf(now),
      warned_at: null,
      updated_at: at,
    };
    await db.insertInto("trash_items").values(item).execute();
    for (const old of merged) await store.deleteItem(old.id);

    invalidateBadges();
    // Its SDKs are refused from the next event, not after the cache's 30 seconds.
    forgetSources();
    if (hadHosts) void applyProxy().catch(() => undefined);
    void measureItem(item.id).catch(() => undefined);
    if (failure) throw failure;

    return { ok: true, item, servicesKept, environmentsTrashed: going.length - 1 + alreadyIn.length, previewsDeleted };
  } finally {
    release();
  }
}

/** One project of the entry: stopped, its switches off, its addresses freed, its row marked. Under its lock. */
async function putProjectAway(
  row: ProjectsTable,
  deleteServices: boolean,
  at: string,
  /** Whether it answered before something else stopped it: a move, whose window did. */
  wasUpBefore?: boolean
): Promise<{ snapshot: ProjectSnapshot; services: ServiceSnapshot[] }> {
  const db = await getDb();
  clearQueuedDeploy(row.id);
  processLogHub.detachAll(row.id);

  // A push waiting for its CI would start a deploy when the CI turns green.
  await db
    .updateTable("deployments")
    .set({ status: "skipped", error_message: SKIPPED_REASON, finished_at: at })
    .where("project_id", "=", row.id)
    .where("status", "=", "waiting")
    .execute();

  // Asleep counts as up: it is an app that answers when someone comes.
  const wasUp = wasUpBefore ?? (row.asleep_since !== null || (await appIsUp(row).catch(() => false)));

  // Stopped like «Ferma»: the container stays, with its image and volumes;
  // a native app leaves PM2, so nothing brings it back at boot.
  await closeGate("project", row.id);
  try {
    await processManager.stop(row.slug, row.runtime_type);
  } catch {
    /* already stopped, or Docker away: it is not running either way */
  }
  const restartPolicies = await holdRestartPolicies(row);
  removeClearEnvFiles(row);

  const [hosts, tasks, maintenance, groups, folder, linked] = await Promise.all([
    db
      .selectFrom("project_hosts")
      // Left: a name whose domain is somehow gone is still saved, and its restore says so.
      .leftJoin("domains", "domains.id", "project_hosts.domain_id")
      .select([
        "project_hosts.id",
        "project_hosts.hostname",
        "project_hosts.domain_id",
        "domains.name as domain_name",
        "project_hosts.subdomain",
        "project_hosts.public_access",
        "project_hosts.check_token",
        "project_hosts.status",
        "project_hosts.cert_expires_at",
        "project_hosts.auth_user",
        "project_hosts.auth_hash",
        "project_hosts.redirect_to",
        "project_hosts.created_at",
      ])
      .where("project_hosts.project_id", "=", row.id)
      .execute(),
    db.selectFrom("project_tasks").select("id").where("project_id", "=", row.id).where("enabled", "=", 1).execute(),
    db.selectFrom("project_maintenance").selectAll().where("project_id", "=", row.id).executeTakeFirst(),
    db
      .selectFrom("project_env_groups")
      .innerJoin("env_groups", "env_groups.id", "project_env_groups.group_id")
      .select(["env_groups.id", "env_groups.name"])
      .where("project_env_groups.project_id", "=", row.id)
      .execute(),
    row.folder_id ? db.selectFrom("folders").select(["id", "name"]).where("id", "=", row.folder_id).executeTakeFirst() : undefined,
    db.selectFrom("services").selectAll().where("project_id", "=", row.id).execute(),
  ]);

  const live = linked.filter((service) => !service.trashed_at);
  const services: ServiceSnapshot[] = [];
  const detached: SnapshotDetached[] = [];
  if (deleteServices) {
    for (const service of live) services.push(await stopForTrash(service));
  } else {
    // «Staccali», as the delete always did: off the project's network,
    // injection off, filed where the project was. They live on.
    for (const service of live) {
      await disconnectFromNetwork(service.container_name, row.slug).catch(() => undefined);
      detached.push({
        id: service.id,
        name: serviceDisplayName(service),
        injectEnv: service.inject_env,
        envKey: service.env_key,
        folderId: service.folder_id,
      });
    }
  }

  const snapshot: ProjectSnapshot = {
    v: 1,
    projectId: row.id,
    wasUp,
    autostart: row.autostart,
    autoDeploy: row.auto_deploy,
    restartCron: row.restart_cron,
    tasks: tasks.map((task) => task.id),
    maintenance: maintenance && maintenance.planned === 1
      ? { planned: 1, note: maintenance.planned_note, until: maintenance.planned_until, since: maintenance.planned_since }
      : null,
    hosts: hosts.map(
      (host): SnapshotHost => ({
        id: host.id,
        hostname: host.hostname,
        domainId: host.domain_id,
        domainName: host.domain_name ?? "",
        subdomain: host.subdomain,
        publicAccess: host.public_access,
        checkToken: host.check_token,
        status: host.status,
        certExpiresAt: host.cert_expires_at,
        authUser: host.auth_user,
        authHash: host.auth_hash,
        redirectTo: host.redirect_to,
        createdAt: host.created_at,
      })
    ),
    groups: groups.map((group) => ({ id: group.id, name: group.name })),
    folder: folder ? { id: folder.id, name: folder.name } : null,
    detached,
    restartPolicies,
  };

  // Every row in one go: a failure leaves the project stopped and out of the
  // trash, never half in it — and its restart policies as they were.
  try {
    await db.transaction().execute(async (trx) => {
      await writeTrashed(trx, row, snapshot, services, at);
    });
  } catch (err) {
    await releaseRestartPolicies(restartPolicies);
    throw err;
  }

  return { snapshot, services };
}

type Trx = Transaction<Database>;

/** The rows of one project going into the trash, with its databases. */
async function writeTrashed(trx: Trx, row: ProjectsTable, snapshot: ProjectSnapshot, services: readonly ServiceSnapshot[], at: string): Promise<void> {
  await trx
    .updateTable("projects")
    .set({
      ...projectSwitchesOff(),
      status: "stopped",
      crashed_at: null,
      asleep_since: null,
      trashed_at: at,
      updated_at: at,
    })
    .where("id", "=", row.id)
    .execute();
  for (const service of services) {
    await trx
      .updateTable("services")
      .set({ ...serviceSwitchesOff(), status: "stopped", crashed_at: null, trashed_at: at, updated_at: at })
      .where("id", "=", service.serviceId)
      .execute();
  }
  if (snapshot.detached.length > 0) {
    await trx
      .updateTable("services")
      .set({ project_id: null, inject_env: 0, folder_id: row.folder_id, updated_at: at })
      .where("id", "in", snapshot.detached.map((service) => service.id))
      .execute();
  }
  if (snapshot.tasks.length > 0) {
    await trx
      .updateTable("project_tasks")
      .set({ enabled: 0, next_run_at: null, schedule_zone: null })
      .where("project_id", "=", row.id)
      .where("id", "in", snapshot.tasks)
      .execute();
  }
  if (snapshot.maintenance) {
    await trx.updateTable("project_maintenance").set({ planned: 0 }).where("project_id", "=", row.id).execute();
  }
  // Freed now: whoever makes the project again usually wants the same name.
  await trx.deleteFrom("project_hosts").where("project_id", "=", row.id).execute();
  // Not recovered, just no longer watched.
  await trx
    .updateTable("uptime_incidents")
    .set({ ended_at: at, resolution: "paused" })
    .where("project_id", "=", row.id)
    .where("ended_at", "is", null)
    .execute();
}

/** One database stopped for the trash, and what it was: its row is written by the caller. */
async function stopForTrash(service: ServicesTable): Promise<ServiceSnapshot> {
  await closeGate("service", service.id);
  try {
    await stopService(service.container_name);
  } catch {
    /* already stopped, or Docker away */
  }
  return { v: 1, serviceId: service.id, wasUp: service.status === "running", autostart: service.autostart, restartCron: service.restart_cron };
}

/** One database: stopped, its switches off, its row marked. */
async function putServiceAway(service: ServicesTable, at: string): Promise<ServiceSnapshot> {
  const db = await getDb();
  const snapshot = await stopForTrash(service);
  await db
    .updateTable("services")
    .set({ ...serviceSwitchesOff(), status: "stopped", crashed_at: null, trashed_at: at, updated_at: at })
    .where("id", "=", service.id)
    .execute();
  return snapshot;
}

/** Put a database in the trash on its own. `deleteData` is what the sweep does with its volume. */
export async function trashService(
  service: ServicesTable,
  opts: { deleteData: boolean; userId: string | null }
): Promise<TrashItem> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const snapshot: TrashSnapshot = { projects: [], services: [await putServiceAway(service, at)] };
  const item: TrashItem = {
    id: generateId(),
    kind: "service",
    ref_id: service.id,
    name: serviceDisplayName(service),
    members: membersJson({ projects: [], services: [service.id] }),
    reason: "deleted",
    moved_to: null,
    delete_data: opts.deleteData ? 1 : 0,
    snapshot: store.sealSnapshot(snapshot),
    bytes: null,
    kept: null,
    state: "trashed",
    outcome: null,
    error: null,
    trashed_by: opts.userId,
    trashed_at: at,
    purge_after: purgeAfterOf(now),
    warned_at: null,
    updated_at: at,
  };
  const db = await getDb();
  await db.insertInto("trash_items").values(item).execute();
  void measureItem(item.id).catch(() => undefined);
  return item;
}

/**
 * The restart policy of the app's containers, set to `no` while it waits.
 * `unless-stopped`, the panel's own, never brings back a stopped container,
 * but `always` does at the next start of Docker — and nobody would see it.
 */
async function holdRestartPolicies(row: ProjectsTable): Promise<{ container: string; policy: string }[]> {
  if (row.runtime_type !== "docker" && row.runtime_type !== "compose") return [];
  const names =
    row.runtime_type === "docker"
      ? [appContainerName(row.slug)]
      : (
          (await dockerTry(["ps", "-a", "--filter", `label=com.docker.compose.project=${composeProjectName(row.slug)}`, "--format", "{{.Names}}"], {
            timeout: 15_000,
          }))?.stdout ?? ""
        )
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
  const held: { container: string; policy: string }[] = [];
  for (const container of names) {
    const read = await dockerTry(["inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}:{{.HostConfig.RestartPolicy.MaximumRetryCount}}", container], {
      timeout: 15_000,
    });
    const [name, retries] = (read?.stdout ?? "").trim().split(":");
    if (!name || name === "no" || name === "unless-stopped") continue;
    const policy = name === "on-failure" && Number(retries) > 0 ? `on-failure:${Number(retries)}` : name;
    if (await dockerTry(["update", "--restart", "no", container], { timeout: 15_000 })) held.push({ container, policy });
  }
  return held;
}

async function releaseRestartPolicies(held: readonly { container: string; policy: string }[]): Promise<void> {
  for (const { container, policy } of held) {
    if (!/^(always|on-failure(:\d+)?)$/.test(policy)) continue;
    await dockerTry(["update", "--restart", policy, container], { timeout: 15_000 });
  }
}

/**
 * The files that hold the project's variables in clear: the env file a
 * container mounts, PM2's generated files, and the dotenv a native app reads
 * in its folder (only one RunPanel wrote, recognised by its first line).
 * Every start writes them again.
 */
function removeClearEnvFiles(row: ProjectsTable): void {
  removeEnvFile(row.slug);
  for (const file of pm2ArtifactPaths(row.slug)) fs.rmSync(file, { force: true });
  const contract = parseContractJson(row.builder_config);
  if (!contract.envFile.enabled || row.runtime_type === "docker") return;
  for (const base of new Set([projectWorkDir(row.slug), getRepoPath(row.slug)])) {
    const target = resolveInside(base, contract.envFile.path);
    if (!target) continue;
    try {
      const first = fs.readFileSync(target, "utf8").split("\n", 1)[0];
      if (first === ENV_FILE_MARKER) fs.rmSync(target, { force: true });
    } catch {
      /* not there */
    }
  }
}

// --- Out of the trash ------------------------------------------------------------------------

export type StartResult = { ok: true } | { ok: false; status: 404 | 409; error: string };

/**
 * Bring an entry back, in the background: the caller answers 202 and the
 * page polls `GET /api/trash/{id}` until `restored` (or `failed`).
 */
export async function startRestore(item: TrashItem): Promise<StartResult> {
  if (!isIdle(item.state)) return { ok: false, status: 409, error: "È già in corso un'operazione su questa voce del cestino" };
  if (item.kind === "service") {
    const db = await getDb();
    const owner = await db
      .selectFrom("services")
      .innerJoin("projects", "projects.id", "services.project_id")
      .select(["projects.name", "projects.trashed_at"])
      .where("services.id", "=", item.ref_id)
      .executeTakeFirst();
    if (owner?.trashed_at) {
      return { ok: false, status: 409, error: `Il progetto «${owner.name}» è nel cestino: ripristina prima quello, e questo database torna con lui o da solo dopo` };
    }
  }
  if (!(await store.claimItem(item.id, ["trashed", "failed"], "restoring"))) {
    return { ok: false, status: 409, error: "È già in corso un'operazione su questa voce del cestino" };
  }
  void runRestore(item.id);
  return { ok: true };
}

async function runRestore(itemId: string): Promise<void> {
  const item = await store.getItem(itemId);
  if (!item) return;
  const lines: string[] = [];
  try {
    const snapshot = store.openSnapshot(item);
    // A database whose settings cannot be read (the panel's key changed)
    // still comes out of the trash, with the defaults: never left in it.
    const members = store.membersOf(item);
    const serviceIds = item.kind === "service" ? [item.ref_id] : members.services;
    const unread = serviceIds.filter((id) => !snapshot.services.some((snap) => snap.serviceId === id));
    if (unread.length > 0) lines.push("Le impostazioni di un database non si potevano leggere: torna con quelle predefinite, spento.");
    snapshot.services.push(...unread.map((serviceId): ServiceSnapshot => ({ v: 1, serviceId, wasUp: false, autostart: null, restartCron: null })));
    if (item.kind === "service") await restoreServices(snapshot.services, lines);
    else await restoreProjects(item, snapshot, lines);
    await store.updateItem(item.id, { state: "restored", outcome: JSON.stringify(lines), error: null });
    await releaseMoveBackups(item);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[trash] Ripristino di «${item.name}» non riuscito:`, message);
    await store.updateItem(item.id, { state: "failed", outcome: JSON.stringify(lines), error: message.slice(0, 500) }).catch(() => undefined);
  }
}

/** Databases back first: an app that starts looks for them. */
async function restoreServices(snapshots: readonly ServiceSnapshot[], lines: string[]): Promise<void> {
  const db = await getDb();
  for (const snap of snapshots) {
    const service = await db.selectFrom("services").selectAll().where("id", "=", snap.serviceId).executeTakeFirst();
    if (!service) {
      lines.push("Un database di questa voce non c'è più.");
      continue;
    }
    const schedule = await restartScheduleColumns(serviceSwitchesBack(snap).restart_cron).catch(() => ({ restart_cron: "", restart_next_at: null }));
    // Its variable may have been given to another database of the project
    // meanwhile (one in the trash gives none): it comes back linked, without it.
    let injectEnv = service.inject_env;
    if (service.project_id && injectEnv === 1) {
      const key = serviceEnvKey(service);
      const taken = await db
        .selectFrom("services")
        .select(["id", "type", "env_key", "inject_env", "name", "display_name"])
        .where("project_id", "=", service.project_id)
        .where("id", "!=", service.id)
        .where("trashed_at", "is", null)
        .where("inject_env", "=", 1)
        .execute();
      const holder = taken.find((other) => serviceEnvKey(other) === key);
      if (holder) {
        injectEnv = 0;
        lines.push(`${key} ora arriva da «${serviceDisplayName(holder)}»: «${serviceDisplayName(service)}» torna collegato senza la variabile.`);
      }
    }
    await db
      .updateTable("services")
      .set({ ...serviceSwitchesBack(snap), ...schedule, inject_env: injectEnv, trashed_at: null, updated_at: nowIso() })
      .where("id", "=", service.id)
      .execute();
    if (snap.wasUp) {
      try {
        await startService(service.container_name);
        await db.updateTable("services").set({ status: "running", crashed_at: null, updated_at: nowIso() }).where("id", "=", service.id).execute();
      } catch (err) {
        lines.push(`«${serviceDisplayName(service)}» non è ripartito: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      }
    }
    await syncGate("service", service.id, service, { publicPort: service.port, label: serviceDisplayName(service) }).catch(() => undefined);
  }
}

async function restoreProjects(item: TrashItem, snapshot: TrashSnapshot, lines: string[]): Promise<void> {
  const db = await getDb();
  const members = store.membersOf(item);
  await restoreServices(snapshot.services, lines);

  // Production first, then its staging: both come back before either starts.
  const rows = (await db.selectFrom("projects").selectAll().where("id", "in", members.projects.length > 0 ? members.projects : [item.ref_id]).execute()).sort(
    (a, b) => Number(a.environment_of !== null) - Number(b.environment_of !== null)
  );
  let hostsBack = false;
  for (const row of rows) {
    const snap = snapshot.projects.find((p) => p.projectId === row.id) ?? null;
    const free = tryLock(row.id, "trash");
    if (!free) throw new Error(busyMessage(row.id));
    try {
      hostsBack = (await putProjectBack(row, snap, lines)) || hostsBack;
    } finally {
      free();
    }
  }
  invalidateBadges();
  forgetSources();
  if (hostsBack) await applyProxy().catch(() => undefined);

  for (const row of rows) {
    const snap = snapshot.projects.find((p) => p.projectId === row.id) ?? null;
    if (snap?.wasUp) {
      const started = await restartFromLastDeployment(row.id);
      if ("error" in started) lines.push(`«${row.name}» non è ripartito: ${started.error}`.slice(0, 300));
    } else {
      // Stopped as it was: its port's gate holds even so, as at boot.
      await syncGate("project", row.id, row, { publicPort: row.port, label: row.name }).catch(() => undefined);
    }
  }
}

/** One project's row and settings as they were; true when an address came back. Under its lock. */
async function putProjectBack(row: ProjectsTable, snap: ProjectSnapshot | null, lines: string[]): Promise<boolean> {
  const db = await getDb();
  const now = nowIso();
  if (!snap) {
    // Nothing to put back but the row itself.
    await db.updateTable("projects").set({ trashed_at: null, updated_at: now }).where("id", "=", row.id).execute();
    lines.push(`Le impostazioni di «${row.name}» non si potevano leggere: è tornato con l'avvio automatico, il deploy automatico e le attività spenti.`);
    return false;
  }

  await releaseRestartPolicies(snap.restartPolicies ?? []);

  const switches = projectSwitchesBack(snap);
  const schedule = await restartScheduleColumns(switches.restart_cron).catch(() => ({ restart_cron: "", restart_next_at: null }));
  let folderId = row.folder_id;
  if (snap.folder && !folderId) {
    lines.push(`La cartella «${snap.folder.name}» non c'è più: «${row.name}» torna fuori dalle cartelle.`);
    folderId = null;
  }

  // Addresses: back where free, with their domain still there.
  const [taken, panelTaken, domains] = await Promise.all([
    db
      .selectFrom("project_hosts")
      .innerJoin("projects", "projects.id", "project_hosts.project_id")
      .select(["project_hosts.hostname", "projects.name"])
      .where("project_hosts.hostname", "in", snap.hosts.length > 0 ? snap.hosts.map((h) => h.hostname) : [""])
      .execute(),
    db.selectFrom("panel_hosts").select("hostname").execute(),
    db.selectFrom("domains").select(["id", "name"]).execute(),
  ]);
  const owners = new Map<string, string>(taken.map((t) => [t.hostname, t.name]));
  for (const panel of panelTaken) owners.set(panel.hostname, "il pannello");
  const plan = planHostsRestore(snap.hosts, owners, new Map(domains.map((d) => [d.name, d.id])));
  for (const lost of plan.lost) lines.push(lostHostLine(lost, row.name));

  const groupsNow = new Set(
    (await db.selectFrom("project_env_groups").select("group_id").where("project_id", "=", row.id).execute()).map((g) => g.group_id)
  );
  for (const group of snap.groups) {
    if (!groupsNow.has(group.id)) lines.push(`Il gruppo di variabili «${group.name}» non c'è più: le sue variabili non arrivano più a «${row.name}».`);
  }

  const relink = await planRelink(row, snap.detached, lines);

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("projects")
      .set({ ...switches, ...schedule, folder_id: folderId, trashed_at: null, updated_at: now })
      .where("id", "=", row.id)
      .execute();
    if (snap.tasks.length > 0) {
      // No next run: the scheduler works it out, and never runs a task for having none.
      await trx.updateTable("project_tasks").set({ enabled: 1, next_run_at: null }).where("project_id", "=", row.id).where("id", "in", snap.tasks).execute();
    }
    if (snap.maintenance) {
      await trx
        .updateTable("project_maintenance")
        .set({ planned: 1, planned_note: snap.maintenance.note, planned_until: snap.maintenance.until, planned_since: snap.maintenance.since })
        .where("project_id", "=", row.id)
        .execute();
    }
    for (const host of plan.restore) {
      await trx
        .insertInto("project_hosts")
        .values({
          id: host.id,
          project_id: row.id,
          domain_id: host.domainId,
          subdomain: host.subdomain,
          hostname: host.hostname,
          public_access: host.publicAccess,
          check_token: host.checkToken,
          // The certificate stayed on disk; nginx serves it again if it is still valid.
          status: host.status === "issuing" ? "pending" : (host.status as ProjectHostStatus),
          last_error: null,
          apply_error: null,
          cert_expires_at: host.certExpiresAt,
          auth_user: host.authUser,
          auth_hash: host.authHash,
          redirect_to: host.redirectTo,
          created_at: host.createdAt,
          updated_at: now,
        })
        .execute();
    }
    for (const link of relink) {
      await trx
        .updateTable("services")
        .set({ project_id: row.id, inject_env: link.injectEnv, env_key: link.envKey, folder_id: null, updated_at: now })
        .where("id", "=", link.id)
        .where("project_id", "is", null)
        .execute();
    }
  });

  for (const link of relink) {
    await ensureProjectNetwork(row.slug).catch(() => undefined);
    await connectToNetwork(link.container, row.slug).catch(() => undefined);
  }
  return plan.restore.length > 0;
}

/** The databases «staccali» left standalone, linked again where nothing else took them meanwhile. */
async function planRelink(
  row: ProjectsTable,
  detached: readonly SnapshotDetached[],
  lines: string[]
): Promise<{ id: string; container: string; injectEnv: number | null; envKey: string | null }[]> {
  if (detached.length === 0) return [];
  const db = await getDb();
  const out: { id: string; container: string; injectEnv: number | null; envKey: string | null }[] = [];
  const siblings = await db
    .selectFrom("services")
    .select(["id", "type", "env_key", "inject_env"])
    .where("project_id", "=", row.id)
    .where("trashed_at", "is", null)
    .execute();
  const provided = new Set(siblings.filter((s) => s.inject_env === 1).map((s) => serviceEnvKey(s)));
  for (const d of detached) {
    const service = await db.selectFrom("services").selectAll().where("id", "=", d.id).executeTakeFirst();
    if (!service) {
      lines.push(`Il database «${d.name}» non c'è più: «${row.name}» torna senza.`);
      continue;
    }
    if (service.trashed_at) {
      lines.push(`Il database «${d.name}» è nel cestino: ripristinalo a parte e ricollegalo.`);
      continue;
    }
    if (service.project_id !== null) {
      lines.push(`Il database «${d.name}» ora è collegato a un altro progetto: resta lì.`);
      continue;
    }
    let injectEnv = d.injectEnv;
    const key = serviceEnvKey({ type: service.type, env_key: d.envKey });
    if (injectEnv === 1 && provided.has(key)) {
      injectEnv = 0;
      lines.push(`${key} ora arriva da un altro database: «${d.name}» torna collegato senza la variabile.`);
    }
    if (injectEnv === 1) provided.add(key);
    out.push({ id: service.id, container: service.container_name, injectEnv, envKey: d.envKey });
  }
  return out;
}

// --- For good --------------------------------------------------------------------------------

/** Delete an entry for good, in the background: the caller answers 202. */
export async function startPurge(item: TrashItem, userId: string | null): Promise<StartResult> {
  if (!(await store.claimItem(item.id, ["trashed", "failed"], "purging"))) {
    return { ok: false, status: 409, error: "È già in corso un'operazione su questa voce del cestino" };
  }
  void runPurge(item.id, userId);
  return { ok: true };
}

/**
 * The delete for good of one entry, claimed already. True when it is gone.
 * An error leaves the entry in the trash, `failed`, with why — the sweep
 * tries it again at its next round.
 */
export async function runPurge(itemId: string, userId: string | null): Promise<{ ok: boolean; error: string | null }> {
  const item = await store.getItem(itemId);
  if (!item) return { ok: true, error: null };
  try {
    if (item.kind === "service") await purgeService(item);
    else await purgeProjects(item);
    await store.deleteItem(item.id);
    await releaseMoveBackups(item);
    await audit({
      userId,
      category: "delete",
      action: item.kind === "service" ? "service.purge" : "project.purge",
      scope: item.kind === "service" ? "service" : "project",
      scopeId: item.ref_id,
      detail: userId ? `«${item.name}» eliminato per sempre dal cestino` : `«${item.name}» eliminato per sempre dalla pulizia del cestino`,
    });
    return { ok: true, error: null };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error(`[trash] Eliminazione di «${item.name}» non riuscita:`, message);
    await store.updateItem(item.id, { state: "failed", error: message }).catch(() => undefined);
    return { ok: false, error: message };
  }
}

/**
 * The copy a move left behind is no longer waiting: the backup the move took
 * loses its pin, and its destination's retention decides from now on
 * (services/project-move). Only for an entry left by a move; never fatal.
 */
async function releaseMoveBackups(item: TrashItem): Promise<void> {
  if (item.kind !== "project" || item.reason !== "moved") return;
  const members = store.membersOf(item);
  await syncMoveBackupPins(members.projects.length > 0 ? members.projects : [item.ref_id]).catch(() => 0);
}

/** A database for good: exactly what its DELETE did before the trash. */
async function purgeService(item: TrashItem): Promise<void> {
  const db = await getDb();
  const service = await db.selectFrom("services").selectAll().where("id", "=", item.ref_id).executeTakeFirst();
  // Gone already: taken with its project, or by hand.
  if (!service) return;
  const project = service.project_id
    ? await db.selectFrom("projects").select("slug").where("id", "=", service.project_id).executeTakeFirst()
    : undefined;
  await closeGate("service", service.id);
  await removeService(service.container_name, {
    removeData: item.delete_data === 1,
    service: { type: service.type, name: service.name, projectSlug: project?.slug },
  });
  await db.deleteFrom("services").where("id", "=", service.id).execute();
  await deleteGrantsFor("service", service.id);
}

/**
 * A project's entry for good: its staging, then production, each with
 * `deleteProject` — the delete as it always was. A database in the trash on
 * its own that still belongs to one of them goes first, its own way: the
 * project's delete would take its row and leave a nameless volume.
 */
async function purgeProjects(item: TrashItem): Promise<void> {
  const db = await getDb();
  const members = store.membersOf(item);
  const projectIds = members.projects.length > 0 ? members.projects : [item.ref_id];
  const snapshot = store.openSnapshot(item);

  const loose = (await db.selectFrom("services").select(["id", "project_id"]).where("project_id", "in", projectIds).execute()).filter(
    (service) => !members.services.includes(service.id)
  );
  for (const service of loose) {
    const held = await store.itemHolding("service", service.id);
    if (held && held.id !== item.id && held.kind === "service") {
      await purgeService(held);
      await store.deleteItem(held.id);
    }
  }

  const rows = (await db.selectFrom("projects").selectAll().where("id", "in", projectIds).execute()).sort(
    (a, b) => Number(b.environment_of !== null) - Number(a.environment_of !== null)
  );
  for (const row of rows) {
    const withServices = (await db.selectFrom("services").select("id").where("project_id", "=", row.id).execute()).length > 0;
    // Moved to another server (services/project-move): the same id lives
    // there, and its grants are the cluster's — they stay.
    const outcome = await deleteProject(row, { deleteServices: withServices, keepGrants: item.reason === "moved" });
    if (!outcome.ok) throw new Error(`«${row.name}»: ${outcome.error}`);
  }

  // Its addresses were freed when it went in: their certificates go now,
  // unless the name belongs to someone else since (forgetCertificate asks).
  for (const host of snapshot.projects.flatMap((p) => p.hosts)) forgetCertificate(host.hostname);
}

// --- The whole trash -------------------------------------------------------------------------

/** «Svuota il cestino»: every idle entry, for good, one after the other in the background. */
export async function emptyTrash(userId: string | null): Promise<string[]> {
  const items = (await store.listItems()).filter((item) => isIdle(item.state));
  const claimed: string[] = [];
  for (const item of items) {
    if (await store.claimItem(item.id, ["trashed", "failed"], "purging")) claimed.push(item.id);
  }
  void (async () => {
    // Databases first, as the sweep does.
    const ordered = (await Promise.all(claimed.map((id) => store.getItem(id)))).filter((item): item is TrashItem => item !== null);
    ordered.sort((a, b) => Number(a.kind === "project") - Number(b.kind === "project"));
    for (const item of ordered) await runPurge(item.id, userId);
  })();
  return claimed;
}
