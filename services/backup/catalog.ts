import { parseBackupSettings, type ProjectBackupSettings } from "@/lib/backup-settings";
import { describeCron } from "@/lib/cron";
import { cronSentence } from "@/lib/schedule";
import { getDb } from "@/lib/db";
import { staleWhileRevalidate } from "@/lib/stale-cache";
import type { BackupCopyStatus, BackupRunStatus, ProjectsTable } from "@/lib/db/schema";
import { readOrder } from "@/lib/backup-copies";
import { readLogFile } from "../log-file";
import { loadCopies, type CopyRecord } from "./copies";
import { listDumpableDatabases } from "./dumpers";
import { keyAvailability } from "./keyring";
import { loadPolicyDestinations } from "./policy-destinations";
import { backupLogPath } from "./paths";
import { backupDocker, listProjectVolumes, projectOwner, projectVolumes } from "./project-export";
import { parseTargets } from "./scheduler";
import type { BackupTarget } from "./types";
import { stackServices, volumeUsers } from "./volume-ops";
import { serviceDisplayName } from "@/lib/service-name";

/**
 * The read side: what the pages ask for.
 *
 * It lives next to the engine rather than in the route handlers because three
 * different routes want the same shapes, and because a query that decides what
 * "the last backup" means should have one answer, not one per page.
 */

export interface PolicyView {
  id: string;
  name: string;
  enabled: boolean;
  cron: string;
  /** The expression in words, so the list never shows raw cron to a human. */
  schedule: string;
  timezone: string | null;
  destinationId: string;
  destinationName: string | null;
  /** `local` or `s3`: "sul disco di questo server" and "su <nome>" are different sentences. */
  destinationType: string | null;
  targets: BackupTarget[];
  retentionCount: number | null;
  retentionDays: number | null;
  retentionBytes: number | null;
  includeSecretKey: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: BackupRunStatus | null;
  /**
   * Every destination, in order: the first is the primary, the one
   * `destinationId` names; each other one receives a copy of the same archive.
   */
  destinations: PolicyDestinationView[];
}

export interface PolicyDestinationView {
  destinationId: string;
  destinationName: string | null;
  destinationType: string | null;
  /** Null: the policy's own rule. Every field null: keep every copy. */
  retention: { count: number | null; days: number | null; bytes: number | null } | null;
}

export async function listPolicies(): Promise<PolicyView[]> {
  const db = await getDb();

  const [policies, destinations] = await Promise.all([
    db.selectFrom("backup_policies").selectAll().orderBy("created_at", "asc").execute(),
    db.selectFrom("backup_destinations").select(["id", "name", "type"]).execute(),
  ]);

  const byId = new Map(destinations.map((d) => [d.id, d]));
  const lists = await loadPolicyDestinations(policies);

  // One query for every policy's latest run rather than one per policy: the
  // list is rendered on every poll of the backups page.
  const latest = new Map<string, BackupRunStatus>();
  if (policies.length > 0) {
    const runs = await db
      .selectFrom("backup_runs")
      .select(["policy_id", "status", "started_at"])
      .where(
        "policy_id",
        "in",
        policies.map((p) => p.id)
      )
      .orderBy("started_at", "desc")
      .execute();

    for (const run of runs) {
      if (run.policy_id && !latest.has(run.policy_id)) {
        latest.set(run.policy_id, run.status);
      }
    }
  }

  return policies.map((policy) => ({
    id: policy.id,
    name: policy.name,
    enabled: policy.enabled === 1,
    cron: policy.cron,
    // The editor's own sentence when the expression is one of its shapes, the
    // parser's otherwise: one wording for the same schedule on every screen.
    schedule: cronSentence(policy.cron, policy.cron ? describeCron(policy.cron) : undefined),
    timezone: policy.timezone,
    destinationId: policy.destination_id,
    destinationName: byId.get(policy.destination_id)?.name ?? null,
    destinationType: byId.get(policy.destination_id)?.type ?? null,
    targets: parseTargets(policy.targets),
    retentionCount: policy.retention_count,
    retentionDays: policy.retention_days,
    retentionBytes: policy.retention_bytes,
    includeSecretKey: policy.include_secret_key === 1,
    lastRunAt: policy.last_run_at,
    nextRunAt: policy.next_run_at,
    lastStatus: latest.get(policy.id) ?? null,
    destinations: (lists.get(policy.id) ?? []).map((entry) => ({
      destinationId: entry.destinationId,
      destinationName: byId.get(entry.destinationId)?.name ?? null,
      destinationType: byId.get(entry.destinationId)?.type ?? null,
      retention: entry.retention,
    })),
  }));
}

export interface RunView {
  id: string;
  policyId: string | null;
  policyName: string | null;
  trigger: string;
  status: BackupRunStatus;
  archiveBytes: number | null;
  checksum: string | null;
  pinned: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** Null while the run is still going. */
  durationMs: number | null;
  hasArchive: boolean;
  errorMessage: string | null;
  /**
   * Where the archive went: "sul disco di questo server" and "su <bucket>" are
   * different promises. The primary copy — the first, in the policy's order,
   * that holds the archive; `copies` has every one.
   */
  destinationName: string | null;
  destinationType: string | null;
  /** The last "Verifica integrità", if one was ever run. */
  verification: { status: "ok" | "failed"; checkedAt: string } | null;
  encryption: RunEncryption | null;
  /** Every copy of the archive, in the policy's order. */
  copies: CopyView[];
}

export interface CopyView {
  id: string;
  /** Null once the destination is deleted: the copy may still be there, out of the panel's reach. */
  destinationId: string | null;
  /** Its name now, or the one it had when it was deleted. */
  destinationName: string;
  destinationType: string;
  /** On this server's disk: read first, nothing to download. */
  local: boolean;
  position: number;
  status: BackupCopyStatus;
  /** The destination's handle for the file. */
  ref: string | null;
  bytes: number | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

function toCopyView(copy: CopyRecord): CopyView {
  return {
    id: copy.id,
    destinationId: copy.destination_id,
    destinationName: copy.name,
    destinationType: copy.type,
    local: copy.local,
    position: copy.position,
    status: copy.status,
    ref: copy.ref,
    bytes: copy.bytes,
    errorMessage: copy.error_message,
    startedAt: copy.started_at,
    finishedAt: copy.finished_at,
  };
}

/**
 * How a run's archive is encrypted; null for one in clear. `keyCreatedAt` says
 * which password, by the day it was set; `usable`, whether this panel still
 * has it — when not, a restore asks for it.
 */
export interface RunEncryption {
  keyCreatedAt: string | null;
  usable: boolean;
}

export type KeyMap = Map<string, { createdAt: string; usable: boolean }>;

export function runEncryption(keyId: string | null, keys: KeyMap): RunEncryption | null {
  if (!keyId) return null;
  const key = keys.get(keyId);
  return { keyCreatedAt: key?.createdAt ?? null, usable: key?.usable ?? false };
}

type RunRow = {
  id: string;
  policy_id: string | null;
  policy_name: string | null;
  trigger: string;
  status: BackupRunStatus;
  destination_id: string | null;
  archive_bytes: number | null;
  archive_path: string | null;
  checksum: string | null;
  pinned: number;
  started_at: string;
  finished_at: string | null;
  error_message: string | null;
  encryption_key_id: string | null;
};

interface RunContextMaps {
  destinations: Map<string, { name: string; type: string }>;
  verifications: Map<string, { status: string; checked_at: string }>;
  keys: KeyMap;
  copies: Map<string, CopyRecord[]>;
}

/** The destinations, checks, keys and copies a page of runs refers to: a few queries, whatever the page size. */
async function runContext(runs: RunRow[]): Promise<RunContextMaps> {
  const db = await getDb();
  const ids = runs.map((run) => run.id);
  const [destinations, verifications, keys, copies] = await Promise.all([
    db.selectFrom("backup_destinations").select(["id", "name", "type"]).execute(),
    ids.length > 0
      ? db.selectFrom("backup_verifications").select(["run_id", "status", "checked_at"]).where("run_id", "in", ids).execute()
      : Promise.resolve([]),
    runs.some((run) => run.encryption_key_id) ? keyAvailability() : Promise.resolve<KeyMap>(new Map()),
    loadCopies(ids),
  ]);
  return {
    destinations: new Map(destinations.map((d) => [d.id, { name: d.name, type: d.type }])),
    verifications: new Map(verifications.map((v) => [v.run_id, v])),
    keys,
    copies,
  };
}

export async function listRuns(limit = 50, policyId?: string): Promise<RunView[]> {
  const db = await getDb();

  let query = db.selectFrom("backup_runs").selectAll().orderBy("started_at", "desc").limit(limit);
  if (policyId) query = query.where("policy_id", "=", policyId);

  const runs = await query.execute();
  const context = await runContext(runs);
  return runs.map((run) => toRunView(run, context));
}

function toRunView(run: RunRow, context?: RunContextMaps): RunView {
  const destination = run.destination_id ? context?.destinations.get(run.destination_id) : undefined;
  const verification = context?.verifications.get(run.id);
  const copies = context?.copies.get(run.id) ?? [];
  return {
    id: run.id,
    policyId: run.policy_id,
    policyName: run.policy_name,
    trigger: run.trigger,
    status: run.status,
    archiveBytes: run.archive_bytes,
    checksum: run.checksum,
    pinned: run.pinned === 1,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    durationMs: run.finished_at ? Date.parse(run.finished_at) - Date.parse(run.started_at) : null,
    // Something to download or restore from: a copy holding the archive on a
    // destination the panel can still reach.
    hasArchive: copies.length > 0 ? readOrder(copies).length > 0 : Boolean(run.archive_path),
    errorMessage: run.error_message,
    destinationName: destination?.name ?? null,
    destinationType: destination?.type ?? null,
    verification: verification
      ? { status: verification.status === "ok" ? "ok" : "failed", checkedAt: verification.checked_at }
      : null,
    encryption: runEncryption(run.encryption_key_id, context?.keys ?? new Map()),
    copies: copies.map(toCopyView),
  };
}

export interface RunDetail extends RunView {
  artifacts: {
    id: string;
    kind: string;
    refId: string | null;
    refName: string;
    entryPath: string;
    bytes: number;
    checksum: string | null;
    status: string;
    errorMessage: string | null;
    meta: unknown;
  }[];
  log: string;
}

export async function getRunDetail(runId: string): Promise<RunDetail | null> {
  const db = await getDb();
  const run = await db
    .selectFrom("backup_runs")
    .selectAll()
    .where("id", "=", runId)
    .executeTakeFirst();

  if (!run) return null;

  const artifacts = await db
    .selectFrom("backup_artifacts")
    .selectAll()
    .where("run_id", "=", runId)
    .orderBy("created_at", "asc")
    .execute();

  return {
    ...toRunView(run, await runContext([run])),
    artifacts: artifacts.map((artifact) => ({
      id: artifact.id,
      kind: artifact.kind,
      refId: artifact.ref_id,
      refName: artifact.ref_name,
      entryPath: artifact.entry_path,
      bytes: artifact.bytes,
      checksum: artifact.checksum,
      status: artifact.status,
      errorMessage: artifact.error_message,
      meta: artifact.meta ? safeJson(artifact.meta) : null,
    })),
    log: readLogFile(backupLogPath(runId)),
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface BackupOverview {
  lastRun: RunView | null;
  nextRunAt: string | null;
  totalBytes: number;
  runCount: number;
  /** Over the last seven days, so a run of failures is visible at a glance. */
  recent: { ok: number; failed: number };
  policiesEnabled: number;
}

export async function backupOverview(): Promise<BackupOverview> {
  const db = await getDb();

  const [runs, policies] = await Promise.all([
    db
      .selectFrom("backup_runs")
      .selectAll()
      .orderBy("started_at", "desc")
      .limit(200)
      .execute(),
    db.selectFrom("backup_policies").selectAll().execute(),
  ]);

  const weekAgo = Date.now() - 7 * 86_400_000;
  const recent = runs.filter((run) => Date.parse(run.started_at) >= weekAgo);

  const upcoming = policies
    .filter((policy) => policy.enabled === 1 && policy.next_run_at)
    .map((policy) => policy.next_run_at as string)
    .sort();

  return {
    lastRun: runs[0] ? toRunView(runs[0], await runContext([runs[0]])) : null,
    nextRunAt: upcoming[0] ?? null,
    totalBytes: runs.reduce((total, run) => total + (run.archive_bytes ?? 0), 0),
    runCount: runs.length,
    recent: {
      ok: recent.filter((run) => run.status === "success" || run.status === "partial").length,
      failed: recent.filter((run) => run.status === "failed").length,
    },
    policiesEnabled: policies.filter((policy) => policy.enabled === 1).length,
  };
}

export interface TargetCatalog {
  services: { id: string; name: string; type: string; version: string; databases: string[] }[];
  projects: { id: string; slug: string; name: string; sourceType: string; volumes: string[] }[];
}

/**
 * What a policy can be pointed at. The database and volume lists come from the
 * engines and from Docker's labels, not from our own rows, so the editor offers
 * what actually exists.
 */
/**
 * Cached view of `listTargets`, for the endpoint the policy editor polls.
 *
 * Building it runs a `docker exec` per database service and a `docker volume
 * ls` per project, and the backups page asks for it at the same moment the
 * policy form does — two identical answers computed side by side. Short TTL,
 * because the whole point of the list is that it reflects what exists now.
 */
export const targetsCache = staleWhileRevalidate(() => listTargets(), 15_000);

export async function listTargets(): Promise<TargetCatalog> {
  const db = await getDb();
  // What a policy can back up: not the trash, which no backup takes either.
  const [services, projects] = await Promise.all([
    db.selectFrom("services").selectAll().where("trashed_at", "is", null).orderBy("name", "asc").execute(),
    db.selectFrom("projects").selectAll().where("trashed_at", "is", null).orderBy("name", "asc").execute(),
  ]);

  const withDatabases = await Promise.all(
    services.map(async (service) => ({
      id: service.id,
      name: serviceDisplayName(service),
      type: service.type,
      version: service.version,
      // A stopped or unreachable engine simply offers nothing rather than
      // failing the whole catalogue.
      databases: await listDumpableDatabases(service).catch(() => []),
    }))
  );

  const withVolumes = await Promise.all(
    projects.map(async (project) => ({
      id: project.id,
      slug: project.slug,
      name: project.name,
      sourceType: project.source_type,
      volumes: await listProjectVolumes(project.slug).catch(() => []),
    }))
  );

  return { services: withDatabases, projects: withVolumes };
}

// --- One project's volumes, for its settings page ------------------------------

export interface ProjectBackupView {
  settings: ProjectBackupSettings;
  /** False when Docker could not be asked: the volume list is then unknown, not empty. */
  docker: boolean;
  volumes: {
    name: string;
    origin: "runpanel" | "compose";
    composeVolume: string | null;
    users: { name: string; state: string; rw: boolean; owned: boolean }[];
  }[];
  /** The Compose services a pre-backup command can run in. */
  services: string[];
  /** The policies that save this project's volumes, so the page can say whether anything does. */
  coverage: { id: string; name: string; enabled: boolean; scheduled: boolean }[];
}

export async function projectBackupView(project: ProjectsTable): Promise<ProjectBackupView> {
  const db = await getDb();
  const policies = await db
    .selectFrom("backup_policies")
    .select(["id", "name", "enabled", "cron", "targets"])
    .orderBy("created_at", "asc")
    .execute();

  const coverage = policies
    .filter((policy) =>
      parseTargets(policy.targets).some(
        (target) =>
          ((target.kind === "project" && target.id === project.id) || target.kind === "all-projects") &&
          target.include.includes("volumes")
      )
    )
    .map((policy) => ({
      id: policy.id,
      name: policy.name,
      enabled: policy.enabled === 1,
      scheduled: policy.cron !== "",
    }));

  const settings = parseBackupSettings(project.backup_settings);
  const owner = projectOwner(project.slug);

  try {
    const volumes = await projectVolumes(project.slug);
    const withUsers = await Promise.all(
      volumes.map(async (volume) => ({
        ...volume,
        users: (await volumeUsers(backupDocker, volume.name, owner, { all: true })).map((user) => ({
          name: user.name,
          state: user.state,
          rw: user.rw,
          owned: user.owned,
        })),
      }))
    );
    const services = await stackServices(backupDocker, owner);
    return { settings, docker: true, volumes: withUsers, services, coverage };
  } catch {
    return { settings, docker: false, volumes: [], services: [], coverage };
  }
}
