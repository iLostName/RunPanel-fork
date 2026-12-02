import fs from "fs";
import path from "path";
import { gunzipSync } from "zlib";
import { audit } from "@/lib/audit";
import { hasPermission, projectAccess, type Principal } from "@/lib/authz";
import { config } from "@/lib/config";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectHostsTable, ProjectsTable } from "@/lib/db/schema";
import { projectReachesHost } from "@/lib/host-guard";
import { openMovePayload } from "@/lib/move-seal";
import { firstFreePort, portsInUse } from "@/lib/ports";
import { MOVE_PROTOCOL, freeSlug, instantHostFor, type MaintenanceBefore } from "@/lib/project-move";
import { instantDomainFor, zoneFor } from "@/lib/proxy-names";
import { cloudflareToken, cloudflareZones } from "../proxy/cloudflare";
import { DEFAULT_IDLE_MINUTES, isSleepMinutes } from "@/lib/sleep";
import { generateId } from "@/lib/utils";
import { panelVersion } from "@/lib/version";
import { allocateLoopbackPort } from "../access-gate";
import { invalidateBadges } from "../badges/serve";
import { restoreBadges } from "../badges/store";
import { FREE_SPACE_RESERVE, freeBytes } from "../backup/paths";
import { createPeerHost, PeerHostError, type PeerHost } from "../backup/peer-host";
import { diskSpace } from "../backup/peer-hosting";
import { activeRestoreId, startRestore, type RestoreMapping } from "../backup/restore";
import { activeBackupRunId } from "../backup/runner";
import { parseTargets } from "../backup/scheduler";
import { adoptArchive, deleteUpload, readUpload, resumeInterruptedChecks } from "../backup/uploads";
import { sealContract } from "../build-env";
import { clusterState } from "../cluster/state";
import { enqueueDeploy } from "../deploy-queue";
import { dockerTry, isDockerAvailable } from "../docker/cli";
import { composeProjectName } from "../docker/compose";
import { LABEL_COMPOSE_PROJECT, labelArgs } from "../docker/labels";
import { adoptFromMove } from "../env-writes";
import { adoptErrorSource, forgetSources } from "../errors/store";
import { restoreDesign, setPlanned } from "../maintenance";
import { applyMaintenance } from "../maintenance-view";
import { deleteProject } from "../project-delete";
import { restoreNotes } from "../project-notes";
import { applyProxy, canApply, hostDnsReport, issueWhenReady, newCheckToken, proxyProbe } from "../proxy";
import { serverAddresses } from "../proxy/dns";
import { restartScheduleColumns } from "../restart-scheduler";
import { generateCredentials, getConnectionString, provisionService } from "../service-provisioner";
import { saveSleepSettings } from "../sleep/store";
import { trashProject } from "../trash";
import { connectWebhook, syncAutoDeploy } from "../webhook-manage";
import { containerOn, newWebhookSecret, readPackage, sealCredentials, type MovePackage } from "./package";
import * as store from "./store";
import type { MoveRow } from "./store";

/**
 * The server a project arrives at: everything the server it leaves asks of
 * it, through signed calls made for the account that started the move
 * (app/api/cluster/moves/…), with that account's permissions here.
 *
 *  - facts: what it has room for, what it runs, which of the names, groups
 *    and ports the project needs are free — asked by name, so it tells
 *    nothing about projects the account does not see;
 *  - create: the project with the same id, its variables and their history,
 *    its databases (started, empty), its volumes (empty, with their labels),
 *    its names (not served yet), its tasks (off), notes, page, badges,
 *    errors' settings and sleep. Nothing starts;
 *  - the archive, piece by piece, in a folder of the move's own
 *    (`data/moves/<id>`), outside the backups kept for the neighbours;
 *  - import: the archive checked and restored into the new objects, with
 *    the functions of a restore and no safety copy — they are new and empty;
 *  - deploy: the commit that ran over there, or nothing for a stopped app;
 *  - serve: nginx serves the names, certificates when they can be had;
 *  - finish: autostart, auto-deploy, scheduled restart, tasks and the
 *    maintenance as they were, the webhook pointed here, the backup policy;
 *  - delete: what it made, undone — for real before it served anything,
 *    into its trash after, with whatever it received meanwhile.
 *
 * Every row it makes has the id it had over there, so the replicated
 * permissions and folders apply from the first second. Nothing here grants
 * anything to anyone: a grant made here would replicate there.
 */

export interface InJournal {
  v: 1;
  sourceName: string;
  slug: string;
  port: number | null;
  /** Applied at finish, as they were over there. */
  settings: {
    autostart: number | null;
    autoDeploy: number;
    deployTrigger: string | null;
    restartCron: string | null;
    tasks: string[];
    maintenance: MaintenanceBefore | null;
    backupPolicyId: string | null;
    hasServices: boolean;
  };
  services: { id: string; port: number; containerName: string; started: boolean }[];
  hosts: { id: string; hostname: string; instant: boolean }[];
  domainsCreated: string[];
  /** Volumes this move created, by name: a Compose one carries no label of the panel's, so it is named here to go with an undoing. */
  volumes?: string[];
  /** The cron checks that stayed on the server it left, by name: the page offers to tie them again there. */
  heartbeats?: string[];
  archive?: { ref: string; sha256: string; bytes: number };
  import?: { state: "running" | "done" | "failed"; uploadId: string | null; error: string | null; at: string };
  deploy?: { state: "running" | "done" | "failed" | "skipped"; deploymentId: string | null; error: string | null; at: string };
  served?: { at: string };
  finished?: { at: string; webhook: string | null };
  lines: { at: string; step: string; text: string }[];
}

export class MoveRefusal extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string | null = null
  ) {
    super(message);
    this.name = "MoveRefusal";
  }
}

/** Who is calling: the server the project leaves, for the account that started the move. */
export interface MoveCaller {
  memberId: string;
  userId: string;
  principal: Principal;
}

function line(journal: InJournal, step: string, text: string): void {
  journal.lines.push({ at: nowIso(), step, text: text.slice(0, 300) });
  if (journal.lines.length > 200) journal.lines.splice(0, journal.lines.length - 200);
}

async function save(move: MoveRow, journal: InJournal, patch: Partial<Omit<MoveRow, "id">> = {}): Promise<void> {
  await store.updateMove(move.id, { ...patch, journal: store.sealJournal(journal) });
}

function journalOf(move: MoveRow): InJournal {
  const journal = store.openJournal<InJournal>(move);
  if (!journal) throw new MoveRefusal(409, "Il registro del trasloco non si legge più su questo server");
  return journal;
}

/** The incoming move this caller may act on, or a refusal. */
export async function incomingMove(moveId: string, caller: MoveCaller): Promise<MoveRow> {
  const move = await store.getMove(moveId);
  if (!move || move.direction !== "in" || move.member_id !== caller.memberId) throw new MoveRefusal(404, "Trasloco non trovato");
  if (move.started_by !== caller.userId) throw new MoveRefusal(403, "Questo trasloco l'ha iniziato un altro account");
  return move;
}

// --- Facts ------------------------------------------------------------------------------------------

export interface FactsQuestion {
  projectId: string;
  slug: string;
  hostnames: string[];
  domains: string[];
  groups: string[];
}

export interface FactsAnswer {
  protocol: number;
  version: string;
  freeBytes: number | null;
  docker: boolean;
  proxy: boolean;
  usedPorts: number[];
  slugsTaken: string[];
  hostnamesTaken: string[];
  domains: { name: string; cloudflare: boolean }[];
  /** The asked domains this server's own Cloudflare account covers, linked here already or not yet added. */
  cloudflareDomains: string[];
  groups: string[];
  addresses: { v4: string[]; v6: string[] };
  instantDomain: string | null;
  projectExists: boolean;
  projectInTrash: boolean;
  busy: string | null;
  canCreate: boolean;
  canHost: boolean;
  policies: { id: string; name: string }[];
}

/** The candidates a slug may become here: itself, then `-2`… */
function slugCandidates(slug: string): string[] {
  return [slug, ...Array.from({ length: 98 }, (_, i) => `${slug.slice(0, 60)}-${i + 2}`)];
}

/** What this server says about itself before a move, answering only about the names it is asked. */
export async function answerFacts(principal: Principal, question: FactsQuestion): Promise<FactsAnswer> {
  const db = await getDb();
  const names = (values: unknown[], max = 200) => values.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 253).slice(0, max);
  const hostnames = names(question.hostnames);
  const domains = names(question.domains);
  const groups = names(question.groups);
  const [projectPorts, servicePorts, slugRows, hostRows, panelRows, domainRows, groupRows, existing, policies] = await Promise.all([
    // The trash too: ports, slugs and names wait there with their projects.
    db.selectFrom("projects").select(["port", "access_port", "live_port", "trashed_at"]).execute(),
    db.selectFrom("services").select(["port", "access_port", "trashed_at"]).execute(),
    db.selectFrom("projects").select(["slug", "trashed_at"]).where("slug", "in", slugCandidates(question.slug)).execute(),
    hostnames.length > 0 ? db.selectFrom("project_hosts").select("hostname").where("hostname", "in", hostnames).execute() : [],
    hostnames.length > 0 ? db.selectFrom("panel_hosts").select("hostname").where("hostname", "in", hostnames).execute() : [],
    domains.length > 0 ? db.selectFrom("domains").select(["name", "cloudflare"]).where("name", "in", domains).execute() : [],
    groups.length > 0 ? db.selectFrom("env_groups").select("name").where("name", "in", groups).execute() : [],
    db.selectFrom("projects").select(["id", "trashed_at"]).where("id", "=", question.projectId).executeTakeFirst(),
    hasPermission(principal, "backup") ? db.selectFrom("backup_policies").select(["id", "name"]).orderBy("name").execute() : [],
  ]);
  const addresses = await serverAddresses().catch(() => ({ v4: [] as string[], v6: [] as string[] }));
  const instant = [...addresses.v4, ...addresses.v6].map((address) => instantDomainFor(address)).find((domain): domain is string => domain !== null) ?? null;
  // Which of them this server proves through Cloudflare: its certificates and renewals.
  const token = domains.length > 0 ? await cloudflareToken().catch(() => null) : null;
  const zones = token ? await cloudflareZones(token).catch(() => null) : null;
  const activeZones = zones?.zones?.filter((zone) => zone.status === "active").map((zone) => zone.name) ?? [];
  const cloudflareDomains = domains.filter((name) => domainRows.some((row) => row.name === name && row.cloudflare === 1) || zoneFor(name, activeZones) !== null);
  const active = await store.activeMoves();
  const busy = activeBackupRunId()
    ? "È in corso un backup: aspetta che finisca."
    : activeRestoreId()
      ? "È in corso un ripristino: aspetta che finisca."
      : active.length > 0
        ? "È in corso un altro trasloco: uno alla volta per server."
        : null;
  return {
    protocol: MOVE_PROTOCOL,
    version: panelVersion(),
    freeBytes: freeBytes(),
    docker: await isDockerAvailable().catch(() => false),
    proxy: canApply(await proxyProbe()),
    usedPorts: [...portsInUse([...projectPorts, ...servicePorts])],
    slugsTaken: slugRows.map((row) => row.slug),
    hostnamesTaken: [...new Set([...hostRows, ...panelRows].map((row) => row.hostname))],
    domains: domainRows.map((row) => ({ name: row.name, cloudflare: row.cloudflare === 1 })),
    cloudflareDomains,
    groups: groupRows.map((row) => row.name),
    addresses: { v4: [...addresses.v4], v6: [...addresses.v6] },
    instantDomain: instant,
    projectExists: Boolean(existing),
    projectInTrash: Boolean(existing?.trashed_at),
    busy,
    canCreate: hasPermission(principal, "projects.create"),
    canHost: hasPermission(principal, "host"),
    policies,
  };
}

// --- Create ------------------------------------------------------------------------------------------

async function openSealed(moveId: string, sealed: unknown): Promise<string> {
  const state = await clusterState();
  if (!state) throw new MoveRefusal(409, "Questo server non fa parte di un cluster");
  try {
    return openMovePayload([state.secret, state.previousSecret], moveId, String(sealed ?? ""));
  } catch (err) {
    throw new MoveRefusal(400, err instanceof Error ? err.message : "Pacchetto del trasloco non valido");
  }
}

/** Whether the caller may receive this project here: what creating it and running its code take. */
function refuseBeyondPermissions(principal: Principal, pkg: MovePackage): void {
  if (!hasPermission(principal, "projects.create")) throw new MoveRefusal(403, "Su questo server non hai il permesso «Creare progetti»");
  const access = projectAccess(principal, { id: pkg.project.id, folderId: pkg.project.folder_id });
  if (access.level !== "manage") throw new MoveRefusal(403, "Su questo server non hai il permesso di gestire questo progetto");
  const host = hasPermission(principal, "host");
  // Its code arrives from an archive, like an upload; a native app or a reach
  // past its container needs the host, as everywhere; a domain is the host's.
  if (!host && (projectReachesHost(pkg.project) || pkg.project.source_type === "upload" || pkg.options.newDomains.length > 0)) {
    throw new MoveRefusal(403, "Su questo server serve il permesso «Accesso all'host» per ricevere questo progetto", "host_required");
  }
}

/**
 * The project arriving: every row with the id it had, nothing started but its
 * databases, which the restore needs up. A failure undoes what was made.
 */
export async function createIncoming(
  caller: MoveCaller,
  input: { moveId: unknown; protocol: unknown; sealed: unknown; encoding?: unknown; memberName: string }
): Promise<{ slug: string; port: number | null; created: boolean; preparing?: boolean }> {
  const moveId = typeof input.moveId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(input.moveId) ? input.moveId : null;
  if (!moveId) throw new MoveRefusal(400, "Trasloco non valido");
  if (typeof input.protocol !== "number" || input.protocol > MOVE_PROTOCOL) {
    throw new MoveRefusal(409, "Questo server ha una versione di RunPanel più vecchia: aggiornalo prima di spostarci un progetto", "old_version");
  }

  // Asked again after a lost answer: what was made, as it was made — or that it is still being made.
  const again = await store.getMove(moveId);
  if (again) {
    if (again.direction !== "in" || again.member_id !== caller.memberId || again.started_by !== caller.userId) throw new MoveRefusal(409, "Trasloco già esistente");
    if (again.state === "aborted") throw new MoveRefusal(409, again.error ? `La preparazione non è riuscita: ${again.error}` : "Il trasloco è stato annullato qui", "aborted");
    const journal = journalOf(again);
    return { slug: journal.slug, port: journal.port, created: false, preparing: again.step === "prepare" && again.state === "running" };
  }

  const opened = await openSealed(moveId, input.sealed);
  let text: string;
  try {
    text = input.encoding === "gzip" ? gunzipSync(Buffer.from(opened, "base64")).toString("utf8") : opened;
  } catch {
    throw new MoveRefusal(400, "Pacchetto del trasloco non valido");
  }
  let pkg: MovePackage;
  try {
    pkg = readPackage(JSON.parse(text));
  } catch (err) {
    // What the package breaks, in words: nothing of it is made here.
    throw new MoveRefusal(400, err instanceof Error && !(err instanceof SyntaxError) ? err.message : "Pacchetto del trasloco non valido", "invalid_package");
  }
  if (pkg.moveId !== moveId) throw new MoveRefusal(400, "Il pacchetto è di un altro trasloco");
  refuseBeyondPermissions(caller.principal, pkg);

  const db = await getDb();
  const source = pkg.project;
  const existing = await db.selectFrom("projects").select(["id", "trashed_at"]).where("id", "=", source.id).executeTakeFirst();
  if (existing) {
    throw new MoveRefusal(
      409,
      existing.trashed_at
        ? "Su questo server c'è ancora la copia di prima di questo progetto, nel cestino: eliminala per sempre e riprova"
        : "Su questo server c'è già un progetto con lo stesso identificativo",
      "exists"
    );
  }
  if ((await store.activeMoves()).length > 0) throw new MoveRefusal(409, "È in corso un altro trasloco su questo server: uno alla volta", "busy");

  // Slug and port as planned, unless taken since.
  const taken = new Set(
    (await db.selectFrom("projects").select(["slug", "trashed_at"]).where("slug", "in", slugCandidates(pkg.options.slug)).execute()).map((row) => row.slug)
  );
  const slug = freeSlug(pkg.options.slug, taken);
  if (pkg.volumes.length > 0 && slug !== source.slug) {
    throw new MoveRefusal(409, `Il nome interno «${source.slug}» è già usato qui, e i volumi del progetto lo portano nel nome: liberalo prima`, "slug_taken");
  }
  const [projectPorts, servicePorts] = await Promise.all([
    // The trash too: its ports stay taken.
    db.selectFrom("projects").select(["port", "access_port", "live_port", "trashed_at"]).execute(),
    db.selectFrom("services").select(["port", "access_port", "trashed_at"]).execute(),
  ]);
  const used = portsInUse([...projectPorts, ...servicePorts]);
  const wanted = pkg.options.port ?? source.port;
  const port = wanted ? (used.has(wanted) ? firstFreePort(wanted, used) : wanted) : null;
  if (port) used.add(port);

  const now = nowIso();
  const journal: InJournal = {
    v: 1,
    sourceName: pkg.sourceName,
    slug,
    port,
    settings: {
      autostart: source.autostart,
      autoDeploy: source.auto_deploy,
      deployTrigger: source.deploy_trigger,
      restartCron: source.restart_cron,
      tasks: pkg.tasks.filter((task) => task.enabled === 1).map((task) => task.id),
      maintenance: pkg.maintenance.before,
      backupPolicyId: pkg.options.backupPolicyId,
      hasServices: pkg.services.length > 0,
    },
    services: [],
    hosts: [],
    domainsCreated: [],
    heartbeats: pkg.heartbeats,
    lines: [],
  };
  line(journal, "prepare", `Arriva da «${pkg.sourceName}»: ${slug}${port ? `, porta ${port}` : ""}`);

  // The row first: a second create for the same project meets the unique index.
  const move: MoveRow = {
    id: moveId,
    direction: "in",
    project_id: source.id,
    project_name: source.name,
    member_id: caller.memberId,
    member_name: input.memberName,
    step: "prepare",
    state: "running",
    journal: store.sealJournal(journal),
    bytes_total: null,
    bytes_sent: null,
    downtime_started_at: null,
    downtime_ended_at: null,
    error: null,
    started_by: caller.userId,
    started_at: now,
    heartbeat_at: now,
    finished_at: null,
  };
  try {
    await store.insertMove(move);
  } catch {
    throw new MoveRefusal(409, "Questo progetto si sta già spostando qui", "busy");
  }

  try {
    await makeProject(pkg, journal, { moveId, slug, port, used, caller });
    await save(move, journal, { step: "prepare", state: "waiting" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    line(journal, "prepare", `Preparazione non riuscita: ${message}`);
    await removeIncoming(move, journal, "delete").catch(() => undefined);
    await save(move, journal, { state: "aborted", error: message.slice(0, 500), finished_at: nowIso() }).catch(() => undefined);
    throw new MoveRefusal(500, `Il progetto non si è potuto preparare qui: ${message}`);
  }
  return { slug, port, created: true };
}

async function makeProject(
  pkg: MovePackage,
  journal: InJournal,
  ctx: { moveId: string; slug: string; port: number | null; used: Set<number>; caller: MoveCaller }
): Promise<void> {
  const db = await getDb();
  const source = pkg.project;
  const now = nowIso();
  const restricted = source.access_mode === "restricted";
  const githubAccount = source.github_account_id
    ? await db.selectFrom("github_accounts").select("id").where("id", "=", source.github_account_id).executeTakeFirst()
    : undefined;
  const row: ProjectsTable = {
    id: source.id,
    name: source.name,
    slug: ctx.slug,
    app_name: source.app_name,
    source_type: source.source_type,
    source_url: source.source_url,
    source_branch: source.source_branch,
    runtime_type: source.runtime_type,
    builder_config: sealContract(source.builder_config, source.id),
    port: ctx.port,
    status: "stopped",
    // Off until the move finishes: nothing here starts or deploys it before.
    restart_cron: "",
    restart_next_at: null,
    restart_last_at: null,
    restart_last_result: null,
    crashed_at: null,
    asleep_since: null,
    auto_deploy: 0,
    webhook_secret: newWebhookSecret(),
    github_hook_id: null,
    deploy_trigger: source.deploy_trigger,
    poll_sha: null,
    poll_checked_at: null,
    pinned_sha: source.pinned_sha,
    pinned_at: source.pinned_at,
    mount_apply: null,
    repo_path: null,
    repo_move: null,
    autostart: 0,
    autostart_order: source.autostart_order,
    autostart_delay_s: source.autostart_delay_s,
    autostart_wait_healthy: source.autostart_wait_healthy,
    access_mode: source.access_mode,
    access_allow: source.access_allow,
    access_port: restricted ? await allocateLoopbackPort() : null,
    live_port: null,
    folder_id: source.folder_id,
    backup_settings: source.backup_settings,
    environment_of: null,
    environment: null,
    preview_settings: source.preview_settings,
    github_account_id: githubAccount ? githubAccount.id : null,
    ci_settings: source.ci_settings,
    env_check: source.env_check,
    deploy_notes: source.deploy_notes,
    trashed_at: null,
    move_id: ctx.moveId,
    created_at: source.created_at,
    updated_at: now,
  };
  await db.insertInto("projects").values(row).execute();

  // Variables and their history, sealed again with this server's key.
  await adoptFromMove({ scope: "project", projectId: row.id }, pkg.env.vars, pkg.env.versions);
  await adoptFromMove({ scope: "previews", projectId: row.id }, pkg.previewEnv.vars, pkg.previewEnv.versions);
  line(journal, "prepare", `${pkg.env.vars.length} variabili, ${pkg.env.versions.length} versioni della cronologia`);

  // Shared groups, by name.
  if (pkg.groups.length > 0) {
    const found = await db.selectFrom("env_groups").select(["id", "name"]).where("name", "in", pkg.groups).execute();
    const byName = new Map(found.map((group) => [group.name, group.id]));
    const ids = pkg.groups.map((name) => byName.get(name)).filter((id): id is string => id !== undefined);
    if (ids.length > 0) {
      await db
        .insertInto("project_env_groups")
        .values(ids.map((groupId, position) => ({ project_id: row.id, group_id: groupId, position, created_at: now })))
        .execute();
    }
    const missing = pkg.groups.filter((name) => !byName.has(name));
    if (missing.length > 0) line(journal, "prepare", `Gruppi di variabili che qui non ci sono: ${missing.join(", ")}`);
  }

  // Databases: the same ids, empty, started — the restore pours the data in.
  const docker = await isDockerAvailable().catch(() => false);
  for (const moved of pkg.services) {
    const service = moved.row;
    const wantedPort = Number(pkg.options.servicePorts[service.id] ?? service.port);
    const port = ctx.used.has(wantedPort) ? firstFreePort(wantedPort, ctx.used) : wantedPort;
    ctx.used.add(port);
    const containerName = containerOn(service, ctx.slug);
    const clash = await db.selectFrom("services").select(["id", "trashed_at"]).where("container_name", "=", containerName).executeTakeFirst();
    if (clash) throw new Error(`Il nome del container ${containerName} è già usato qui${clash.trashed_at ? ", da un database nel cestino" : ""}`);
    const credentials = service.credentials ?? generateCredentials(service.type);
    if (!service.credentials) line(journal, "prepare", `Le credenziali di «${service.name}» non si leggevano: ne ha di nuove`);
    const serviceConfig = { name: service.name, type: service.type, version: service.version, port, credentials, projectSlug: ctx.slug };
    const accessRow = {
      access_mode: service.access_mode === "restricted" ? ("restricted" as const) : ("open" as const),
      access_allow: service.access_allow ?? "[]",
      access_port: service.access_mode === "restricted" ? await allocateLoopbackPort() : null,
    };
    await db
      .insertInto("services")
      .values({
        id: service.id,
        name: service.name,
        display_name: service.display_name,
        network_aliases: service.network_aliases,
        type: service.type,
        version: service.version,
        status: "stopped",
        restart_cron: service.restart_cron ?? "",
        restart_next_at: null,
        restart_last_at: null,
        restart_last_result: null,
        crashed_at: null,
        port,
        credentials: sealCredentials({ ...credentials, connectionString: getConnectionString(serviceConfig) }),
        container_name: containerName,
        config: service.config,
        project_id: row.id,
        inject_env: service.inject_env,
        env_key: service.env_key,
        autostart: service.autostart,
        autostart_order: service.autostart_order,
        autostart_delay_s: service.autostart_delay_s,
        autostart_wait_healthy: service.autostart_wait_healthy,
        access_mode: accessRow.access_mode,
        access_allow: accessRow.access_allow,
        access_port: accessRow.access_port,
        // Folders of the host are not copied: the database starts on its own volume.
        mounts: null,
        mount_apply: null,
        folder_id: service.folder_id,
        trashed_at: null,
        created_at: service.created_at,
        updated_at: now,
      })
      .execute();
    if (moved.databases.length > 0) {
      await db
        .insertInto("service_databases")
        .values(moved.databases.map((name) => ({ id: generateId(), service_id: service.id, name, created_at: now })))
        .execute();
    }
    let started = false;
    if (docker) {
      const aliases = (() => {
        try {
          const parsed = JSON.parse(service.network_aliases ?? "[]") as unknown;
          return Array.isArray(parsed) ? parsed.filter((alias): alias is string => typeof alias === "string") : [];
        } catch {
          return [];
        }
      })();
      await provisionService(serviceConfig, ctx.slug, accessRow, { containerName, aliases });
      await db.updateTable("services").set({ status: "running", updated_at: nowIso() }).where("id", "=", service.id).execute();
      started = true;
    }
    journal.services.push({ id: service.id, port, containerName, started });
    line(journal, "prepare", `Database «${service.display_name || service.name}»${port !== service.port ? ` sulla porta ${port}` : ""}${started ? ", avviato vuoto" : ""}`);
  }

  // Volumes, empty, with the labels that make them the project's — for
  // Compose the stack's own, so `compose up` adopts them.
  if (pkg.volumes.length > 0) {
    if (!docker) throw new Error("Docker non risponde: servono i volumi del progetto");
    for (const volume of pkg.volumes) {
      const labels =
        volume.origin === "compose"
          ? ["--label", `${LABEL_COMPOSE_PROJECT}=${composeProjectName(ctx.slug)}`, ...(volume.composeVolume ? ["--label", `com.docker.compose.volume=${volume.composeVolume}`] : [])]
          : labelArgs({ project: ctx.slug });
      // `--`: a name is never read as an option, whatever the package said (lib/move-package.ts checked it too).
      const made = await dockerTry(["volume", "create", ...labels, "--", volume.name], { timeout: 30_000 });
      if (!made) throw new Error(`Il volume ${volume.name} non si è potuto creare`);
      journal.volumes = [...(journal.volumes ?? []), volume.name];
    }
    line(journal, "prepare", `${pkg.volumes.length} ${pkg.volumes.length === 1 ? "volume creato" : "volumi creati"}, vuoti`);
  }

  // Names: the rows, served from the switch on. An instant name takes this server's address.
  const addresses = await serverAddresses().catch(() => ({ v4: [] as string[], v6: [] as string[] }));
  const instantDomain = [...addresses.v4, ...addresses.v6].map((address) => instantDomainFor(address)).find((d): d is string => d !== null) ?? null;
  const ordered = [...pkg.hosts].sort((a, b) => Number(a.redirectTo !== null) - Number(b.redirectTo !== null));
  const placed = new Set<string>();
  for (const host of ordered) {
    const hostname = host.instant ? instantHostFor(host.hostname, host.domain, instantDomain) : host.hostname;
    const domainName = host.instant ? instantDomain : host.domain;
    if (!hostname || !domainName) {
      line(journal, "prepare", `${host.hostname} resta fuori: questo server non ha un indirizzo pubblico per un nome istantaneo`);
      continue;
    }
    if (host.redirectTo && !placed.has(host.redirectTo)) {
      line(journal, "prepare", `${hostname} resta fuori: rimandava a un nome che non è arrivato`);
      continue;
    }
    let domain = await db.selectFrom("domains").select("id").where("name", "=", domainName).executeTakeFirst();
    if (!domain && (host.instant || pkg.options.newDomains.includes(domainName))) {
      const id = generateId();
      try {
        await db.insertInto("domains").values({ id, name: domainName, cloudflare: 0, created_at: nowIso(), updated_at: nowIso() }).execute();
        journal.domainsCreated.push(id);
      } catch {
        /* made meanwhile: read below */
      }
      domain = await db.selectFrom("domains").select("id").where("name", "=", domainName).executeTakeFirst();
    }
    if (!domain) {
      line(journal, "prepare", `${hostname} resta fuori: il dominio ${domainName} qui non c'è`);
      continue;
    }
    const taken = await db.selectFrom("project_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst();
    if (taken) {
      line(journal, "prepare", `${hostname} resta fuori: qui è già di un altro progetto`);
      continue;
    }
    const hostRow: ProjectHostsTable = {
      id: host.id,
      project_id: row.id,
      domain_id: domain.id,
      subdomain: host.instant ? hostname.slice(0, -(domainName.length + 1)) : host.subdomain,
      hostname,
      public_access: host.publicAccess,
      check_token: newCheckToken(),
      status: "pending",
      last_error: null,
      apply_error: null,
      cert_expires_at: null,
      auth_user: host.authUser,
      auth_hash: host.authHash,
      redirect_to: host.redirectTo,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    await db.insertInto("project_hosts").values(hostRow).execute();
    placed.add(host.id);
    journal.hosts.push({ id: host.id, hostname, instant: host.instant });
  }
  if (journal.domainsCreated.length > 0) {
    // On the Cloudflare account it is linked now, as when a domain is added by hand.
    const { syncCloudflare } = await import("../proxy");
    await syncCloudflare().catch(() => undefined);
  }

  // Tasks, off until the end, column by column: nothing the package adds goes in. Approved
  // for the host by whoever wrote them over there, they stay so only for someone who may here.
  const mayHost = hasPermission(ctx.caller.principal, "host");
  for (const task of pkg.tasks) {
    await db
      .insertInto("project_tasks")
      .values({
        id: task.id,
        project_id: row.id,
        name: task.name,
        command: task.command,
        cron: task.cron,
        timezone: task.timezone,
        enabled: 0,
        timeout_sec: task.timeout_sec,
        service: task.service,
        runs_in: task.runs_in,
        host_approved: mayHost && task.host_approved === 1 ? 1 : 0,
        next_run_at: null,
        schedule_zone: null,
        last_run_id: null,
        consecutive_failures: 0,
        failure_notified_at: null,
        watch_missed: task.watch_missed === 1 ? 1 : 0,
        missed_notified_at: null,
        created_by: task.created_by,
        created_at: task.created_at,
        updated_at: now,
      })
      .execute();
  }
  // One-time commands still waiting for a deploy, column by column as well.
  for (const command of pkg.oneTime) {
    await db
      .insertInto("one_time_commands")
      .values({
        id: command.id,
        project_id: row.id,
        phase: command.phase,
        command: command.command,
        label: command.label,
        continue_on_error: command.continue_on_error === 1 ? 1 : 0,
        status: "queued",
        position: command.position,
        attempts: command.attempts,
        deployment_id: null,
        commit_sha: command.commit_sha,
        error_message: command.error_message,
        started_at: command.started_at,
        finished_at: command.finished_at,
        created_at: command.created_at,
      })
      .execute();
  }

  // The page, the notes, the badges, the errors, the sleep: never fatal, as in a restore.
  if (pkg.maintenance.design) await restoreDesign(row.id, pkg.maintenance.design).catch(() => undefined);
  if (pkg.notes.length > 0) {
    const restored = await restoreNotes(row.id, pkg.notes).catch(() => 0);
    if (restored > 0) line(journal, "prepare", `${restored} ${restored === 1 ? "appunto" : "appunti"}`);
  }
  if (pkg.badges) {
    const { freshAddress } = await restoreBadges(row.id, pkg.badges).catch(() => ({ freshAddress: false }));
    invalidateBadges();
    if (freshAddress) line(journal, "prepare", "Badge con un indirizzo nuovo: la pagina del progetto lo dà");
  }
  if (pkg.errors) {
    const { newNumber } = await adoptErrorSource(row.id, pkg.errors).catch(() => ({ newNumber: true }));
    forgetSources();
    if (newNumber) line(journal, "prepare", "Errori dell'app: il numero del DSN era già usato qui, ne ha uno nuovo");
  }
  if (pkg.sleep) {
    const idleMinutes = isSleepMinutes(pkg.sleep.idleMinutes) ? pkg.sleep.idleMinutes : DEFAULT_IDLE_MINUTES;
    await saveSleepSettings(row.id, { enabled: pkg.sleep.enabled, idleMinutes }).catch(() => undefined);
    if (pkg.sleep.enabled) line(journal, "prepare", `Dorme dopo ${idleMinutes} minuti senza visite, come prima`);
  }
}

// --- The archive ------------------------------------------------------------------------------------

function moveDir(moveId: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(moveId)) throw new MoveRefusal(400, "Trasloco non valido");
  return path.join(config.movesDir, moveId);
}

/** The receiving side of the archive: the protocol of the neighbours' backups, in the move's own folder, with no limit but the disk's. */
export function archiveHost(moveId: string): PeerHost {
  const root = moveDir(moveId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return createPeerHost({ root, quotaFor: () => null, disk: () => diskSpace(root), floorBytes: FREE_SPACE_RESERVE, reserveBytes: FREE_SPACE_RESERVE });
}

/** An active move still receiving: the archive's routes check this before each piece. */
export async function receivingMove(moveId: string, caller: MoveCaller): Promise<MoveRow> {
  const move = await incomingMove(moveId, caller);
  if (move.finished_at || move.state === "aborted") throw new PeerHostError(410, "GONE", "Il trasloco non è più in corso");
  return move;
}

/** The archive arrived whole: remembered, for the import. */
export async function archiveArrived(move: MoveRow, done: { ref: string; bytes: number; sha256: string }): Promise<void> {
  const journal = journalOf(move);
  journal.archive = done;
  line(journal, "transfer", `Archivio arrivato: ${done.bytes} byte, sha256 ${done.sha256.slice(0, 12)}…`);
  await save(move, journal, { step: "transfer", bytes_total: done.bytes, bytes_sent: done.bytes });
}

// --- Import ------------------------------------------------------------------------------------------

const globalRef = globalThis as typeof globalThis & { __runpanelMoveJobs?: Set<string> };
const jobs = (globalRef.__runpanelMoveJobs ??= new Set<string>());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The archive checked and restored into the new objects, in the background: the caller polls. */
export async function startImport(move: MoveRow, caller: MoveCaller, sealed: unknown): Promise<InJournal["import"]> {
  const journal = journalOf(move);
  if (journal.import?.state === "done" || journal.import?.state === "running") return journal.import;
  // Asked again after a failure: the archive is still here, checked, and the restore starts over from it.
  const kept = journal.import?.uploadId ? readUpload(journal.import.uploadId) : null;
  if (journal.import?.uploadId && kept) {
    journal.import = { state: "running", uploadId: kept.id, error: null, at: nowIso() };
    line(journal, "import", "Ripristino di nuovo i dati");
    await save(move, journal, { step: "import", state: "running" });
    void runImport(move.id, caller, kept.id);
    return journal.import;
  }
  const secret = JSON.parse(await openSealed(move.id, sealed)) as { ref?: unknown; sha256?: unknown; password?: unknown };
  const ref = typeof secret.ref === "string" ? secret.ref : "";
  const archive = journal.archive;
  if (!archive || archive.ref !== ref || archive.sha256 !== secret.sha256) throw new MoveRefusal(409, "L'archivio del trasloco non è arrivato, o non è quello annunciato");
  const located = archiveHost(move.id).locate(move.member_id, ref);
  if (!located) throw new MoveRefusal(409, "L'archivio del trasloco non c'è più su questo server");
  if (located.bytes !== archive.bytes) throw new MoveRefusal(409, "L'archivio del trasloco non ha la dimensione annunciata");

  const upload = adoptArchive({ file: located.file, fileName: path.basename(ref), password: typeof secret.password === "string" ? secret.password : null });
  journal.import = { state: "running", uploadId: upload.id, error: null, at: nowIso() };
  line(journal, "import", "Controllo l'archivio e ripristino i dati");
  await save(move, journal, { step: "import", state: "running" });
  void runImport(move.id, caller, upload.id);
  return journal.import;
}

async function runImport(moveId: string, caller: MoveCaller, uploadId: string): Promise<void> {
  if (jobs.has(moveId)) return;
  jobs.add(moveId);
  let error: string | null = null;
  try {
    // The check of every member, as for an archive brought in by hand — taken
    // up again if a restart of the panel cut it short.
    resumeInterruptedChecks();
    const deadline = Date.now() + 2 * 3_600_000;
    let record = readUpload(uploadId);
    while (record && record.status === "checking" && Date.now() < deadline) {
      await sleep(1_000);
      record = readUpload(uploadId);
    }
    if (!record || record.status !== "ready") throw new Error(record?.message ?? "L'archivio non ha superato il controllo");

    const mappings: RestoreMapping[] = record.artifacts.map((artifact) => ({
      artifactId: artifact.id,
      // The configuration came sealed with the package; this one is sealed with the other server's key.
      action: artifact.kind === "service-db" || artifact.kind === "project-volume" || artifact.kind === "project-repo" ? "restore" : "skip",
      ...(artifact.refId ? { targetId: artifact.refId } : {}),
    }));
    if (mappings.some((mapping) => mapping.action === "restore")) {
      const { restoreId, done } = await startRestore({ principal: caller.principal, uploadId, mappings, skipSafetyBackup: true });
      await done;
      const db = await getDb();
      const run = await db.selectFrom("restore_runs").select(["status", "error_message"]).where("id", "=", restoreId).executeTakeFirst();
      if (run?.status !== "success") throw new Error(run?.error_message ?? "Ripristino non riuscito");
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    jobs.delete(moveId);
    // Done: the archive's copy of the data goes. Failed: it stays for a retry, and goes with the move.
    if (!error) deleteUpload(uploadId);
    const move = await store.getMove(moveId);
    if (move) {
      const journal = journalOf(move);
      journal.import = { state: error ? "failed" : "done", uploadId: error ? uploadId : null, error, at: nowIso() };
      line(journal, "import", error ? `Ripristino non riuscito: ${error}` : "Dati ripristinati");
      if (!error) fs.rmSync(moveDir(moveId), { recursive: true, force: true });
      await save(move, journal, { state: "waiting", error: error ? error.slice(0, 500) : null });
    }
  }
}

// --- Deploy ------------------------------------------------------------------------------------------

/** The commit that ran over there, built here; nothing for an app that was stopped. */
export async function startDeploy(move: MoveRow, input: { commitSha: unknown; start: unknown }): Promise<InJournal["deploy"]> {
  const journal = journalOf(move);
  if (journal.import?.state !== "done") throw new MoveRefusal(409, "I dati non sono ancora stati ripristinati");
  if (journal.deploy && journal.deploy.state !== "failed") return journal.deploy;
  if (input.start !== true) {
    journal.deploy = { state: "skipped", deploymentId: null, error: null, at: nowIso() };
    line(journal, "deploy", "L'app era ferma: resta ferma, senza deploy");
    await save(move, journal, { step: "deploy", state: "waiting" });
    return journal.deploy;
  }
  const commitSha = typeof input.commitSha === "string" && /^[0-9a-f]{7,40}$/i.test(input.commitSha) ? input.commitSha : null;
  const db = await getDb();
  const project = await db.selectFrom("projects").select(["source_type"]).where("id", "=", move.project_id).executeTakeFirst();
  const result = await enqueueDeploy(move.project_id, {
    mode: "deploy",
    trigger: "manual",
    commitSha,
    commitMessage: null,
    ...(commitSha && project?.source_type === "github" ? { exactCommit: commitSha } : {}),
    preface: [`Trasloco da «${journal.sourceName}»: ${commitSha ? `lo stesso commit, ${commitSha.slice(0, 7)}` : "la stessa versione"} che girava lì.`],
    move: true,
  });
  if (result.status !== "started" && result.status !== "queued") throw new MoveRefusal(409, "Il deploy non è partito: riprova");
  journal.deploy = { state: "running", deploymentId: result.deploymentId ?? null, error: null, at: nowIso() };
  line(journal, "deploy", `Deploy${commitSha ? ` di ${commitSha.slice(0, 7)}` : ""} partito`);
  await save(move, journal, { step: "deploy", state: "running" });
  void watchDeploy(move.id, journal.deploy.deploymentId);
  return journal.deploy;
}

async function watchDeploy(moveId: string, deploymentId: string | null): Promise<void> {
  const key = `deploy:${moveId}`;
  if (jobs.has(key)) return;
  jobs.add(key);
  let outcome: { state: "done" | "failed"; error: string | null } = { state: "failed", error: "Il deploy non è finito in tempo" };
  try {
    const db = await getDb();
    const deadline = Date.now() + 60 * 60_000;
    while (Date.now() < deadline) {
      const row = deploymentId
        ? await db.selectFrom("deployments").select(["status", "error_message"]).where("id", "=", deploymentId).executeTakeFirst()
        : await (async () => {
            const move = await store.getMove(moveId);
            return move
              ? db
                  .selectFrom("deployments")
                  .select(["status", "error_message"])
                  .where("project_id", "=", move.project_id)
                  .orderBy("started_at", "desc")
                  .executeTakeFirst()
              : undefined;
          })();
      if (row?.status === "running") {
        outcome = { state: "done", error: null };
        break;
      }
      if (row && (row.status === "failed" || row.status === "skipped" || row.status === "superseded")) {
        outcome = { state: "failed", error: row.error_message ?? "Deploy non riuscito" };
        break;
      }
      await sleep(2_000);
    }
  } finally {
    jobs.delete(key);
    const move = await store.getMove(moveId);
    if (move) {
      const journal = journalOf(move);
      journal.deploy = { state: outcome.state, deploymentId, error: outcome.error, at: nowIso() };
      line(journal, "deploy", outcome.state === "done" ? "L'app risponde" : `Deploy non riuscito: ${outcome.error}`);
      await save(move, journal, { state: "waiting", error: outcome.error ? outcome.error.slice(0, 500) : null });
    }
  }
}

// --- Serve ---------------------------------------------------------------------------------------------

/** nginx serves the names here; certificates as soon as they can be had. */
export async function serveIncoming(move: MoveRow): Promise<{ hosts: { hostname: string; checkToken: string; instant: boolean }[]; addresses: { v4: string[]; v6: string[] }; proxy: boolean }> {
  const journal = journalOf(move);
  const deployState = journal.deploy?.state;
  if (deployState !== "done" && deployState !== "skipped") throw new MoveRefusal(409, "L'app non è ancora pronta qui");
  const db = await getDb();
  const hosts = await db.selectFrom("project_hosts").select(["id", "hostname", "check_token"]).where("project_id", "=", move.project_id).execute();
  const found = await proxyProbe();
  const proxy = canApply(found);
  if (proxy && hosts.length > 0) {
    await applyProxy();
    issueWhenReady(hosts.map((host) => host.id));
  }
  if (!journal.served) {
    journal.served = { at: nowIso() };
    line(journal, "switch", proxy ? `nginx serve ${hosts.length} ${hosts.length === 1 ? "nome" : "nomi"}` : "Niente nginx qui: nessun nome da servire");
    await save(move, journal, { step: "switch", state: "waiting" });
  }
  const addresses = await serverAddresses().catch(() => ({ v4: [] as string[], v6: [] as string[] }));
  return {
    hosts: hosts.map((host) => ({ hostname: host.hostname, checkToken: host.check_token, instant: journal.hosts.find((h) => h.id === host.id)?.instant ?? false })),
    addresses: { v4: [...addresses.v4], v6: [...addresses.v6] },
    proxy,
  };
}

/** Whether each name already leads here, by the same check as Domains. */
export async function dnsStates(move: MoveRow): Promise<{ hostname: string; ready: boolean; state: string }[]> {
  const journal = store.openJournal<InJournal>(move);
  if (!journal?.served) return [];
  const db = await getDb();
  const subjects = await db
    .selectFrom("project_hosts")
    .innerJoin("domains", "domains.id", "project_hosts.domain_id")
    .select(["project_hosts.id", "project_hosts.hostname", "project_hosts.check_token", "project_hosts.apply_error", "domains.cloudflare"])
    .where("project_hosts.project_id", "=", move.project_id)
    .execute();
  const found = await proxyProbe();
  const out: { hostname: string; ready: boolean; state: string }[] = [];
  for (const subject of subjects) {
    if (journal.hosts.find((host) => host.id === subject.id)?.instant) continue;
    const report = await hostDnsReport(subject, found).catch(() => null);
    out.push({ hostname: subject.hostname, ready: report?.check.state === "ok", state: report?.check.state ?? "unknown" });
  }
  return out;
}

// --- Finish ----------------------------------------------------------------------------------------------

/** Everything back on, as it was over there; the project is this server's. */
export async function finishIncoming(move: MoveRow, caller: MoveCaller): Promise<{ webhook: string | null }> {
  const journal = journalOf(move);
  if (journal.finished) return { webhook: journal.finished.webhook };
  if (!journal.served) throw new MoveRefusal(409, "Il progetto non è ancora servito da questo server");
  const db = await getDb();
  const { settings } = journal;
  const schedule = await restartScheduleColumns(settings.restartCron ?? "").catch(() => ({ restart_cron: "", restart_next_at: null }));
  await db
    .updateTable("projects")
    .set({
      autostart: settings.autostart,
      auto_deploy: settings.autoDeploy,
      ...schedule,
      move_id: null,
      updated_at: nowIso(),
    })
    .where("id", "=", move.project_id)
    .execute();
  if (settings.tasks.length > 0) {
    // No next run: the scheduler works it out, and never runs a task for having none.
    await db.updateTable("project_tasks").set({ enabled: 1, next_run_at: null }).where("project_id", "=", move.project_id).where("id", "in", settings.tasks).execute();
  }
  if (settings.maintenance?.planned === 1) {
    await setPlanned(move.project_id, { on: true, note: settings.maintenance.note ?? "", until: settings.maintenance.until });
    await applyMaintenance(move.project_id).catch(() => null);
  }

  // The webhook: the hook of this repository is found by its path, which
  // names the project's id — the same here — so it is pointed here, with this
  // server's secret. Without a public address, the commits are watched instead.
  let webhook: string | null = null;
  const project = await db.selectFrom("projects").selectAll().where("id", "=", move.project_id).executeTakeFirst();
  if (project?.source_type === "github" && project.auto_deploy === 1) {
    if (project.deploy_trigger !== "poll") {
      const connected = await connectWebhook(project).catch((err: unknown) => ({ ok: false as const, reason: "network", message: err instanceof Error ? err.message : String(err) }));
      if (connected.ok) webhook = "Webhook di GitHub puntato su questo server";
      else {
        await db.updateTable("projects").set({ deploy_trigger: "poll", updated_at: nowIso() }).where("id", "=", project.id).execute();
        await syncAutoDeploy({ ...project, deploy_trigger: "poll" }).catch(() => null);
        webhook = `Webhook non collegato (${connected.message}): il pannello controlla i commit da solo`;
      }
    } else {
      await syncAutoDeploy(project).catch(() => null);
    }
  }

  // The backup policy chosen at the start, with its databases.
  if (settings.backupPolicyId) {
    const policy = await db.selectFrom("backup_policies").select(["id", "targets"]).where("id", "=", settings.backupPolicyId).executeTakeFirst();
    if (policy) {
      const targets = parseTargets(policy.targets);
      const coversProjects = targets.some((target) => target.kind === "all-projects" || (target.kind === "project" && target.id === move.project_id));
      if (!coversProjects) targets.push({ kind: "project", id: move.project_id, include: ["config", "volumes", "repo"] });
      if (settings.hasServices && !targets.some((target) => target.kind === "all-services")) {
        for (const service of journal.services) {
          if (!targets.some((target) => target.kind === "service" && target.id === service.id)) targets.push({ kind: "service", id: service.id });
        }
      }
      await db.updateTable("backup_policies").set({ targets: JSON.stringify(targets), updated_at: nowIso() }).where("id", "=", policy.id).execute();
    }
  }

  journal.finished = { at: nowIso(), webhook };
  line(journal, "finish", webhook ?? "Il progetto è di questo server");
  await save(move, journal, { step: "finish", state: "done", finished_at: nowIso(), error: null });
  await audit({
    userId: caller.userId,
    category: "config",
    action: "project.move.import",
    scope: "project",
    scopeId: move.project_id,
    detail: `«${move.project_name}» arrivato da «${move.member_name}»`,
  });
  return { webhook };
}

// --- Undoing it ---------------------------------------------------------------------------------------------

/**
 * What this server made, undone. Before it served anything, every copy goes
 * for real: the server the project leaves still has all of it. After, the
 * copy stops and goes in this server's trash, with whatever it received in
 * the meantime — marked «spostato» to where it lives, so its purge leaves
 * the replicated permissions alone and its restore asks twice.
 */
async function removeIncoming(move: MoveRow, journal: InJournal, mode: "delete" | "trash"): Promise<"deleted" | "trashed" | "none"> {
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", move.project_id).executeTakeFirst();
  let outcome: "deleted" | "trashed" | "none" = "none";
  if (project && project.move_id === move.id) {
    if (mode === "trash") {
      const trashed = await trashProject(project, { deleteServices: true, userId: move.started_by, movedTo: move.member_id, wasUp: false });
      if (!trashed.ok) throw new Error(trashed.error);
      await store.setProjectMove(project.id, null);
      outcome = "trashed";
    } else {
      const deleted = await deleteProject(project, { deleteServices: true, keepGrants: true });
      if (!deleted.ok) throw new Error(deleted.error);
      outcome = "deleted";
    }
  }
  // The volumes it made, Compose's too: copies, before anything was served from them.
  if (mode === "delete" && (journal.volumes?.length ?? 0) > 0) {
    for (const name of journal.volumes ?? []) await dockerTry(["volume", "rm", "--", name], { timeout: 30_000 });
  }
  // Domains this move made, unless a name uses them since.
  for (const id of journal.domainsCreated) {
    const used = await db.selectFrom("project_hosts").select("id").where("domain_id", "=", id).executeTakeFirst();
    if (!used) await db.deleteFrom("domains").where("id", "=", id).execute();
  }
  if (journal.import?.uploadId) deleteUpload(journal.import.uploadId);
  fs.rmSync(moveDir(move.id), { recursive: true, force: true });
  return outcome;
}

/** «Annulla» from the server the project leaves, or its undoing after a failure. */
export async function undoIncoming(move: MoveRow, caller: MoveCaller): Promise<{ outcome: "deleted" | "trashed" | "none" }> {
  const journal = journalOf(move);
  if (journal.finished) throw new MoveRefusal(409, "Il trasloco è già finito: il progetto è di questo server");
  const outcome = await removeIncoming(move, journal, journal.served ? "trash" : "delete");
  line(journal, "finish", outcome === "trashed" ? "Fermato e messo nel cestino" : outcome === "deleted" ? "Eliminato quello che era stato preparato" : "Niente da togliere");
  await save(move, journal, { state: "aborted", finished_at: nowIso() });
  await audit({
    userId: caller.userId,
    category: "config",
    action: "project.move.rollback",
    scope: "project",
    scopeId: move.project_id,
    detail: `Arrivo di «${move.project_name}» da «${move.member_name}» annullato${outcome === "trashed" ? ": la copia è nel cestino" : ""}`,
  });
  return { outcome };
}

// --- What it says --------------------------------------------------------------------------------------------

export async function incomingStatus(move: MoveRow): Promise<Record<string, unknown>> {
  const journal = store.openJournal<InJournal>(move);
  const db = await getDb();
  const project = await db.selectFrom("projects").select(["status"]).where("id", "=", move.project_id).executeTakeFirst();
  const deployment = journal?.deploy?.deploymentId
    ? await db.selectFrom("deployments").select(["status"]).where("id", "=", journal.deploy.deploymentId).executeTakeFirst()
    : undefined;
  return {
    id: move.id,
    step: move.step,
    state: move.state,
    error: move.error,
    slug: journal?.slug ?? null,
    port: journal?.port ?? null,
    archive: journal?.archive ? { ref: journal.archive.ref, bytes: journal.archive.bytes } : null,
    import: journal?.import ? { state: journal.import.state, error: journal.import.error } : null,
    deploy: journal?.deploy ? { state: journal.deploy.state, error: journal.deploy.error, status: deployment?.status ?? null } : null,
    served: Boolean(journal?.served),
    finished: Boolean(journal?.finished),
    app: { status: project?.status ?? null },
    dns: await dnsStates(move).catch(() => []),
    lines: journal?.lines.slice(-50) ?? [],
  };
}

/** At boot: a job a restart cut short is failed, so the server the project leaves asks for it again. */
export async function reconcileIncoming(): Promise<number> {
  let touched = 0;
  for (const move of await store.activeMoves()) {
    if (move.direction !== "in") continue;
    const journal = store.openJournal<InJournal>(move);
    if (!journal) continue;
    let changed = false;
    if (journal.import?.state === "running") {
      // The archive stays, checked or not: the next request restores from it again.
      journal.import = { state: "failed", uploadId: journal.import.uploadId, error: "Interrotto da un riavvio del pannello", at: nowIso() };
      changed = true;
    }
    if (journal.deploy?.state === "running") {
      // The deploy itself is recovered by the panel at boot; watched again from here.
      void watchDeploy(move.id, journal.deploy.deploymentId);
    }
    if (changed) {
      line(journal, move.step, "Interrotto da un riavvio del pannello");
      await save(move, journal, { state: "waiting" });
      touched++;
    }
  }
  return touched;
}
