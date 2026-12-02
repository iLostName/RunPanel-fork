import fs from "fs";
import { gzipSync } from "zlib";
import { audit } from "@/lib/audit";
import type { Principal } from "@/lib/authz";
import { tryDecrypt } from "@/lib/crypto";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectsTable } from "@/lib/db/schema";
import { parseContractJson } from "@/lib/deploy-contract";
import { parseValue } from "@/lib/env-refs";
import { environmentKindOf } from "@/lib/environments";
import { projectReachesHost } from "@/lib/host-guard";
import { isHostPath, mountSource } from "@/lib/mount";
import { sealMovePayload } from "@/lib/move-seal";
import {
  MOVE_MAINTENANCE_NOTE,
  MOVE_PROTOCOL,
  PROBE_BYTES,
  autoRollbackDue,
  canAbort,
  canResume,
  cloudflareRestoreCalls,
  cloudflareSwitchCalls,
  dnsInstructions,
  dnsRollbackInstructions,
  inMaintenanceWindow,
  isActiveState,
  isMoveStep,
  missingConfirms,
  moveBackupName,
  movedDetail,
  nextStep,
  onFailure,
  phaseLabel,
  phaseStates,
  planMove,
  rollbackActions,
  rollbackInputOf,
  testPauseStep,
  viaWildcard,
  wildcardFor,
  type AddressSet,
  type AppState,
  type MaintenanceBefore,
  type MovePlan,
  type MoveStep,
  type OutJournal,
  type SourceFacts,
  type SourceHost,
  type TargetFacts,
} from "@/lib/project-move";
import { isInstantHostname } from "@/lib/proxy-names";
import { isAsleep } from "@/lib/sleep";
import { generateId } from "@/lib/utils";
import { activeRestoreId } from "../backup/restore";
import { activeBackupRunId, BackupBusyError, startBackup } from "../backup/runner";
import { buildDestination } from "../backup/destinations";
import { peerDestination, type PeerTransport } from "../backup/destinations/peer";
import { dedicatedPassword, sealWith } from "../backup/keyring";
import { signedFetch } from "../cluster/client";
import { clusterState, getMember } from "../cluster/state";
import { cancelDeploy, clearQueuedDeploy } from "../deploy-queue";
import { isDockerAvailable } from "../docker/cli";
import { listOwnedVolumes } from "../docker/volumes";
import { environmentsOf } from "../environments";
import { getRepoPath } from "../git-manager";
import { rotateBypass, setPlanned } from "../maintenance";
import { applyMaintenance } from "../maintenance-view";
import { notify } from "../notify";
import { processManager } from "../process-manager";
import { lockHolder, tryLock, type ReleaseLock } from "../project-lock";
import { appIsUp, restartFromLastDeployment } from "../project-restart";
import { answersToken } from "../proxy";
import { addressRecords, cloudflareToken, runCloudflareCalls, zoneOfName } from "../proxy/cloudflare";
import { isCloudflareAddress, resolvePublicly } from "../proxy/dns";
import { restartScheduleColumns } from "../restart-scheduler";
import { trashProject } from "../trash";
import { folderBytes, helperImage, volumeBytes } from "../trash/size";
import { buildPackage } from "./package";
import { undoIncoming } from "./target";
import { callTarget, retrying, targetMember, wait, type TargetMember } from "./remote";
import * as store from "./store";
import type { MoveRow } from "./store";

/**
 * The server a project leaves, which drives its move (lib/project-move.ts):
 * the check, then the steps one after the other, each written in the
 * journal before the next one starts, so a restart, an «Annulla» or a
 * failure finds it where it was.
 *
 * Before the switch, a failure that survives its retries undoes everything:
 * the other server deletes what it made, this one takes its maintenance
 * away, puts its settings back and starts the app again. From the switch on,
 * the move stops and waits for a person — the other server may already be
 * receiving visitors. A restart of the panel pauses it; paused inside the
 * maintenance window for ten minutes with nobody deciding, it goes back by
 * itself: the site is down.
 *
 * The project is never deleted here: at the end it goes into the trash
 * (R2) with «spostato su …», for seven days, as the point to come back to.
 */

interface Driver {
  controller: AbortController;
  abortRequested: boolean;
  abortReason: string | null;
  abortBy: string | null;
  dnsConfirmed: boolean;
  finishNow: boolean;
  rollingBack: boolean;
  lock: ReleaseLock | null;
  /** The last answer about the names, for the page. */
  dns: { hostname: string; ready: boolean; state: string }[];
}

const globalRef = globalThis as typeof globalThis & {
  __runpanelMoveDrivers?: Map<string, Driver>;
  __runpanelMoveTimers?: Map<string, ReturnType<typeof setTimeout>>;
};
const drivers = (globalRef.__runpanelMoveDrivers ??= new Map<string, Driver>());
const timers = (globalRef.__runpanelMoveTimers ??= new Map<string, ReturnType<typeof setTimeout>>());

class MoveError extends Error {
  constructor(
    message: string,
    public readonly status = 409,
    public readonly code: string | null = null
  ) {
    super(message);
    this.name = "MoveError";
  }
}
export { MoveError };

function line(journal: OutJournal, step: MoveStep, text: string): void {
  journal.lines.push({ at: nowIso(), step, text: text.slice(0, 300) });
  if (journal.lines.length > 200) journal.lines.splice(0, journal.lines.length - 200);
}

async function selfName(): Promise<string> {
  const state = await clusterState();
  const self = state ? await getMember(state.selfId) : null;
  return self?.name ?? "questo server";
}

async function readProject(id: string): Promise<ProjectsTable | null> {
  const db = await getDb();
  return (await db.selectFrom("projects").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

// --- The facts of this side ------------------------------------------------------------------------------

function appState(project: ProjectsTable, up: boolean): AppState {
  if (project.status === "deploying") return "deploying";
  if (isAsleep(project)) return "asleep";
  if (project.status === "running") return "running";
  if (project.status === "error" && up) return "error";
  return "stopped";
}

/**
 * Projects that stay here and read one of this project's databases, or its
 * address, through `${{ … }}` — in their own variables or in a shared group
 * attached to them. What each reads, by name: never a value.
 */
async function readersOf(project: ProjectsTable, serviceNames: Map<string, string>): Promise<{ service: string; project: string }[]> {
  const db = await getDb();
  /** The databases of this project a value names ("" for its address), or none. */
  const read = (sealed: string): string[] => {
    const value = tryDecrypt(sealed);
    if (!value || !value.includes("${{")) return [];
    const names: string[] = [];
    for (const segment of parseValue(value).segments) {
      if (segment.kind !== "ref") continue;
      const ref = segment.ref;
      if (ref.kind === "db" && ref.project === project.slug) names.push(serviceNames.get(ref.service) ?? ref.service);
      else if (ref.kind === "project" && ref.slug === project.slug) names.push("");
    }
    return names;
  };
  const found = new Map<string, { service: string; project: string }>();
  const own = await db
    .selectFrom("env_vars")
    .innerJoin("projects", "projects.id", "env_vars.project_id")
    .select(["env_vars.value", "projects.name"])
    .where("projects.id", "!=", project.id)
    .where("projects.trashed_at", "is", null)
    .execute();
  for (const row of own) for (const service of read(row.value)) found.set(`${service}:${row.name}`, { service, project: row.name });

  const groupReads = new Map<string, Set<string>>();
  for (const row of await db.selectFrom("env_group_vars").select(["group_id", "value"]).execute()) {
    for (const service of read(row.value)) {
      const set = groupReads.get(row.group_id) ?? new Set<string>();
      set.add(service);
      groupReads.set(row.group_id, set);
    }
  }
  if (groupReads.size > 0) {
    const attached = await db
      .selectFrom("project_env_groups")
      .innerJoin("projects", "projects.id", "project_env_groups.project_id")
      .select(["projects.name", "project_env_groups.group_id"])
      .where("project_env_groups.group_id", "in", [...groupReads.keys()])
      .where("projects.id", "!=", project.id)
      .where("projects.trashed_at", "is", null)
      .execute();
    for (const row of attached) {
      for (const service of groupReads.get(row.group_id) ?? []) found.set(`${service}:${row.name}`, { service, project: row.name });
    }
  }
  return [...found.values()];
}

/** The addresses a name has now, its wildcard if it goes through one. */
async function hostFacts(hostname: string, domain: string, cloudflareLinked: boolean): Promise<SourceHost> {
  const instant = isInstantHostname(hostname);
  if (instant) return { hostname, domain, instant, current: { v4: [], v6: [] }, wildcard: null, cloudflare: false, proxied: false };
  const addresses = (answer: { kind: string; addresses?: readonly string[] }) => (answer.kind === "found" ? [...(answer.addresses ?? [])] : []);
  const now = await resolvePublicly(hostname).catch(() => null);
  const current = { v4: now ? addresses(now.a) : [], v6: now ? addresses(now.aaaa) : [] };
  const wildcard = wildcardFor(hostname, domain);
  let through: string | null = null;
  if (wildcard && current.v4.length + current.v6.length > 0) {
    const probe = `rp-${generateId().toLowerCase().replace(/[^a-z0-9]/g, "")}.${hostname.slice(hostname.indexOf(".") + 1)}`;
    const random = await resolvePublicly(probe).catch(() => null);
    if (random && viaWildcard([...current.v4, ...current.v6], [...addresses(random.a), ...addresses(random.aaaa)])) through = wildcard;
  }
  const all = [...current.v4, ...current.v6];
  const proxied = all.length > 0 && all.every(isCloudflareAddress);
  return { hostname, domain, instant, current, wildcard: through, cloudflare: cloudflareLinked, proxied };
}

async function localDestinationId(): Promise<string | null> {
  const db = await getDb();
  const rows = await db.selectFrom("backup_destinations").selectAll().orderBy("is_default", "desc").orderBy("created_at", "asc").execute();
  for (const row of rows) {
    try {
      if (typeof buildDestination(row).localPath === "function") return row.id;
    } catch {
      /* a type this build cannot open */
    }
  }
  return null;
}

/** Why this server cannot start a move now, in words; null when it can. */
async function busyHere(projectId: string, moveId: string | null = null): Promise<string | null> {
  if (activeBackupRunId()) return "È in corso un backup: aspetta che finisca.";
  if (activeRestoreId()) return "È in corso un ripristino: aspetta che finisca.";
  const others = (await store.activeMoves()).filter((move) => move.id !== moveId);
  if (others.some((move) => move.project_id === projectId)) return "Questo progetto si sta già spostando.";
  if (others.length > 0) return "È in corso un altro trasloco su questo server: uno alla volta.";
  if (!moveId && lockHolder(projectId)) return "Il progetto è occupato da un'altra operazione: aspetta che finisca.";
  return null;
}

async function sourceFacts(project: ProjectsTable): Promise<SourceFacts> {
  const db = await getDb();
  const [environments, services, hosts, groups, heartbeats, lastGood, cloudflare] = await Promise.all([
    environmentsOf(project.id),
    db.selectFrom("services").selectAll().where("project_id", "=", project.id).where("trashed_at", "is", null).execute(),
    db
      .selectFrom("project_hosts")
      .innerJoin("domains", "domains.id", "project_hosts.domain_id")
      .select(["project_hosts.hostname", "domains.name as domain", "domains.cloudflare"])
      .where("project_hosts.project_id", "=", project.id)
      .execute(),
    db
      .selectFrom("project_env_groups")
      .innerJoin("env_groups", "env_groups.id", "project_env_groups.group_id")
      .select("env_groups.name")
      .where("project_env_groups.project_id", "=", project.id)
      .orderBy("project_env_groups.position")
      .execute(),
    db.selectFrom("heartbeat_checks").select("name").where("project_id", "=", project.id).execute(),
    db
      .selectFrom("deployments")
      .select(["started_at", "finished_at"])
      .where("project_id", "=", project.id)
      .where("status", "in", ["running", "superseded"])
      .orderBy("started_at", "desc")
      .executeTakeFirst(),
    cloudflareToken().catch(() => null),
  ]);
  const up = await appIsUp(project).catch(() => false);
  const docker = await isDockerAvailable().catch(() => false);

  // What the archive will weigh: the code, and every volume of the project — its databases' included.
  let bytes = (await folderBytes(getRepoPath(project.slug)).catch(() => null)) ?? 0;
  const volumes: string[] = [];
  if (docker) {
    const owned = await listOwnedVolumes({ project: project.slug }).catch(() => []);
    const image = owned.length > 0 ? await helperImage().catch(() => null) : null;
    for (const volume of owned) {
      bytes += (await volumeBytes(volume.name, image).catch(() => null)) ?? 0;
      if (project.runtime_type === "docker" || project.runtime_type === "compose") volumes.push(volume.name);
    }
  }

  const contract = parseContractJson(project.builder_config);
  const mounts = contract.docker.mounts.map(mountSource).filter((source) => isHostPath(source));
  const serviceNames = new Map(services.map((service) => [service.name, service.display_name || service.name]));
  const facts: SourceFacts = {
    name: project.name,
    slug: project.slug,
    port: project.port,
    runtime: project.runtime_type,
    environmentOf: project.environment_of,
    stagings: environments.filter((row) => environmentKindOf(row) !== "preview").length,
    previews: environments.filter((row) => environmentKindOf(row) === "preview").length,
    app: appState(project, up),
    bytes,
    services: services.map((service) => ({ id: service.id, name: service.display_name || service.name, type: service.type, port: service.port })),
    volumes,
    hosts: await Promise.all(hosts.slice(0, 20).map((host) => hostFacts(host.hostname, host.domain, host.cloudflare === 1 && Boolean(cloudflare)))),
    mounts,
    groups: groups.map((group) => group.name),
    readers: await readersOf(project, serviceNames).catch(() => []),
    heartbeats: heartbeats.map((check) => check.name),
    buildSeconds:
      lastGood?.finished_at && lastGood.started_at ? Math.max(0, Math.round((Date.parse(lastGood.finished_at) - Date.parse(lastGood.started_at)) / 1000)) : null,
    needsHost: projectReachesHost(project) || project.source_type === "upload",
    busy: await busyHere(project.id),
    localDestination: (await localDestinationId()) !== null,
    bytesPerSecond: null,
  };
  return facts;
}

/** The line between the two servers, measured with one piece of the size the archive travels in. */
async function measureLine(member: TargetMember, userId: string): Promise<number | null> {
  const piece = new Uint8Array(PROBE_BYTES);
  const started = Date.now();
  try {
    await callTarget(member, userId, "/api/cluster/moves/probe", { raw: piece, timeoutMs: 120_000 });
  } catch {
    return null;
  }
  const seconds = Math.max(0.05, (Date.now() - started) / 1000);
  return Math.round(PROBE_BYTES / seconds);
}

export interface MoveCheck {
  plan: MovePlan;
  target: { id: string; name: string };
  policies: { id: string; name: string }[];
  /** The archive the move would write, as estimated. */
  bytes: number;
}

/** The check of `GET …/move/check`, and of the start, which runs it again. */
export async function checkMove(project: ProjectsTable, userId: string, targetId: string): Promise<MoveCheck> {
  const member = await targetMember(targetId);
  const facts = await sourceFacts(project);
  const answer = await callTarget<{
    protocol: number;
    version: string;
    freeBytes: number | null;
    docker: boolean;
    proxy: boolean;
    usedPorts: number[];
    slugsTaken: string[];
    hostnamesTaken: string[];
    domains: { name: string; cloudflare: boolean }[];
    cloudflareDomains?: string[];
    groups: string[];
    addresses: AddressSet;
    instantDomain: string | null;
    projectExists: boolean;
    projectInTrash: boolean;
    busy: string | null;
    canCreate: boolean;
    canHost: boolean;
    policies: { id: string; name: string }[];
  }>(member, userId, "/api/cluster/moves/facts", {
    body: {
      projectId: project.id,
      slug: project.slug,
      hostnames: facts.hosts.map((host) => host.hostname),
      domains: [...new Set(facts.hosts.filter((host) => !host.instant).map((host) => host.domain))],
      groups: facts.groups,
    },
  });
  facts.bytesPerSecond = await measureLine(member, userId);
  const target: TargetFacts = {
    protocol: Number(answer.protocol) || 0,
    version: answer.version ?? null,
    freeBytes: typeof answer.freeBytes === "number" ? answer.freeBytes : null,
    docker: answer.docker === true,
    proxy: answer.proxy === true,
    ports: Array.isArray(answer.usedPorts) ? answer.usedPorts : [],
    slugs: Array.isArray(answer.slugsTaken) ? answer.slugsTaken : [],
    hostnames: Array.isArray(answer.hostnamesTaken) ? answer.hostnamesTaken : [],
    domains: Array.isArray(answer.domains) ? answer.domains : [],
    groups: Array.isArray(answer.groups) ? answer.groups : [],
    addresses: { v4: answer.addresses?.v4 ?? [], v6: answer.addresses?.v6 ?? [] },
    projectExists: answer.projectExists === true,
    busy: answer.busy ?? (answer.canCreate === false ? "Non hai il permesso «Creare progetti»." : null),
    canCreateDomains: answer.canHost === true,
    canHost: answer.canHost === true,
    policies: Array.isArray(answer.policies) ? answer.policies : [],
    // An older server does not say: the domains it has linked are the ones it covers.
    cloudflareDomains: Array.isArray(answer.cloudflareDomains) ? answer.cloudflareDomains : [],
  };
  const plan = planMove({ source: facts, target, from: await selfName(), to: member.name, instantDomain: answer.instantDomain ?? null });
  if (answer.projectInTrash) {
    const exists = plan.items.find((item) => item.id === "exists");
    if (exists) exists.text = `Su «${member.name}» c'è ancora la copia di prima di questo progetto, nel cestino: eliminala per sempre da lì e riprova.`;
  }
  return { plan, target: { id: member.id, name: member.name }, policies: target.policies.map((p) => ({ id: p.id, name: p.name })), bytes: facts.bytes };
}

// --- Start -----------------------------------------------------------------------------------------------------

export interface StartInput {
  target: string;
  confirm: string;
  accept: string[];
  dns?: "cloudflare" | "manual" | null;
  backupPolicyId?: string | null;
}

export async function startMove(project: ProjectsTable, ctx: { principal: Principal; userId: string }, input: StartInput): Promise<{ moveId: string }> {
  if (input.confirm !== project.name) throw new MoveError("Scrivi il nome del progetto per confermare", 400, "confirm");
  if (project.trashed_at) throw new MoveError("Il progetto è nel cestino", 409);
  if (await store.activeMoveOf(project.id)) throw new MoveError("Questo progetto si sta già spostando", 409, "busy");

  const check = await checkMove(project, ctx.userId, input.target);
  if (check.plan.blocked) {
    throw new MoveError(check.plan.items.find((item) => item.level === "block")?.text ?? "Il controllo non permette il trasloco", 409, "blocked");
  }
  const missing = missingConfirms(check.plan, input.accept);
  if (missing.length > 0) throw new MoveError("Conferma prima gli avvisi del controllo", 409, "confirm_warnings");
  if (input.backupPolicyId && !check.policies.some((policy) => policy.id === input.backupPolicyId)) {
    throw new MoveError("Pianificazione di backup non trovata sul server di arrivo", 400);
  }

  const moveId = generateId();
  const now = nowIso();
  const journal: OutJournal = {
    v: 1,
    targetName: check.target.name,
    options: { dns: input.dns ?? check.plan.dns, backupPolicyId: input.backupPolicyId ?? null, accept: [...new Set(input.accept)].slice(0, 100) },
    plan: {
      slug: check.plan.slug,
      port: check.plan.port,
      servicePorts: check.plan.servicePorts,
      newDomains: check.plan.newDomains,
      estimateSeconds: check.plan.estimate.seconds,
    },
    lines: [],
  };
  line(journal, "check", check.plan.estimate.text);
  try {
    await store.insertMove({
      id: moveId,
      direction: "out",
      project_id: project.id,
      project_name: project.name,
      member_id: check.target.id,
      member_name: check.target.name,
      step: "prepare",
      state: "running",
      journal: store.sealJournal(journal),
      bytes_total: check.bytes,
      bytes_sent: 0,
      downtime_started_at: null,
      downtime_ended_at: null,
      error: null,
      started_by: ctx.userId,
      started_at: now,
      heartbeat_at: now,
      finished_at: null,
    });
  } catch {
    throw new MoveError("Questo progetto si sta già spostando", 409, "busy");
  }
  await store.setProjectMove(project.id, moveId);
  await audit({
    userId: ctx.userId,
    category: "config",
    action: "project.move.start",
    scope: "project",
    scopeId: project.id,
    detail: `«${project.name}» verso «${check.target.name}»`,
  });
  drive(moveId);
  return { moveId };
}

// --- The steps ------------------------------------------------------------------------------------------------------

interface StepContext {
  move: MoveRow;
  journal: OutJournal;
  project: ProjectsTable;
  member: TargetMember;
  userId: string;
  driver: Driver;
  signal: AbortSignal;
  save: (patch?: Partial<Omit<MoveRow, "id">>) => Promise<void>;
}

type StepOutcome = "next" | "done";

const STEPS: Record<MoveStep, (ctx: StepContext) => Promise<StepOutcome>> = {
  check: async () => "next",
  prepare: stepPrepare,
  window: stepWindow,
  export: stepExport,
  transfer: stepTransfer,
  import: stepImport,
  deploy: stepDeploy,
  switch: stepSwitch,
  dns: stepDns,
  finish: stepFinish,
};

async function stepPrepare(ctx: StepContext): Promise<StepOutcome> {
  const { journal, project, member } = ctx;
  if (journal.created) return "next";
  journal.prepareSent = true;
  await ctx.save();
  const state = await clusterState();
  if (!state) throw new MoveError("Questo server non fa parte di un cluster");
  const pkg = await buildPackage(project, {
    moveId: ctx.move.id,
    sourceName: await selfName(),
    options: { ...journal.plan, backupPolicyId: journal.options.backupPolicyId },
  });
  // Compressed before it is sealed: the variables' history is text that repeats itself.
  const sealed = sealMovePayload(state.secret, ctx.move.id, gzipSync(JSON.stringify(pkg)).toString("base64"));
  if (sealed.length > 9 * 1024 * 1024) throw new MoveError("La configurazione del progetto, con la cronologia delle variabili, è troppo grande per un trasloco");
  const created = await retrying(
    () =>
      callTarget<{ slug: string; port: number | null; preparing?: boolean }>(member, ctx.userId, "/api/cluster/moves", {
        body: { moveId: ctx.move.id, protocol: MOVE_PROTOCOL, encoding: "gzip", sealed },
        timeoutMs: 600_000,
        signal: ctx.signal,
      }),
    ctx.signal
  );
  // A first answer that got lost while the other server was still preparing: wait for it to finish.
  if (created.preparing) {
    await until(ctx, (s) => (s.state === "aborted" ? `«${member.name}» non ha potuto preparare il progetto${s.error ? `: ${s.error}` : ""}` : s.state === "running" ? "wait" : "ok"), 30 * 60_000);
  }
  journal.created = { slug: created.slug, port: created.port, at: nowIso() };
  line(journal, "prepare", `«${member.name}» ha preparato il progetto: ${created.slug}${created.port ? `, porta ${created.port}` : ""}`);
  return "next";
}

/** The project's lock for the rest of the move, taken again after a restart. */
async function holdLock(ctx: StepContext): Promise<void> {
  if (ctx.driver.lock) return;
  for (let attempt = 0; attempt < 30; attempt++) {
    const release = tryLock(ctx.project.id, "move");
    if (release) {
      ctx.driver.lock = release;
      return;
    }
    // A deploy that started before the move held the project: it goes, as it does for the trash.
    if (lockHolder(ctx.project.id) === "deploy") {
      const deploy = cancelDeploy(ctx.project.id);
      if (deploy) await Promise.race([deploy, wait(15_000)]);
    }
    await wait(2_000, ctx.signal);
    if (ctx.signal.aborted) break;
  }
  throw new MoveError("Il progetto è occupato da un'altra operazione: riprova tra poco");
}

async function stepWindow(ctx: StepContext): Promise<StepOutcome> {
  const { journal, project } = ctx;
  const db = await getDb();
  if (!journal.window) {
    // Everything as it was, written before any of it is switched off.
    const [maintenance, tasks] = await Promise.all([
      db.selectFrom("project_maintenance").selectAll().where("project_id", "=", project.id).executeTakeFirst(),
      db.selectFrom("project_tasks").select("id").where("project_id", "=", project.id).where("enabled", "=", 1).execute(),
    ]);
    const asleep = isAsleep(project);
    journal.window = {
      wasUp: asleep || (await appIsUp(project).catch(() => false)),
      asleep,
      maintenance: maintenance ? { planned: maintenance.planned, note: maintenance.planned_note, until: maintenance.planned_until, since: maintenance.planned_since } : null,
      autostart: project.autostart,
      autoDeploy: project.auto_deploy,
      restartCron: project.restart_cron,
      tasks: tasks.map((task) => task.id),
      at: nowIso(),
    };
    await ctx.save();
  }
  await holdLock(ctx);
  clearQueuedDeploy(project.id);
  const at = nowIso();
  // A push waiting for its CI would deploy when the CI turns green.
  await db
    .updateTable("deployments")
    .set({ status: "skipped", error_message: "Progetto in trasloco su un altro server", finished_at: at })
    .where("project_id", "=", project.id)
    .where("status", "=", "waiting")
    .execute();
  // Nothing starts it again by itself while it waits: no autostart, no auto-deploy, no scheduled restart, no task.
  await db
    .updateTable("projects")
    .set({ autostart: 0, auto_deploy: 0, restart_cron: "", restart_next_at: null, updated_at: at })
    .where("id", "=", project.id)
    .execute();
  if (journal.window.tasks.length > 0) {
    await db.updateTable("project_tasks").set({ enabled: 0, next_run_at: null }).where("project_id", "=", project.id).where("id", "in", journal.window.tasks).execute();
  }
  // The page for everyone, the secret link included: nothing may write here from now on.
  await setPlanned(project.id, { on: true, note: MOVE_MAINTENANCE_NOTE, until: null });
  await rotateBypass(project.id);
  await applyMaintenance(project.id).catch(() => null);
  // The app stops, like «Ferma». An app asleep is stopped already.
  if (!journal.window.asleep) {
    await processManager.stop(project.slug, project.runtime_type).catch(() => undefined);
    await db.updateTable("projects").set({ status: "stopped", crashed_at: null, updated_at: nowIso() }).where("id", "=", project.id).execute();
  }
  line(ctx.journal, "window", journal.window.wasUp ? "Manutenzione accesa, app ferma" : "Manutenzione accesa; l'app era già ferma");
  if (!ctx.move.downtime_started_at) await ctx.save({ downtime_started_at: at });
  return "next";
}

async function stepExport(ctx: StepContext): Promise<StepOutcome> {
  const { journal, project } = ctx;
  const db = await getDb();
  if (journal.export) {
    const run = await db.selectFrom("backup_runs").select("status").where("id", "=", journal.export.runId).executeTakeFirst();
    if (run?.status === "success" && fs.existsSync(journal.export.file)) return "next";
  }
  const destinationId = await localDestinationId();
  if (!destinationId) throw new MoveError("Su questo server non c'è una destinazione di backup sul disco");
  const services = await db.selectFrom("services").select("id").where("project_id", "=", project.id).where("trashed_at", "is", null).execute();
  const include: ("config" | "repo" | "volumes")[] = ["config", "repo"];
  if (project.runtime_type === "docker" || project.runtime_type === "compose") include.push("volumes");
  const key = await dedicatedPassword();

  let started: Awaited<ReturnType<typeof startBackup>> | null = null;
  for (let attempt = 0; attempt < 40 && !started; attempt++) {
    try {
      started = await startBackup({
        trigger: "move",
        targets: [{ kind: "project", id: project.id, include }, ...services.map((service) => ({ kind: "service" as const, id: service.id }))],
        destinationIds: [destinationId],
        policyName: moveBackupName(journal.targetName),
        pinned: true,
        signal: ctx.signal,
        seal: () => sealWith(key),
      });
    } catch (err) {
      if (!(err instanceof BackupBusyError)) throw err;
      // A backup that started just before the window: the move waits for it.
      await wait(15_000, ctx.signal);
      if (ctx.signal.aborted) throw err;
    }
  }
  if (!started) throw new MoveError("Un altro backup tiene occupato il server: riprova quando finisce");
  line(journal, "export", "Backup del progetto e dei suoi database");
  const summary = await started.done;
  if (summary.status !== "success") {
    throw new MoveError(`Il backup del trasloco non ha salvato tutto: ${summary.error ?? `${summary.failed} elementi non salvati`}`);
  }
  const run = await db.selectFrom("backup_runs").selectAll().where("id", "=", started.runId).executeTakeFirst();
  const destination = await db.selectFrom("backup_destinations").selectAll().where("id", "=", destinationId).executeTakeFirst();
  const file = run?.archive_path && destination ? buildDestination(destination).localPath?.(run.archive_path) : null;
  if (!run?.checksum || !file || !fs.existsSync(file)) throw new MoveError("L'archivio del trasloco non si trova sul disco");
  const bytes = fs.statSync(file).size;
  journal.export = { runId: run.id, file, fileName: file.split(/[\\/]/).pop() ?? "archivio.zip", sha256: run.checksum, bytes, keyId: key.keyId, password: key.password };
  line(journal, "export", `Archivio pronto: ${bytes} byte`);
  await ctx.save({ bytes_total: bytes, bytes_sent: 0 });
  return "next";
}

async function stepTransfer(ctx: StepContext): Promise<StepOutcome> {
  const { journal, member, move } = ctx;
  const exported = journal.export;
  if (!exported) throw new MoveError("Manca l'archivio del trasloco");
  if (journal.transfer) {
    const status = await callTarget<{ archive: { ref: string } | null }>(member, ctx.userId, `/api/cluster/moves/${move.id}`, { signal: ctx.signal }).catch(() => null);
    if (status?.archive?.ref === journal.transfer.ref) return "next";
  }
  let sent = 0;
  let savedAt = 0;
  const transport: PeerTransport = {
    async resolve() {
      return { member: { id: member.id, name: member.name, url: member.url } };
    },
    async send(target, path, init) {
      const res = await signedFetch(target, path, {
        method: init.method,
        body: init.body ?? null,
        contentType: init.contentType ?? null,
        headers: init.headers,
        headersTimeoutMs: init.timeoutMs,
        signal: init.signal,
        userId: ctx.userId,
      });
      // The progress of the transfer, for the page: the pieces the other server took.
      if (init.method === "PUT" && res.ok && init.body instanceof Uint8Array) {
        sent += init.body.byteLength;
        if (Date.now() - savedAt > 2_000) {
          savedAt = Date.now();
          await store.updateMove(move.id, { bytes_sent: Math.min(sent, exported.bytes) }).catch(() => undefined);
        }
      }
      return res;
    },
  };
  const destination = peerDestination({ id: move.id, name: member.name, type: "peer" }, { memberId: member.id, memberName: member.name }, transport, {
    base: `/api/cluster/moves/${move.id}/archive`,
  });
  line(journal, "transfer", `Invio l'archivio a «${member.name}»`);
  const stored = await destination.put(exported.file, exported.fileName, { signal: ctx.signal, sha256: exported.sha256 });
  journal.transfer = { ref: stored.ref, bytes: stored.bytes, at: nowIso() };
  line(journal, "transfer", `Archivio arrivato su «${member.name}»: sha256 ${exported.sha256.slice(0, 12)}…`);
  await ctx.save({ bytes_sent: stored.bytes });
  return "next";
}

interface TargetStatus {
  step: string;
  state: string;
  error: string | null;
  archive: { ref: string; bytes: number } | null;
  import: { state: string; error: string | null } | null;
  deploy: { state: string; error: string | null; status: string | null } | null;
  served: boolean;
  finished: boolean;
  dns: { hostname: string; ready: boolean; state: string }[];
}

async function targetStatus(ctx: StepContext): Promise<TargetStatus> {
  return retrying(() => callTarget<TargetStatus>(ctx.member, ctx.userId, `/api/cluster/moves/${ctx.move.id}`, { signal: ctx.signal }), ctx.signal);
}

/** Ask the other server until a job of its own is over, or a time is up. */
async function until(ctx: StepContext, done: (status: TargetStatus) => "ok" | "wait" | string, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (ctx.signal.aborted) throw new MoveError("Trasloco annullato");
    const verdict = done(await targetStatus(ctx));
    if (verdict === "ok") return;
    if (verdict !== "wait") throw new MoveError(verdict);
    if (Date.now() > deadline) throw new MoveError(`«${ctx.member.name}» non ha finito in tempo`);
    await wait(3_000, ctx.signal);
  }
}

/** How many times a job of the other server is asked again after it failed — a restart of that server, say. */
const JOB_RETRIES = 2;

async function stepImport(ctx: StepContext): Promise<StepOutcome> {
  const { journal, member, move } = ctx;
  if (!journal.export || !journal.transfer) throw new MoveError("Manca l'archivio del trasloco");
  for (let attempt = 0; ; attempt++) {
    const status = await targetStatus(ctx);
    if (status.import?.state === "done") break;
    if (status.import?.state !== "running") {
      const state = await clusterState();
      if (!state) throw new MoveError("Questo server non fa parte di un cluster");
      const sealed = sealMovePayload(state.secret, move.id, JSON.stringify({ ref: journal.transfer.ref, sha256: journal.export.sha256, password: journal.export.password }));
      await retrying(() => callTarget(member, ctx.userId, `/api/cluster/moves/${move.id}/import`, { body: { sealed }, signal: ctx.signal }), ctx.signal);
      line(journal, "import", attempt === 0 ? `«${member.name}» ripristina i dati` : `«${member.name}» ripristina di nuovo i dati`);
      await ctx.save();
    }
    let failed: string | null = null;
    await until(
      ctx,
      (s) => {
        if (s.import?.state === "done") return "ok";
        if (s.import?.state === "failed") {
          failed = s.import.error ?? "motivo sconosciuto";
          return "ok";
        }
        return "wait";
      },
      3 * 3_600_000
    );
    if (failed === null) break;
    if (attempt >= JOB_RETRIES) throw new MoveError(`Ripristino su «${member.name}» non riuscito: ${failed}`);
    line(journal, "import", `Ripristino non riuscito (${failed}): riprovo`);
  }
  journal.imported = { at: nowIso() };
  line(journal, "import", "Dati ripristinati");
  return "next";
}

async function stepDeploy(ctx: StepContext): Promise<StepOutcome> {
  const { journal, member, move, project } = ctx;
  const start = journal.window?.wasUp === true;
  for (let attempt = 0; ; attempt++) {
    const status = await targetStatus(ctx);
    if (status.deploy?.state === "done" || status.deploy?.state === "skipped") break;
    if (status.deploy?.state !== "running") {
      const db = await getDb();
      const online = await db
        .selectFrom("deployments")
        .select(["commit_sha"])
        .where("project_id", "=", project.id)
        .where("status", "=", "running")
        .orderBy("started_at", "desc")
        .executeTakeFirst();
      await retrying(
        () => callTarget(member, ctx.userId, `/api/cluster/moves/${move.id}/deploy`, { body: { commitSha: online?.commit_sha ?? null, start }, signal: ctx.signal }),
        ctx.signal
      );
      line(journal, "deploy", start ? `Deploy su «${member.name}»${online?.commit_sha ? ` di ${online.commit_sha.slice(0, 7)}` : ""}` : "L'app era ferma: niente deploy");
      await ctx.save();
    }
    let failed: string | null = null;
    await until(
      ctx,
      (s) => {
        if (s.deploy?.state === "done" || s.deploy?.state === "skipped") return "ok";
        if (s.deploy?.state === "failed") {
          failed = s.deploy.error ?? "motivo sconosciuto";
          return "ok";
        }
        return "wait";
      },
      90 * 60_000
    );
    if (failed === null) break;
    // Once more only: a build that fails for its own reasons would fail again, with the site down meanwhile.
    if (attempt >= 1) throw new MoveError(`Deploy su «${member.name}» non riuscito: ${failed}`);
    line(journal, "deploy", `Deploy non riuscito (${failed}): riprovo una volta`);
  }
  journal.deployed = { deploymentId: null, started: start, at: nowIso() };
  return "next";
}

/** Whether the other server's nginx answers for a name, asked at the address this server reaches it by, then at its public ones. */
async function servedThere(member: TargetMember, addresses: AddressSet, hostname: string, token: string): Promise<boolean> {
  const candidates = [new URL(member.url).hostname, ...addresses.v4, ...addresses.v6].filter((value, index, all) => value && all.indexOf(value) === index);
  for (const address of candidates) {
    if (await answersToken(address.replace(/^\[|\]$/g, ""), hostname, token, 5_000)) return true;
  }
  return false;
}

async function stepSwitch(ctx: StepContext): Promise<StepOutcome> {
  const { journal, member, move, project } = ctx;
  if (journal.switched?.done) return "next";
  if (!journal.switched) {
    journal.switched = { done: false, at: null, targetAddresses: { v4: [], v6: [] }, cloudflare: [], manual: [] };
    await ctx.save();
  }
  const served = await retrying(
    () =>
      callTarget<{ hosts: { hostname: string; checkToken: string; instant: boolean }[]; addresses: AddressSet; proxy: boolean }>(
        member,
        ctx.userId,
        `/api/cluster/moves/${move.id}/serve`,
        { body: {}, signal: ctx.signal }
      ),
    ctx.signal
  );
  journal.switched.targetAddresses = { v4: served.addresses.v4 ?? [], v6: served.addresses.v6 ?? [] };
  const names = served.hosts.filter((host) => !host.instant);
  // No record moves towards a server whose nginx cannot serve the name.
  if (!served.proxy && names.length > 0) throw new MoveError(`Su «${member.name}» nginx non è pronto: i nomi del progetto non si possono servire lì`);
  // The other nginx answers for each name before a visitor is sent there.
  if (served.proxy) {
    for (const host of names) {
      if (!(await servedThere(member, journal.switched.targetAddresses, host.hostname, host.checkToken))) {
        throw new MoveError(`«${member.name}» non risponde ancora per ${host.hostname}`);
      }
    }
    if (names.length > 0) line(journal, "switch", `«${member.name}» risponde per ${names.map((host) => host.hostname).join(", ")}`);
  }

  // The records: by the panel on Cloudflare, by hand elsewhere.
  const db = await getDb();
  const own = await db
    .selectFrom("project_hosts")
    .innerJoin("domains", "domains.id", "project_hosts.domain_id")
    .select(["project_hosts.hostname", "domains.name as domain", "domains.cloudflare"])
    .where("project_hosts.project_id", "=", project.id)
    .execute();
  const token = journal.options.dns === "cloudflare" || own.some((host) => host.cloudflare === 1) ? await cloudflareToken().catch(() => null) : null;
  const to = journal.switched.targetAddresses;
  for (const host of own) {
    if (isInstantHostname(host.hostname)) continue;
    if (journal.switched.cloudflare.some((entry) => entry.hostname === host.hostname) || journal.switched.manual.some((entry) => entry.hostname === host.hostname)) continue;
    const facts = await hostFacts(host.hostname, host.domain, host.cloudflare === 1 && Boolean(token));
    if (facts.cloudflare && token && to.v4.length + to.v6.length > 0) {
      const zone = await zoneOfName(token, host.hostname);
      if (zone) {
        const before = await addressRecords(token, zone.id, host.hostname);
        const entry = { hostname: host.hostname, zoneId: zone.id, before, after: [] as typeof before };
        journal.switched.cloudflare.push(entry);
        await ctx.save();
        await runCloudflareCalls(token, cloudflareSwitchCalls({ zoneId: zone.id, name: host.hostname, existing: before, to: { v4: to.v4[0] ?? null, v6: to.v6[0] ?? null } }));
        entry.after = await addressRecords(token, zone.id, host.hostname);
        line(journal, "switch", `Cloudflare: ${host.hostname} → ${[to.v4[0], to.v6[0]].filter(Boolean).join(", ")} (TTL 60)`);
        await ctx.save();
        continue;
      }
    }
    const lines = dnsInstructions({ hostname: host.hostname, from: facts.current, to, wildcard: facts.wildcard });
    journal.switched.manual.push({ hostname: host.hostname, before: facts.current, lines });
  }
  journal.switched.done = true;
  journal.switched.at = nowIso();
  line(journal, "switch", `«${member.name}» serve il progetto`);
  await ctx.save({ downtime_ended_at: journal.switched.at });
  const manual = journal.switched.manual.flatMap((entry) => entry.lines);
  if (manual.length > 0) {
    void notify({ key: "project.moved", outcome: "dns", name: project.name, from: await selfName(), to: member.name, downtimeMs: null, records: manual, error: null, projectId: project.id });
  }
  return "next";
}

async function stepDns(ctx: StepContext): Promise<StepOutcome> {
  const { journal, driver } = ctx;
  const manual = journal.switched?.manual.filter((entry) => entry.lines.length > 0) ?? [];
  if (journal.dnsDone || manual.length === 0) {
    journal.dnsDone ??= { at: nowIso(), by: "check" };
    return "next";
  }
  await ctx.save({ state: "waiting" });
  let lastAsked = 0;
  for (;;) {
    if (driver.dnsConfirmed || driver.finishNow) {
      journal.dnsDone = { at: nowIso(), by: driver.finishNow ? "finish" : "person" };
      line(journal, "dns", driver.finishNow ? "Chiuso senza aspettare il DNS" : "DNS cambiato, dice chi l'ha cambiato");
      return "next";
    }
    if (Date.now() - lastAsked > 15_000) {
      lastAsked = Date.now();
      const status = await targetStatus(ctx).catch(() => null);
      if (status) {
        driver.dns = status.dns;
        const names = new Set(manual.map((entry) => entry.hostname));
        const ready = status.dns.filter((entry) => names.has(entry.hostname) && entry.ready).length;
        if (ready === names.size) {
          journal.dnsDone = { at: nowIso(), by: "check" };
          line(journal, "dns", "Il controllo DNS dice che i nomi portano al server nuovo");
          return "next";
        }
      }
    }
    await wait(2_000, ctx.signal);
    if (ctx.signal.aborted) throw new MoveError("Trasloco annullato");
  }
}

async function stepFinish(ctx: StepContext): Promise<StepOutcome> {
  const { journal, member, move, project } = ctx;
  const db = await getDb();
  if (!journal.finished?.targetDone) {
    await ctx.save({ state: "running" });
    const finished = await retrying(() => callTarget<{ webhook: string | null }>(member, ctx.userId, `/api/cluster/moves/${move.id}/finish`, { body: {}, signal: ctx.signal }), ctx.signal);
    journal.finished = { targetDone: true, trashId: null, at: nowIso() };
    if (finished.webhook) line(journal, "finish", finished.webhook);
    await ctx.save();
  }

  // The settings back as they were, without starting anything, so the trash
  // keeps them as they were: its «Ripristina» puts back this, not the window.
  const before = journal.window;
  if (before) {
    const schedule = await restartScheduleColumns(before.restartCron ?? "").catch(() => ({ restart_cron: "", restart_next_at: null }));
    await db.updateTable("projects").set({ autostart: before.autostart, auto_deploy: before.autoDeploy, ...schedule, updated_at: nowIso() }).where("id", "=", project.id).execute();
    if (before.tasks.length > 0) await db.updateTable("project_tasks").set({ enabled: 1, next_run_at: null }).where("project_id", "=", project.id).where("id", "in", before.tasks).execute();
    await putMaintenanceBack(project.id, before.maintenance, false);
  }
  // The cron checks stay here, watching, with no project: the page offers to tie them again.
  const checks = await db.selectFrom("heartbeat_checks").select(["id", "name"]).where("project_id", "=", project.id).execute();
  if (checks.length > 0) {
    await db.updateTable("heartbeat_checks").set({ project_id: null, updated_at: nowIso() }).where("project_id", "=", project.id).execute();
    line(journal, "finish", `Controlli dei cron rimasti qui, senza progetto: ${checks.map((check) => check.name).join(", ")}`);
  }

  const fresh = (await readProject(project.id)) ?? project;
  const trashed = await trashProject(fresh, { deleteServices: true, userId: move.started_by, movedTo: member.id, wasUp: before?.wasUp === true, underLock: true });
  if (!trashed.ok) throw new MoveError(trashed.error);
  journal.finished = { targetDone: true, trashId: trashed.item.id, at: nowIso() };
  await store.setProjectMove(project.id, null);
  ctx.driver.lock?.();
  ctx.driver.lock = null;
  const downtimeMs = move.downtime_started_at && journal.switched?.at ? Date.parse(journal.switched.at) - Date.parse(move.downtime_started_at) : null;
  line(journal, "finish", `Il progetto è su «${member.name}»; la copia di qui è nel cestino`);
  await ctx.save({ step: "finish", state: "done", finished_at: nowIso(), error: null });
  await audit({
    userId: move.started_by,
    category: "delete",
    action: "project.trash",
    scope: "project",
    scopeId: project.id,
    detail: `«${project.name}» ${movedDetail(member.name)}`,
  });
  await audit({
    userId: move.started_by,
    category: "config",
    action: "project.move.finish",
    scope: "project",
    scopeId: project.id,
    detail: `«${project.name}» è su «${member.name}»`,
  });
  void notify({ key: "project.moved", outcome: "done", name: project.name, from: await selfName(), to: member.name, downtimeMs, records: [], error: null, projectId: project.id });
  return "done";
}

async function putMaintenanceBack(projectId: string, before: MaintenanceBefore | null, apply: boolean): Promise<void> {
  if (before && before.planned === 1) await setPlanned(projectId, { on: true, note: before.note ?? "", until: before.until });
  else await setPlanned(projectId, { on: false });
  if (apply) await applyMaintenance(projectId).catch(() => null);
}

// --- The runner -----------------------------------------------------------------------------------------------------------

function newDriver(): Driver {
  return {
    controller: new AbortController(),
    abortRequested: false,
    abortReason: null,
    abortBy: null,
    dnsConfirmed: false,
    finishNow: false,
    rollingBack: false,
    lock: null,
    dns: [],
  };
}

/** Run a move from where it is, in the background; once per move. */
export function drive(moveId: string, prepare?: (driver: Driver) => void): void {
  const existing = drivers.get(moveId);
  if (existing) {
    prepare?.(existing);
    return;
  }
  const driver = newDriver();
  prepare?.(driver);
  drivers.set(moveId, driver);
  const timer = timers.get(moveId);
  if (timer) clearTimeout(timer);
  timers.delete(moveId);
  void run(moveId, driver)
    .catch((err) => console.error(`[move] ${moveId}:`, err instanceof Error ? err.message : err))
    .finally(() => {
      drivers.delete(moveId);
      driver.lock?.();
      driver.lock = null;
    });
}

async function run(moveId: string, driver: Driver): Promise<void> {
  for (;;) {
    const move = await store.getMove(moveId);
    if (!move || move.direction !== "out" || !isActiveState(move.state)) return;
    const journal = store.openJournal<OutJournal>(move);
    if (!journal) {
      await store.updateMove(moveId, { state: "failed", error: "Il registro del trasloco non si legge più: la chiave del pannello è cambiata", finished_at: nowIso() });
      return;
    }
    if (driver.abortRequested) return rollback(move, journal, driver);
    if (move.state === "paused") return;
    const project = await readProject(move.project_id);
    if (!project) {
      await store.updateMove(moveId, { state: "failed", error: "Il progetto non c'è più", finished_at: nowIso() });
      await store.syncMoveBackupPins([move.project_id]).catch(() => 0);
      return;
    }
    let member: TargetMember;
    try {
      member = await targetMember(move.member_id);
    } catch (err) {
      return fail(move, journal, driver, err);
    }
    const step = isMoveStep(move.step) ? move.step : "prepare";
    const ctx: StepContext = {
      move,
      journal,
      project,
      member,
      userId: move.started_by ?? "",
      driver,
      signal: driver.controller.signal,
      save: async (patch = {}) => {
        await store.updateMove(moveId, { ...patch, journal: store.sealJournal(journal) });
        Object.assign(move, patch);
      },
    };
    if (journal.window && !driver.lock) {
      try {
        await holdLock(ctx);
      } catch (err) {
        return fail(move, journal, driver, err);
      }
    }
    // The suite holds a move before a step, as a restart would (fenced: lib/project-move.ts).
    if (testPauseStep(process.env) === step && !journal.testHeld) {
      journal.testHeld = true;
      return pause(move, journal, "Fermato prima di questo passo per la prova");
    }
    let outcome: StepOutcome;
    try {
      outcome = await STEPS[step](ctx);
    } catch (err) {
      if (driver.abortRequested) return rollback(move, journal, driver);
      return fail(move, journal, driver, err);
    }
    if (outcome === "done") return;
    const next = nextStep(step);
    if (!next) return;
    await ctx.save({ step: next, state: "running", error: null });
  }
}

/** A step that did not make it past its retries: undone before the switch, paused after. */
async function fail(move: MoveRow, journal: OutJournal, driver: Driver, err: unknown): Promise<void> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  const step = isMoveStep(move.step) ? move.step : "prepare";
  line(journal, step, `Non riuscito: ${message}`);
  if (onFailure(step) === "rollback") {
    driver.abortReason = message;
    return rollback(move, journal, driver);
  }
  await pause(move, journal, message);
}

async function pause(move: MoveRow, journal: OutJournal, reason: string): Promise<void> {
  journal.pausedAt = nowIso();
  await store.updateMove(move.id, { state: "paused", error: reason.slice(0, 500), journal: store.sealJournal(journal) });
  void notify({
    key: "project.moved",
    outcome: "paused",
    name: move.project_name,
    from: await selfName(),
    to: move.member_name,
    downtimeMs: null,
    records: [],
    error: reason,
    projectId: move.project_id,
  });
  armAutoRollback(move.id, move.step, journal);
}

/** Paused inside the window: back by itself after ten minutes nobody decided in. */
function armAutoRollback(moveId: string, step: string, journal: OutJournal): void {
  if (!isMoveStep(step) || !inMaintenanceWindow(step, journal.switched?.done === true)) return;
  const pausedAt = journal.pausedAt ? Date.parse(journal.pausedAt) : Date.now();
  const delay = Math.max(1_000, pausedAt + 10 * 60_000 - Date.now() + 1_000);
  const previous = timers.get(moveId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    timers.delete(moveId);
    void (async () => {
      const move = await store.getMove(moveId);
      const fresh = move ? store.openJournal<OutJournal>(move) : null;
      if (!move || !fresh || !isMoveStep(move.step)) return;
      if (!autoRollbackDue({ state: move.state, step: move.step, switched: fresh.switched?.done === true, pausedAt: fresh.pausedAt ?? null }, Date.now())) return;
      drive(moveId, (driver) => {
        driver.abortRequested = true;
        driver.abortReason = "Nessuno ha deciso entro 10 minuti e il sito era in manutenzione: torna com'era";
      });
    })();
  }, delay);
  timer.unref?.();
  timers.set(moveId, timer);
}

/**
 * Undo the move, from wherever it is (`rollbackActions`): the other server
 * first, so the app never runs in two places, then this one. Each part is
 * tried whatever the one before did: the site comes back here even if the
 * other server does not answer, and the outcome says what stayed behind.
 */
async function rollback(move: MoveRow, journal: OutJournal, driver: Driver): Promise<void> {
  if (driver.rollingBack) return;
  driver.rollingBack = true;
  const reason = driver.abortReason ?? "Annullato";
  const step = isMoveStep(move.step) ? move.step : "prepare";
  await store.updateMove(move.id, { state: "running", error: reason.slice(0, 500), journal: store.sealJournal(journal) });
  const problems: string[] = [];
  const records: string[] = [];
  const project = await readProject(move.project_id);
  let member: TargetMember | null = null;
  try {
    member = await targetMember(move.member_id);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  const userId = move.started_by ?? "";
  // A fresh signal: the one that stopped the step must not stop the undoing.
  const signal = new AbortController().signal;

  for (const action of rollbackActions(rollbackInputOf(journal))) {
    try {
      switch (action) {
        case "dns-back": {
          const token = await cloudflareToken();
          for (const entry of journal.switched?.cloudflare ?? []) {
            try {
              if (!token) throw new Error("token Cloudflare non disponibile");
              const now = await addressRecords(token, entry.zoneId, entry.hostname);
              await runCloudflareCalls(token, cloudflareRestoreCalls({ zoneId: entry.zoneId, before: entry.before, after: now }));
              line(journal, step, `Cloudflare: ${entry.hostname} rimesso com'era`);
            } catch (err) {
              const before = { v4: entry.before.filter((r) => r.type === "A").map((r) => r.content), v6: entry.before.filter((r) => r.type === "AAAA").map((r) => r.content) };
              records.push(...dnsRollbackInstructions({ hostname: entry.hostname, before, now: journal.switched?.targetAddresses ?? { v4: [], v6: [] } }));
              problems.push(`${entry.hostname}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          break;
        }
        case "target-trash":
        case "target-delete": {
          if (!member) throw new Error("il server di arrivo non è raggiungibile");
          const target = member;
          const result = await retrying(() => callTarget<{ outcome: string }>(target, userId, `/api/cluster/moves/${move.id}`, { method: "DELETE", signal }), signal);
          line(journal, step, result.outcome === "trashed" ? `«${target.name}»: la copia è ferma e nel suo cestino` : `«${target.name}»: tolto quello che era stato preparato`);
          // Records changed by hand go back by hand.
          for (const entry of journal.switched?.manual ?? []) {
            records.push(...dnsRollbackInstructions({ hostname: entry.hostname, before: entry.before, now: journal.switched?.targetAddresses ?? { v4: [], v6: [] } }));
          }
          break;
        }
        case "source-maintenance":
          if (project) await putMaintenanceBack(project.id, journal.window?.maintenance ?? null, true);
          break;
        case "source-settings":
          if (project && journal.window) {
            const db = await getDb();
            const schedule = await restartScheduleColumns(journal.window.restartCron ?? "").catch(() => ({ restart_cron: "", restart_next_at: null }));
            await db
              .updateTable("projects")
              .set({ autostart: journal.window.autostart, auto_deploy: journal.window.autoDeploy, ...schedule, updated_at: nowIso() })
              .where("id", "=", project.id)
              .execute();
            if (journal.window.tasks.length > 0) {
              await db.updateTable("project_tasks").set({ enabled: 1, next_run_at: null }).where("project_id", "=", project.id).where("id", "in", journal.window.tasks).execute();
            }
          }
          break;
        case "source-start":
          if (project && !journal.window?.asleep) {
            const started = await restartFromLastDeployment(project.id, { underLock: Boolean(driver.lock) });
            if ("error" in started) throw new Error(`l'app non è ripartita: ${started.error}`);
            line(journal, step, "App di nuovo accesa");
          } else if (project && journal.window?.asleep) {
            // Asleep it was: asleep it stays, and the first visit wakes it as before.
            const db = await getDb();
            await db.updateTable("projects").set({ asleep_since: nowIso(), updated_at: nowIso() }).where("id", "=", project.id).execute();
          }
          break;
        case "source-release":
          if (project) await store.setProjectMove(project.id, null);
          driver.lock?.();
          driver.lock = null;
          break;
      }
    } catch (err) {
      problems.push(`${action}: ${err instanceof Error ? err.message : String(err)}`);
      line(journal, step, `Annullamento, ${action}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const error = problems.length > 0 ? `${reason}. Non tutto è tornato a posto: ${problems.join("; ")}` : reason;
  line(journal, step, problems.length > 0 ? "Trasloco annullato, con qualcosa da sistemare a mano" : "Trasloco annullato: il progetto è com'era");
  await store.updateMove(move.id, { state: "aborted", error: error.slice(0, 1000), finished_at: nowIso(), journal: store.sealJournal(journal) });
  // Undone, its backup is no longer the point to come back to: the pin goes, the archive stays.
  await store.syncMoveBackupPins([move.project_id]).catch(() => 0);
  await audit({
    userId: driver.abortBy,
    category: "config",
    action: "project.move.abort",
    scope: "project",
    scopeId: move.project_id,
    detail: `Trasloco di «${move.project_name}» verso «${move.member_name}» annullato`,
  });
  void notify({
    key: "project.moved",
    outcome: "aborted",
    name: move.project_name,
    from: await selfName(),
    to: move.member_name,
    downtimeMs: null,
    records,
    error,
    projectId: move.project_id,
  });
}

// --- What a person may do ----------------------------------------------------------------------------------------------------

export async function abortMove(move: MoveRow, userId: string, principal: Principal): Promise<void> {
  if (move.direction === "in") {
    // The way out on the server it arrives at, when the one it leaves is gone
    // for good: what arrived goes — into this server's trash if it already
    // served the names — and the project there stays as it was.
    if (!isActiveState(move.state)) throw new MoveError("L'arrivo non è più in corso", 409);
    await undoIncoming(move, { memberId: move.member_id, userId, principal });
    return;
  }
  if (!isMoveStep(move.step) || !canAbort({ state: move.state, step: move.step })) throw new MoveError("Il trasloco non si può più annullare", 409);
  drive(move.id, (driver) => {
    if (driver.abortRequested) return;
    driver.abortRequested = true;
    driver.abortReason = "Annullato";
    driver.abortBy = userId;
    driver.controller.abort();
  });
}

export async function resumeMove(move: MoveRow, userId: string): Promise<void> {
  if (move.direction !== "out" || !canResume({ state: move.state })) throw new MoveError("Il trasloco non è in pausa", 409);
  const journal = store.openJournal<OutJournal>(move);
  if (journal) journal.pausedAt = null;
  await store.updateMove(move.id, { state: "running", error: null, ...(journal ? { journal: store.sealJournal(journal) } : {}) });
  await audit({ userId, category: "config", action: "project.move.resume", scope: "project", scopeId: move.project_id, detail: `Trasloco di «${move.project_name}» ripreso` });
  drive(move.id);
}

/** «Ho cambiato il DNS»: the wait for the names ends; the move finishes. */
export async function confirmDns(move: MoveRow, userId: string, finishNow = false): Promise<void> {
  if (move.direction !== "out" || move.step !== "dns" || !isActiveState(move.state)) throw new MoveError("Il trasloco non aspetta il DNS", 409);
  if (move.state === "paused") throw new MoveError("Il trasloco è in pausa: riprendilo prima", 409);
  drive(move.id, (driver) => {
    if (finishNow) driver.finishNow = true;
    else driver.dnsConfirmed = true;
  });
  await audit({
    userId,
    category: "config",
    action: "project.move.dns",
    scope: "project",
    scopeId: move.project_id,
    detail: finishNow ? `Trasloco di «${move.project_name}» chiuso senza aspettare il DNS` : `DNS di «${move.project_name}» cambiato`,
  });
}

// --- What the page sees ----------------------------------------------------------------------------------------------------------

export interface MoveView {
  id: string;
  direction: "out" | "in";
  step: string;
  state: string;
  error: string | null;
  memberId: string;
  memberName: string;
  startedAt: string;
  finishedAt: string | null;
  downtime: { startedAt: string | null; endedAt: string | null; estimateSeconds: number | null };
  bytes: { total: number | null; sent: number | null };
  phases: { id: string; label: string; status: "done" | "current" | "todo" }[];
  canAbort: boolean;
  canResume: boolean;
  waitingForDns: boolean;
  dns: { hostname: string; lines: string[]; ready: boolean | null }[];
  cloudflare: string[];
  /** Arriving: the cron checks that stayed on the server it left, to tie them again there. */
  heartbeats: string[];
  /** For expert mode: what happened, the archive, the records before and after. Never a password. */
  expert: {
    lines: { at: string; step: string; text: string }[];
    archive: { bytes: number; sha256: string; runId: string } | null;
    records: { hostname: string; before: string[]; after: string[] }[];
  } | null;
}

export function viewOf(move: MoveRow, expert: boolean): MoveView {
  const journal = move.direction === "out" ? store.openJournal<OutJournal>(move) : null;
  const step = isMoveStep(move.step) ? move.step : "prepare";
  const percent = move.bytes_total && move.bytes_sent !== null ? Math.min(100, Math.round((move.bytes_sent / move.bytes_total) * 100)) : null;
  const driver = drivers.get(move.id);
  return {
    id: move.id,
    direction: move.direction === "in" ? "in" : "out",
    step: move.step,
    state: move.state,
    error: move.error,
    memberId: move.member_id,
    memberName: move.member_name,
    startedAt: move.started_at,
    finishedAt: move.finished_at,
    downtime: { startedAt: move.downtime_started_at, endedAt: move.downtime_ended_at, estimateSeconds: journal?.plan.estimateSeconds ?? null },
    bytes: { total: move.bytes_total, sent: move.bytes_sent },
    phases: phaseStates(step, move.state).map((phase) => ({
      id: phase.id,
      label: phaseLabel(phase.id, move.member_name, phase.id === "copy" && step === "transfer" ? percent : null),
      status: phase.status,
    })),
    canAbort: move.direction === "out" ? canAbort({ state: move.state, step }) : isActiveState(move.state),
    canResume: move.direction === "out" && canResume({ state: move.state }),
    waitingForDns: move.direction === "out" && step === "dns" && move.state === "waiting",
    dns: (journal?.switched?.manual ?? []).map((entry) => ({
      hostname: entry.hostname,
      lines: entry.lines,
      ready: driver?.dns.find((state) => state.hostname === entry.hostname)?.ready ?? null,
    })),
    cloudflare: (journal?.switched?.cloudflare ?? []).map((entry) => entry.hostname),
    heartbeats: move.direction === "in" ? (store.openJournal<{ heartbeats?: string[] }>(move)?.heartbeats ?? []) : [],
    expert: expert && journal
      ? {
          lines: journal.lines.slice(-100),
          archive: journal.export ? { bytes: journal.export.bytes, sha256: journal.export.sha256, runId: journal.export.runId } : null,
          records: (journal.switched?.cloudflare ?? []).map((entry) => ({
            hostname: entry.hostname,
            before: entry.before.map((record) => `${record.type} ${record.content}${record.proxied ? " (proxy)" : ""} TTL ${record.ttl}`),
            after: entry.after.map((record) => `${record.type} ${record.content}${record.proxied ? " (proxy)" : ""} TTL ${record.ttl}`),
          })),
        }
      : null,
  };
}

// --- At boot ---------------------------------------------------------------------------------------------------------------------------

/**
 * A move this server was driving when it stopped: paused, with a
 * notification, never resumed by itself — a person decides. Inside the
 * maintenance window, ten minutes without a decision take it back.
 */
export async function reconcileOutgoing(): Promise<number> {
  let paused = 0;
  for (const move of await store.activeMoves()) {
    if (move.direction !== "out") continue;
    const journal = store.openJournal<OutJournal>(move);
    if (!journal) continue;
    if (move.state === "paused") {
      armAutoRollback(move.id, move.step, journal);
      continue;
    }
    if (drivers.has(move.id)) continue;
    line(journal, isMoveStep(move.step) ? move.step : "prepare", "Interrotto da un riavvio del pannello");
    await pause(move, journal, "Interrotto da un riavvio del pannello");
    paused++;
  }
  return paused;
}
