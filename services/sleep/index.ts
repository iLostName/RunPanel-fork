import fs from "fs";
import { getDb, nowIso, rowCount } from "@/lib/db";
import type { ProjectsTable } from "@/lib/db/schema";
import { upstreamPort } from "@/lib/access-columns";
import { parseContractJson } from "@/lib/deploy-contract";
import { normalizeDesign, parseDesign, renderMaintenancePage } from "@/lib/maintenance-page";
import { consumeRateLimit } from "@/lib/rate-limit";
import { redactGitSecrets } from "@/lib/redact";
import {
  SLEEP_WAIT_TEXT,
  WAKES_PER_HOUR,
  bumpWakes,
  countUpstreamConnections,
  dayKey,
  isAsleep,
  sleepBlockers,
  sleepDecision,
  wakeBackoffMs,
  wakeReadyMs,
  wakesToday,
  type SleepBlocker,
  type SleepFacts,
  type SleepSettings,
  type SleepVerdict,
  type SleepWait,
} from "@/lib/sleep";
import { notify } from "@/services/notify";
import { processManager } from "@/services/process-manager";
import { busyMessage, lockHolder, onLockReleased, tryLock } from "@/services/project-lock";
import { restartFromLastDeployment } from "@/services/project-restart";
import { applyProxy, applyProxySoon, canApply, proxyProbe, wakeApplied, type ApplyResult } from "@/services/proxy";
import { trafficFreshness } from "@/services/traffic";
import { loadTrafficSettings, panelOffset, trafficAvailability } from "@/services/traffic/settings";
import { probeApp } from "@/services/uptime/probe";
import { runningContract } from "@/services/uptime/targets";
import { loadSleepRow, sleepSettingsOf, updateSleepRow } from "./store";

/**
 * Apps that sleep, carried out: putting one to sleep, waking it, and what the
 * settings and the overview read about it. The rules are `lib/sleep.ts`; the
 * sweep that decides when is `./sweeper.ts`; the request that wakes an app is
 * `app/api/webhooks/wake/route.ts`.
 *
 * Both directions go through the project's lock (`sleep`, `wake`), so a
 * deploy, a restart or a stop never crosses one, and the uptime check and the
 * status sweep look away while it is held. Automatic sleeps and wakes are not
 * written in the activity log: `project_sleep` keeps their counters and times.
 */

const HOUR_MS = 60 * 60_000;

export type WakeTrigger = "request" | "manual" | "task";

export interface WakeOutcome {
  ok: boolean;
  /** It was not asleep any more: nothing was started. */
  skipped?: boolean;
  error?: string;
  /** How long it took, when it woke. */
  ms?: number;
}

interface SleepMemory {
  /** The wake under way for each project: one at a time, whoever asks. */
  wakes: Map<string, Promise<WakeOutcome>>;
  /** When an operation on each project last ended — a restart, a deploy, a stop: from the lock. */
  lastOperationAt: Map<string, number>;
  /** When the sweep first saw each app it watches running: a start it learned of by looking. */
  runningSince: Map<string, number>;
  /** The waking page of each project, until its design changes. */
  pages: Map<string, { key: string; html: string }>;
  unsubscribe?: () => void;
}

const globalRef = globalThis as typeof globalThis & { __runpanelSleep?: SleepMemory };

function memory(): SleepMemory {
  return (globalRef.__runpanelSleep ??= { wakes: new Map(), lastOperationAt: new Map(), runningSince: new Map(), pages: new Map() });
}

// Every operation that ends counts as using the app: a restart by hand, a
// deploy, a bind apply — the timer starts again from there.
const state = memory();
state.unsubscribe?.();
state.unsubscribe = onLockReleased((projectId) => {
  state.lastOperationAt.set(projectId, Date.now());
});

export function sleepMemory(): SleepMemory {
  return state;
}

/** A wake under way for this project. */
export function isWaking(projectId: string): boolean {
  return state.wakes.has(projectId);
}

/** The promise of the wake under way, to wait for it. */
export function wakeInFlight(projectId: string): Promise<WakeOutcome> | null {
  return state.wakes.get(projectId) ?? null;
}

// --- The facts -----------------------------------------------------------------------------------

/** `/proc/net/tcp` and `tcp6`, or null where there are none to read: then no app sleeps (`connections-unknown`). */
export function readConnectionTables(): string | null {
  let text: string;
  try {
    text = fs.readFileSync("/proc/net/tcp", "utf8");
  } catch {
    return null;
  }
  try {
    text += `\n${fs.readFileSync("/proc/net/tcp6", "utf8")}`;
  } catch {
    /* no IPv6 on this host */
  }
  return text;
}

type FactsProject = Pick<ProjectsTable, "id" | "status" | "port" | "live_port" | "access_mode" | "access_allow" | "access_port">;

/** The names nginx serves the app on: not the www twins, nor a name the last apply left out. */
export async function servedNames(projectId: string): Promise<number> {
  const db = await getDb();
  const rows = await db
    .selectFrom("project_hosts")
    .select("id")
    .where("project_id", "=", projectId)
    .where("redirect_to", "is", null)
    .where("apply_error", "is", null)
    .execute();
  return rows.length;
}

/** Everything `sleepDecision` reads, for one project. `tables` is `readConnectionTables()`, read once by a sweep. */
export async function sleepFacts(
  project: FactsProject,
  settings: SleepSettings,
  opts: { now: number; tables: string | null; taskRunning: boolean; lastWakeAt: string | null }
): Promise<SleepFacts> {
  const db = await getDb();
  const [freshness, traffic, served, planned, lastDeploy] = await Promise.all([
    trafficFreshness(project.id),
    loadTrafficSettings(),
    servedNames(project.id),
    db.selectFrom("project_maintenance").select("planned").where("project_id", "=", project.id).executeTakeFirst(),
    db
      .selectFrom("deployments")
      .select((eb) => eb.fn.max("finished_at").as("at"))
      .where("project_id", "=", project.id)
      .executeTakeFirst(),
  ]);
  const port = project.port ? upstreamPort(project, project.port) : null;
  const instant = (iso: string | null | undefined) => {
    const at = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  };
  return {
    now: opts.now,
    settings,
    status: project.status,
    lockHolder: lockHolder(project.id),
    taskRunning: opts.taskRunning,
    plannedMaintenance: planned?.planned === 1,
    servedNames: served,
    wakeApplied: wakeApplied(project.id),
    trafficEnabled: traffic.enabled,
    lastRequestAt: freshness.lastRequestAt,
    lastReadAt: freshness.lastReadAt,
    pendingBytes: freshness.pendingBytes,
    logFiles: freshness.files,
    connections: opts.tables === null || !port ? null : countUpstreamConnections(opts.tables, port),
    activity: [
      instant(opts.lastWakeAt),
      instant(lastDeploy?.at as string | null | undefined),
      state.lastOperationAt.get(project.id) ?? null,
      state.runningSince.get(project.id) ?? null,
    ],
  };
}

/** Why the switch stays off, for one project. */
export async function sleepBlockersFor(project: Pick<ProjectsTable, "id" | "runtime_type" | "port" | "environment">): Promise<SleepBlocker[]> {
  const [found, traffic, served] = await Promise.all([proxyProbe(), loadTrafficSettings(), servedNames(project.id)]);
  const availability = trafficAvailability(found);
  return sleepBlockers({
    runtime: project.runtime_type,
    hasPort: Boolean(project.port),
    servedNames: served,
    preview: project.environment === "preview",
    trafficSupported: availability.supported,
    trafficReason: availability.reason,
    trafficEnabled: traffic.enabled,
  });
}

// --- Asleep ------------------------------------------------------------------------------------------

export type SleepNowResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Stop the app for its sleep: under the lock, and written only if the row
 * still says `running` — a deploy or a stop that got there first wins.
 */
export async function putToSleep(projectId: string, trigger: "sweep" | "manual"): Promise<SleepNowResult> {
  const release = tryLock(projectId, "sleep");
  if (!release) return { ok: false, status: 409, error: busyMessage(projectId) };
  try {
    const db = await getDb();
    const project = await db.selectFrom("projects").select(["id", "slug", "status", "runtime_type"]).where("id", "=", projectId).executeTakeFirst();
    if (!project) return { ok: false, status: 404, error: "Progetto non trovato" };
    if (project.status !== "running") return { ok: false, status: 409, error: "L'app non è in esecuzione: non c'è niente da addormentare." };
    try {
      await processManager.stop(project.slug, project.runtime_type);
    } catch (err) {
      // Docker not answering, say: the row stays `running`, the next sweep tries again.
      return { ok: false, status: 500, error: failureText(err, "il pannello non è riuscito a fermare l'app.") };
    }
    const now = nowIso();
    const written = await db
      .updateTable("projects")
      .set({ status: "stopped", crashed_at: null, asleep_since: now, updated_at: now })
      .where("id", "=", projectId)
      .where("status", "=", "running")
      .executeTakeFirst();
    // It was up, however it got there: a series of failed wakes is over.
    if (rowCount(written) > 0) await updateSleepRow(projectId, { last_sleep_at: now, wake_failures: 0, next_wake_at: null, last_error: null });
    console.log(`[sleep] ${project.slug}: addormentata${trigger === "manual" ? " a mano" : ", nessuna visita"}`);
    return { ok: true };
  } finally {
    release();
  }
}

// --- Awake -------------------------------------------------------------------------------------------

/**
 * What a failure says, in the panel's words: a sentence the restart wrote, or
 * a generic one for an error a command threw — that can carry a command line,
 * and a value passed on it, which must reach neither a notification nor a page.
 */
function failureText(err: unknown, said = "l'app non è ripartita: il log dell'app dice perché."): string {
  const text = err instanceof Error ? err.message : String(err);
  // Logged for whoever reads the panel's log, without a value passed with `-e`.
  console.warn(`[sleep] ${redactGitSecrets(text).replace(/(\s-e\s+[A-Za-z_][A-Za-z0-9_]*=)\S+/g, "$1<redatto>").slice(0, 500)}`);
  return said;
}

/** Where the wake waits for the app to answer: what the uptime check asks, on the port nginx proxies to. */
async function readiness(projectId: string): Promise<{ port: number | null; path: string; expect: number[]; checked: boolean; ms: number }> {
  const db = await getDb();
  const project = await db
    .selectFrom("projects")
    .select(["builder_config", "port", "live_port", "access_mode", "access_allow", "access_port"])
    .where("id", "=", projectId)
    .executeTakeFirstOrThrow();
  const current = parseContractJson(project.builder_config).healthcheck;
  const resolved = await runningContract(projectId);
  const running = resolved ? parseContractJson(resolved).healthcheck : current;
  const checked = running.enabled && current.enabled;
  const port = project.live_port ? project.live_port : ((checked ? current.port : null) ?? (project.port ? upstreamPort(project, project.port) : null));
  return { port, path: checked ? current.path || "/" : "/", expect: checked ? running.expectStatus : [], checked, ms: wakeReadyMs(running) };
}

/**
 * Until the app answers, as a deploy's health check would ask it, for as long
 * as its health check allows (at most two minutes). With the check switched
 * off the app is up when its process is: an answer is waited for all the
 * same, and its absence is no failure.
 */
async function waitUntilAnswers(projectId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const ready = await readiness(projectId);
  if (!ready.port) return { ok: true };
  const deadline = Date.now() + ready.ms;
  while (Date.now() < deadline) {
    const probe = await probeApp(ready.port, ready.path, ready.expect, 2_000);
    if (probe.ok) return { ok: true };
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return ready.checked
    ? { ok: false, error: `non ha risposto al controllo di salute entro ${Math.round(ready.ms / 1000)} secondi.` }
    : { ok: true };
}

async function today(now: number): Promise<string> {
  const offset = await panelOffset();
  return dayKey(now, offset(now));
}

async function wakeSucceeded(project: Pick<ProjectsTable, "id" | "name" | "environment" | "environment_of">, ms: number): Promise<void> {
  const row = await loadSleepRow(project.id);
  const now = Date.now();
  const wakes = bumpWakes({ day: row?.wakes_day ?? null, count: row?.wakes_count ?? 0 }, await today(now));
  await updateSleepRow(project.id, {
    last_wake_at: new Date(now).toISOString(),
    last_wake_ms: Math.round(ms),
    wakes_day: wakes.day,
    wakes_count: wakes.count,
    wake_failures: 0,
    next_wake_at: null,
    last_error: null,
  });
  const failures = row?.wake_failures ?? 0;
  if (failures > 0) {
    void notify({ key: "project.wake_failed", up: true, name: project.name, error: null, failures, nextTryAt: null, projectId: project.id });
  }
  // The switch went off while it slept: nothing sleeps now, and nginx loses the wake.
  if (!(await sleepSettingsOf(project)).settings.enabled) applyProxySoon();
}

async function wakeFailed(project: Pick<ProjectsTable, "id" | "name">, error: string): Promise<WakeOutcome> {
  const row = await loadSleepRow(project.id);
  const failures = (row?.wake_failures ?? 0) + 1;
  const nextTryAt = new Date(Date.now() + wakeBackoffMs(failures)).toISOString();
  await updateSleepRow(project.id, { wake_failures: failures, next_wake_at: nextTryAt, last_error: error.slice(0, 300) });
  // Once a series: the backoff tries again by itself, and the way back says so.
  if (failures === 1) {
    void notify({ key: "project.wake_failed", up: false, name: project.name, error, failures, nextTryAt, projectId: project.id });
  }
  console.warn(`[sleep] ${project.name}: risveglio non riuscito (${failures}° di fila): ${error}`);
  return { ok: false, error };
}

/** Asleep again after a wake that did not take: the next request after the backoff tries again. */
async function backToSleep(project: Pick<ProjectsTable, "id" | "slug" | "runtime_type">, asleepSince: string): Promise<void> {
  await processManager.stop(project.slug, project.runtime_type).catch(() => undefined);
  const db = await getDb();
  await db
    .updateTable("projects")
    .set({ status: "stopped", crashed_at: null, asleep_since: asleepSince, updated_at: nowIso() })
    .where("id", "=", project.id)
    .where("status", "in", ["running", "stopped"])
    .execute();
}

async function runWake(projectId: string, trigger: WakeTrigger): Promise<WakeOutcome> {
  const db = await getDb();
  const before = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
  if (!before) return { ok: false, error: "Progetto non trovato" };
  // A project in the trash never wakes (it is not asleep either: it went in stopped).
  if (before.trashed_at) return { ok: false, error: "Il progetto è nel cestino" };
  // Nor one moving to another server: its copy there is the one that will wake (lib/project-move.ts).
  if (before.move_id) return { ok: false, error: "Il progetto si sta spostando" };
  if (!isAsleep(before)) return { ok: true, skipped: true };

  // Scanners knock on every name: a request may wake an app a dozen times an
  // hour, a person pressing the button or a task as often as they like.
  if (trigger === "request") {
    const limit = await consumeRateLimit(`wake:${projectId}`, WAKES_PER_HOUR, HOUR_MS);
    if (!limit.allowed) {
      await updateSleepRow(projectId, {
        next_wake_at: new Date(Date.now() + limit.retryAfter * 1000).toISOString(),
        last_error: "troppi risvegli in un'ora: riprova più tardi.",
      });
      return { ok: false, error: "troppi risvegli in un'ora" };
    }
  }

  const release = tryLock(projectId, "wake");
  if (!release) return { ok: false, error: busyMessage(projectId) };
  const started = Date.now();
  const asleepSince = before.asleep_since ?? nowIso();
  try {
    // Read again under the lock: a start or a deploy may have got there first.
    const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
    if (!project || !isAsleep(project)) return { ok: true, skipped: true };

    let restarted: Awaited<ReturnType<typeof restartFromLastDeployment>>;
    try {
      restarted = await restartFromLastDeployment(projectId, { underLock: true });
    } catch (err) {
      await backToSleep(project, asleepSince);
      return await wakeFailed(project, failureText(err));
    }
    if ("error" in restarted) {
      await backToSleep(project, asleepSince);
      return await wakeFailed(project, restarted.error);
    }

    const answered = await waitUntilAnswers(projectId);
    if (!answered.ok) {
      await backToSleep(project, asleepSince);
      return await wakeFailed(project, `l'app è ripartita ma ${answered.error}`);
    }
    const ms = Date.now() - started;
    await wakeSucceeded(project, ms);
    console.log(`[sleep] ${project.slug}: svegliata in ${(ms / 1000).toFixed(1)} s (${trigger})`);
    return { ok: true, ms };
  } finally {
    release();
  }
}

/**
 * Wake the app, or join the wake under way: one at a time per project,
 * whoever asks — a request, the button, a task. Never throws.
 */
export function wakeProject(projectId: string, trigger: WakeTrigger): Promise<WakeOutcome> {
  const running = state.wakes.get(projectId);
  if (running) return running;
  const attempt = runWake(projectId, trigger)
    .catch((err): WakeOutcome => ({ ok: false, error: failureText(err) }))
    .finally(() => state.wakes.delete(projectId));
  state.wakes.set(projectId, attempt);
  return attempt;
}

// --- The waking page ----------------------------------------------------------------------------------

/**
 * The project's waking page, made once per design: the maintenance page's
 * look with the waking words (lib/maintenance-page.ts). Never throws: a
 * design this version cannot render gives the default look.
 */
export async function wakePage(projectId: string): Promise<string> {
  const db = await getDb();
  const stamp = await db.selectFrom("project_maintenance").select("updated_at").where("project_id", "=", projectId).executeTakeFirst();
  const key = stamp?.updated_at ?? "";
  const cached = state.pages.get(projectId);
  if (cached && cached.key === key) return cached.html;
  const row = stamp ? await db.selectFrom("project_maintenance").select("design").where("project_id", "=", projectId).executeTakeFirst() : undefined;
  let html: string;
  try {
    html = renderMaintenancePage(parseDesign(row?.design ?? null), { planned: null, wake: true });
  } catch {
    html = renderMaintenancePage(normalizeDesign({}), { planned: null, wake: true });
  }
  if (state.pages.size > 500) state.pages.clear();
  state.pages.set(projectId, { key, html });
  return html;
}

// --- What the pages read ---------------------------------------------------------------------------------

export interface SleepView {
  settings: SleepSettings;
  /** A preview sleeps by its production's previews: that production, to link to. */
  previewOf: string | null;
  runtime: string;
  /** Why the switch stays off; empty when it can go on. */
  blockers: SleepBlocker[];
  state: {
    asleep: boolean;
    asleepSince: string | null;
    lastSleepAt: string | null;
    lastWakeAt: string | null;
    lastWakeMs: number | null;
    wakesToday: number;
    /** Wakes that failed in a row, the earliest the next may try, and why the last failed. */
    failures: number;
    nextWakeAt: string | null;
    lastError: string | null;
    waking: boolean;
  };
  /** A person's last request that reached the app, epoch ms. */
  lastRequestAt: number | null;
  /** Connections open to the app now; null when they cannot be counted here. */
  connections: number | null;
  /** When it would fall asleep if nobody comes, while it is on and awake. */
  sleepAt: number | null;
  /** Why it is awake now, for the expert. */
  wait: { reason: SleepWait; text: string } | null;
  /** What nginx said, after a change that had to reach it. */
  applied?: ApplyResult | null;
}

export async function sleepView(projectId: string): Promise<SleepView | null> {
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
  if (!project) return null;
  const { settings, row, previewOf } = await sleepSettingsOf(project);
  const now = Date.now();
  // Imported when needed: the task runner wakes apps through this module.
  const { projectHasRunningTask } = await import("@/services/tasks/runner");
  const [blockers, facts, day] = await Promise.all([
    sleepBlockersFor(project),
    sleepFacts(project, settings, {
      now,
      tables: project.status === "running" ? readConnectionTables() : null,
      taskRunning: projectHasRunningTask(projectId),
      lastWakeAt: row?.last_wake_at ?? null,
    }),
    today(now),
  ]);
  const verdict: SleepVerdict = sleepDecision(facts);
  return {
    settings,
    previewOf,
    runtime: project.runtime_type,
    blockers,
    state: {
      asleep: isAsleep(project),
      asleepSince: project.asleep_since,
      lastSleepAt: row?.last_sleep_at ?? null,
      lastWakeAt: row?.last_wake_at ?? null,
      lastWakeMs: row?.last_wake_ms ?? null,
      wakesToday: wakesToday({ day: row?.wakes_day ?? null, count: row?.wakes_count ?? 0 }, day),
      failures: row?.wake_failures ?? 0,
      nextWakeAt: row?.next_wake_at ?? null,
      lastError: row?.last_error ?? null,
      waking: isWaking(projectId),
    },
    lastRequestAt: facts.lastRequestAt,
    connections: project.status === "running" ? facts.connections : null,
    sleepAt: !verdict.sleep && verdict.reason === "recent" ? verdict.sleepAt : null,
    wait: verdict.sleep || verdict.reason === "off" || verdict.reason === "not-running" ? null : { reason: verdict.reason, text: SLEEP_WAIT_TEXT[verdict.reason] },
  };
}

/**
 * After the switch moved: nginx gets the wake, or loses it, now. Nothing to
 * do for a project without names, or where nginx is not set up.
 */
export async function applySleep(projectId: string): Promise<ApplyResult | null> {
  const db = await getDb();
  const named = await db.selectFrom("project_hosts").select("id").where("project_id", "=", projectId).executeTakeFirst();
  if (!named) return null;
  if (!canApply(await proxyProbe())) return null;
  return applyProxy();
}
