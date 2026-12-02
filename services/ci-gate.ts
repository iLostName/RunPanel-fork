import { getDb, nowIso, rowCount } from "@/lib/db";
import type { DeploymentsTable, ProjectsTable, TriggerType } from "@/lib/db/schema";
import { generateId } from "@/lib/utils";
import { environmentKindOf } from "@/lib/environments";
import { githubRequest, parseRepoSlug } from "@/lib/github";
import {
  CI_MAX_PAGES,
  CI_RECHECK_MS,
  CI_UNREADABLE_HINT,
  CI_UNREADABLE_LIMIT,
  ciSkipReason,
  decideCi,
  newCiState,
  parseCiSettings,
  parseCiState,
  rateLimitPause,
  summarizeChecks,
  supersededByPush,
  type ChecksInput,
  type CiOutcome,
  type CiState,
} from "@/lib/ci-gate";
import { githubTokenForProject } from "./github-accounts";
import { BuildLogFile } from "./build-logs";
import { projectEvents } from "./events";
import { enqueueDeploy, hasQueuedDeploy } from "./deploy-queue";
import { isPanelClosing } from "./project-lock";
import { notify } from "./notify";

/**
 * Waiting for a green CI before an automatic deploy, as stored and as run.
 *
 * A push with «Aspetta la CI» on becomes a deployment row in `waiting`
 * (`startCiWait`), and this file reads GitHub's checks on its commit until
 * the rules in `lib/ci-gate.ts` say what to do: run the deploy on that same
 * row, of that exact commit (`enqueueDeploy` with `deploymentId` and
 * `exactCommit`), or close it as `skipped` with the reason and a
 * notification.
 *
 * The reads happen on a timer (`startCiWaiter`, every fifteen seconds, each
 * row at most every twenty) and when a `check_suite` or `status` delivery
 * arrives for the commit (`spurCiWait`), which only makes the next read come
 * sooner: what GitHub's API answers is the only thing that decides. Every
 * read and every change of a row goes through one chain per project, so a
 * delivery and a tick never decide the same row twice.
 *
 * Nothing is lost on a restart: the rows are in the store, the waiter finds
 * them on its first tick, and a row whose CI was already green and was
 * waiting for the queue is queued again. A row the queue has taken is
 * `pending` or `building`, which the restart marks failed like any deploy —
 * never deployed twice.
 *
 * The decisions are automatic, so they are not in the activity log, like the
 * automatic deploys themselves.
 */

/** Fifteen seconds: each row is read at most every twenty, so a tick finds most of them not yet due. */
const TICK_MS = 15_000;
/** Long enough after boot for the store to be ready. */
const FIRST_TICK_DELAY_MS = 10_000;
/** A page of GitHub's answers, cached with its ETag: a 304 does not count against the hourly limit. */
const ETAG_CACHE_MAX = 500;
const REQUEST_TIMEOUT_MS = 15_000;

const globalRef = globalThis as typeof globalThis & {
  __runpanelCiTimer?: NodeJS.Timeout;
  __runpanelCiFirstTick?: NodeJS.Timeout;
  __runpanelCiChains?: Map<string, Promise<unknown>>;
  __runpanelCiForced?: Set<string>;
  __runpanelCiEtags?: Map<string, { etag: string; body: unknown }>;
};

/**
 * One chain per project: what is decided about its waiting rows is decided
 * one at a time, in the order it was asked. On `globalThis` for the reason the
 * deploy queue gives — the routes and the timer do not share module copies.
 */
function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
  const chains = (globalRef.__runpanelCiChains ??= new Map());
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

function etagCache(): Map<string, { etag: string; body: unknown }> {
  return (globalRef.__runpanelCiEtags ??= new Map());
}

/** Lines into the row's log, which the deploy that may follow on the same row appends to. */
function writeLog(deploymentId: string, lines: string[]): void {
  if (lines.length === 0) return;
  const file = new BuildLogFile(deploymentId);
  for (const line of lines) file.append(line);
  file.flush();
}

// --- starting a wait ---------------------------------------------------------------

export interface CiWaitRequest {
  project: ProjectsTable;
  trigger: TriggerType;
  commitSha: string;
  commitMessage: string | null;
  /** From the settings of the project, or of production for a preview. */
  timeoutMin: number;
  /** Lines that go first in the row's log: what got the push this far (the watched folders). */
  preface?: string[];
}

/**
 * A push that waits for its CI: a `waiting` row, read once at once. A row
 * still waiting for an older commit of the same project is closed as
 * superseded — only the newest push of a branch is worth deploying.
 */
export async function startCiWait(request: CiWaitRequest): Promise<string> {
  const { project, commitSha } = request;
  const id = await serial(project.id, async () => {
    const db = await getDb();
    const deploymentId = generateId();
    const now = new Date();
    await db
      .insertInto("deployments")
      .values({
        id: deploymentId,
        project_id: project.id,
        trigger_type: request.trigger,
        commit_sha: commitSha,
        commit_message: request.commitMessage,
        status: "waiting",
        started_at: now.toISOString(),
        finished_at: null,
        error_message: null,
        start_cmd: null,
        artifact_dir: null,
        ci_state: JSON.stringify(newCiState(now, request.timeoutMin)),
      })
      .execute();

    const older = await db
      .selectFrom("deployments")
      .select("id")
      .where("project_id", "=", project.id)
      .where("status", "=", "waiting")
      .where("id", "!=", deploymentId)
      .execute();
    if (older.length > 0) {
      await db
        .updateTable("deployments")
        .set({ status: "skipped", error_message: supersededByPush(commitSha), finished_at: nowIso() })
        .where("id", "in", older.map((row) => row.id))
        .where("status", "=", "waiting")
        .execute();
      for (const row of older) {
        writeLog(row.id, [`=== Saltato: ${supersededByPush(commitSha)} ===`]);
        projectEvents.emit(project.id, { type: "deploy:status", deploymentId: row.id, status: "skipped" });
      }
    }

    writeLog(deploymentId, [
      ...(request.preface ?? []),
      `=== In attesa della CI per ${commitSha.slice(0, 7)} ===`,
      `Il deploy parte quando i controlli di GitHub su questo commit sono tutti verdi, entro ${request.timeoutMin} minuti.`,
    ]);
    projectEvents.emit(project.id, { type: "deploy:status", deploymentId, status: "waiting" });
    return deploymentId;
  });

  // After the chain step above, never inside it: the read takes its own turn.
  void evaluateCiWait(id, { force: true });
  return id;
}

// --- reading GitHub --------------------------------------------------------------------

type Fetched = { ok: true; body: unknown } | { ok: false; status: number; pauseUntil: number | null };

async function getJson(path: string, token: string, now: number): Promise<Fetched> {
  const cache = etagCache();
  const known = cache.get(path);
  let res: Response;
  try {
    res = await githubRequest(path, token, {
      headers: known ? { "If-None-Match": known.etag } : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 0, pauseUntil: null };
  }
  if (res.status === 304 && known) return { ok: true, body: known.body };
  if (!res.ok) {
    const pauseUntil = rateLimitPause(
      res.status,
      {
        remaining: res.headers.get("x-ratelimit-remaining"),
        reset: res.headers.get("x-ratelimit-reset"),
        retryAfter: res.headers.get("retry-after"),
      },
      now
    );
    return { ok: false, status: res.status, pauseUntil };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: 0, pauseUntil: null };
  }
  const etag = res.headers.get("etag");
  if (etag) {
    if (cache.size >= ETAG_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(path, { etag, body });
  }
  return { ok: true, body };
}

type ChecksRead =
  | { kind: "ok"; input: ChecksInput }
  /** The token cannot read the CI of this repository, or there is no token. */
  | { kind: "refused" }
  /** GitHub's hourly limit: not before then. */
  | { kind: "paused"; until: number }
  /** GitHub did not answer: the next read tries again. */
  | { kind: "error" };

function failure(got: Extract<Fetched, { ok: false }>): ChecksRead {
  if (got.pauseUntil !== null) return { kind: "paused", until: got.pauseUntil };
  if (got.status === 401 || got.status === 403 || got.status === 404 || got.status === 422) return { kind: "refused" };
  return { kind: "error" };
}

function listOf(body: unknown, key: string): unknown[] {
  if (!body || typeof body !== "object") return [];
  const list = (body as Record<string, unknown>)[key];
  return Array.isArray(list) ? list : [];
}

/**
 * Check runs (up to three pages of a hundred), the combined status and the
 * check suites of one commit, through the project's own token.
 */
async function readChecks(project: ProjectsTable, sha: string, now: number): Promise<ChecksRead> {
  const slug = parseRepoSlug(project.source_url);
  if (!slug) return { kind: "refused" };
  const token = await githubTokenForProject(project);
  if (!token) return { kind: "refused" };
  const base = `/repos/${slug.full}/commits/${sha}`;

  const first = await getJson(`${base}/check-runs?per_page=100&filter=latest`, token, now);
  if (!first.ok) return failure(first);
  const checkRuns = [...listOf(first.body, "check_runs")];
  const total = Number((first.body as { total_count?: unknown } | null)?.total_count ?? 0);
  const pages = Math.min(Math.ceil((Number.isFinite(total) ? total : 0) / 100), CI_MAX_PAGES);
  for (let page = 2; page <= pages; page++) {
    const next = await getJson(`${base}/check-runs?per_page=100&filter=latest&page=${page}`, token, now);
    if (!next.ok) return failure(next);
    checkRuns.push(...listOf(next.body, "check_runs"));
  }

  const status = await getJson(`${base}/status?per_page=100`, token, now);
  if (!status.ok) return failure(status);
  const suites = await getJson(`${base}/check-suites?per_page=100`, token, now);
  if (!suites.ok) return failure(suites);

  return {
    kind: "ok",
    input: {
      checkRuns,
      statuses: listOf(status.body, "statuses"),
      suites: listOf(suites.body, "check_suites"),
      truncated: total > CI_MAX_PAGES * 100,
    },
  };
}

// --- deciding a row --------------------------------------------------------------------

interface RowContext {
  row: DeploymentsTable;
  project: ProjectsTable;
  /** Production, for a preview: whose settings and token count. */
  production: ProjectsTable | null;
  state: CiState;
  now: Date;
}

/** The state written back, only while the row is still waiting. */
async function saveState(ctx: RowContext): Promise<boolean> {
  const db = await getDb();
  const saved = await db
    .updateTable("deployments")
    .set({ ci_state: JSON.stringify(ctx.state) })
    .where("id", "=", ctx.row.id)
    .where("status", "=", "waiting")
    .executeTakeFirst();
  return rowCount(saved) > 0;
}

/** Hand the row to the deploy queue, as the deploy of its own commit. */
async function startDeploy(ctx: RowContext): Promise<void> {
  const { row, project } = ctx;
  // On the way out the queue refuses anything, and a follow-up already
  // remembered for the project is either this row or a deploy of the head,
  // which closes this row when it starts. The next tick asks again.
  if (isPanelClosing() || hasQueuedDeploy(project.id)) return;
  await enqueueDeploy(project.id, {
    mode: "deploy",
    trigger: row.trigger_type,
    commitSha: row.commit_sha,
    commitMessage: row.commit_message,
    deploymentId: row.id,
    exactCommit: row.commit_sha ?? undefined,
  });
}

/** The CI said yes, or there is none, or the wait was switched off: the deploy goes. */
async function go(ctx: RowContext, outcome: CiOutcome, line: string): Promise<void> {
  ctx.state = { ...ctx.state, outcome };
  if (!(await saveState(ctx))) return;
  writeLog(ctx.row.id, [line]);
  await startDeploy(ctx);
}

/**
 * Close the row as `skipped`. A red CI, one that never finished and a token
 * that cannot read it are problems somebody should hear about; a push
 * superseded or a wait cancelled by hand are not.
 */
async function close(ctx: RowContext, outcome: CiOutcome, reason: string): Promise<void> {
  const { row, project } = ctx;
  ctx.state = { ...ctx.state, outcome };
  const db = await getDb();
  const closed = await db
    .updateTable("deployments")
    .set({ status: "skipped", error_message: reason, finished_at: ctx.now.toISOString(), ci_state: JSON.stringify(ctx.state) })
    .where("id", "=", row.id)
    .where("status", "=", "waiting")
    .executeTakeFirst();
  if (rowCount(closed) === 0) return;

  writeLog(row.id, [`=== Saltato: ${reason} ===`]);
  projectEvents.emit(project.id, { type: "deploy:status", deploymentId: row.id, status: "skipped", message: reason });

  if (outcome !== "failed" && outcome !== "timeout" && outcome !== "unreadable") return;
  void notify({
    key: "deploy.finished",
    slug: project.slug,
    ok: false,
    trigger: row.trigger_type,
    commitSha: row.commit_sha,
    commitMessage: row.commit_message,
    durationMs: null,
    error: reason,
    ci: {
      outcome,
      failed: ctx.state.failed.map((check) => check.name),
      link: ctx.state.failed.find((check) => check.url)?.url ?? null,
    },
    // «Deploy comunque» on the notification is «Deploy comunque» on this row.
    projectId: project.id,
    deploymentId: row.id,
  });

  // A preview's commit status says how it went, as after a deploy.
  if (ctx.production && row.commit_sha) {
    const sha = row.commit_sha;
    void import("./previews").then((m) => m.previewDeployFinished(project, false, sha)).catch(() => undefined);
  }
}

async function evaluate(deploymentId: string, opts: { force?: boolean; now?: Date }): Promise<void> {
  const db = await getDb();
  const now = opts.now ?? new Date();
  const row = await db.selectFrom("deployments").selectAll().where("id", "=", deploymentId).executeTakeFirst();
  if (!row || row.status !== "waiting" || !row.commit_sha) return;
  const project = await db.selectFrom("projects").selectAll().where("id", "=", row.project_id).executeTakeFirst();
  if (!project) return;

  const preview = environmentKindOf(project) === "preview";
  const production =
    preview && project.environment_of
      ? ((await db.selectFrom("projects").selectAll().where("id", "=", project.environment_of).executeTakeFirst()) ?? null)
      : null;
  const settings = parseCiSettings((production ?? project).ci_settings);
  const state = parseCiState(row.ci_state) ?? newCiState(new Date(row.started_at), settings.timeoutMin);
  const ctx: RowContext = { row, project, production, state, now };
  const automatic = row.trigger_type !== "manual";

  // Gone into the trash while it waited (its waits are closed then too): no
  // deploy ever starts for it, whatever the CI says.
  if (project.trashed_at || production?.trashed_at) return close(ctx, "superseded", "Progetto nel cestino");

  // While it waited, the project may have changed under it. A preview is
  // always held at its pull request's head, which is the commit it waits for.
  // «Deploy adesso» was asked by a person, after those checks: it goes.
  if (!preview && state.outcome !== "now") {
    if (project.pinned_sha && project.pinned_sha !== row.commit_sha) {
      return close(ctx, "superseded", `Progetto fermato su ${project.pinned_sha.slice(0, 7)} durante l'attesa`);
    }
    if (automatic && !project.auto_deploy) return close(ctx, "superseded", "Auto-deploy spento durante l'attesa");
  }

  // Decided already — green, no CI, «Deploy adesso» — and waiting for the queue.
  if (state.outcome !== null) return startDeploy(ctx);

  if (automatic && !(settings.enabled && (!preview || settings.previews))) {
    return go(ctx, "gate-off", "Attesa della CI spenta nelle impostazioni: parte il deploy.");
  }

  const deadline = Date.parse(state.deadline);
  const pausedUntil = state.pausedUntil ? Date.parse(state.pausedUntil) : 0;
  if (pausedUntil > now.getTime() || (!opts.force && state.checkedAt && now.getTime() - Date.parse(state.checkedAt) < CI_RECHECK_MS)) {
    if (now.getTime() >= deadline) return close(ctx, "timeout", ciSkipReason("timeout", { timeoutMin: state.timeoutMin }));
    return;
  }

  const read = await readChecks(production ?? project, row.commit_sha, now.getTime());
  ctx.state = { ...ctx.state, checkedAt: now.toISOString() };

  if (read.kind === "paused") {
    ctx.state = { ...ctx.state, pausedUntil: new Date(read.until).toISOString() };
    if (now.getTime() >= deadline) return close(ctx, "timeout", ciSkipReason("timeout", { timeoutMin: state.timeoutMin }));
    await saveState(ctx);
    return;
  }
  if (read.kind === "refused") {
    const unreadable = ctx.state.unreadable + 1;
    ctx.state = { ...ctx.state, unreadable, pausedUntil: null };
    if (unreadable >= CI_UNREADABLE_LIMIT) return close(ctx, "unreadable", ciSkipReason("unreadable", {}));
    if (now.getTime() >= deadline) return close(ctx, "timeout", ciSkipReason("timeout", { timeoutMin: state.timeoutMin }));
    await saveState(ctx);
    return;
  }
  if (read.kind === "error") {
    if (now.getTime() >= deadline) return close(ctx, "timeout", ciSkipReason("timeout", { timeoutMin: state.timeoutMin }));
    await saveState(ctx);
    return;
  }

  const summary = summarizeChecks(read.input, settings.checks);
  const before = `${state.state}:${state.done}/${state.total}`;
  ctx.state = {
    ...ctx.state,
    unreadable: 0,
    pausedUntil: null,
    state: summary.state,
    done: summary.done,
    total: summary.total,
    failed: summary.failed,
    pending: summary.pending,
    checks: summary.checks,
  };

  const short = row.commit_sha.slice(0, 7);
  switch (decideCi({ summary: summary.state, now: now.getTime(), deadline, graceUntil: Date.parse(state.graceUntil) })) {
    case "deploy":
      return go(
        ctx,
        "deployed",
        `CI verde su ${short} (${summary.total === 1 ? "1 controllo" : `${summary.total} controlli`}): parte il deploy di questo commit.`
      );
    case "deploy-no-checks":
      return go(ctx, "no-checks", `Nessun controllo CI su ${short}: deploy senza attesa.`);
    case "skip-failed":
      return close(ctx, "failed", ciSkipReason("failed", { failed: summary.failed.map((check) => check.name) }));
    case "skip-timeout":
      return close(ctx, "timeout", ciSkipReason("timeout", { timeoutMin: state.timeoutMin }));
    case "wait":
      if (await saveState(ctx)) {
        // Only when something moved, so an open page re-reads on progress and not every twenty seconds.
        if (`${summary.state}:${summary.done}/${summary.total}` !== before) {
          projectEvents.emit(project.id, { type: "deploy:status", deploymentId: row.id, status: "waiting" });
        }
      }
      return;
  }
}

/**
 * Read a waiting row again and act on it. `force` skips the twenty seconds
 * between two reads: a delivery about the commit, or a new row. Forced reads
 * of the same row collapse into one while one is already queued, so a burst
 * of deliveries costs one read more, not one per delivery.
 */
export async function evaluateCiWait(deploymentId: string, opts: { force?: boolean; now?: Date } = {}): Promise<void> {
  try {
    const db = await getDb();
    const row = await db.selectFrom("deployments").select(["project_id", "status"]).where("id", "=", deploymentId).executeTakeFirst();
    if (!row || row.status !== "waiting") return;
    const forced = (globalRef.__runpanelCiForced ??= new Set());
    if (opts.force) {
      if (forced.has(deploymentId)) return;
      forced.add(deploymentId);
    }
    await serial(row.project_id, async () => {
      if (opts.force) forced.delete(deploymentId);
      await evaluate(deploymentId, opts);
    });
  } catch (err) {
    console.error(`[ci] Attesa della CI di ${deploymentId} non valutata:`, err);
  }
}

/**
 * A `check_suite` or `status` delivery for a commit: the rows of this
 * project — and of its previews, whose commits share the repository's hook —
 * that wait for it are read again now. How many there were, so the receiver
 * records only the deliveries that concerned a wait.
 */
export async function spurCiWait(project: Pick<ProjectsTable, "id">, sha: string): Promise<number> {
  const db = await getDb();
  const previews = await db
    .selectFrom("projects")
    .select("id")
    .where("environment_of", "=", project.id)
    .where("environment", "=", "preview")
    .where("trashed_at", "is", null)
    .execute();
  const rows = await db
    .selectFrom("deployments")
    .select("id")
    .where("project_id", "in", [project.id, ...previews.map((p) => p.id)])
    .where("status", "=", "waiting")
    .where("commit_sha", "=", sha)
    .execute();
  for (const row of rows) void evaluateCiWait(row.id, { force: true });
  return rows.length;
}

// --- the timer --------------------------------------------------------------------------

/**
 * Modelled on `startDeployPoller()`: a guard on `globalThis` so a dev-mode
 * reload does not leave two timers, `.unref()` so it never holds the process
 * open, and a tick that throws does not stop the timer.
 */
export function startCiWaiter(): void {
  if (globalRef.__runpanelCiTimer) return;
  globalRef.__runpanelCiTimer = setInterval(() => void ciTick(), TICK_MS);
  globalRef.__runpanelCiTimer.unref?.();
  globalRef.__runpanelCiFirstTick = setTimeout(() => void ciTick(), FIRST_TICK_DELAY_MS);
  globalRef.__runpanelCiFirstTick.unref?.();
}

/** Every waiting row, oldest first. Exported so a test can drive a tick. */
export async function ciTick(now = new Date()): Promise<number> {
  try {
    const db = await getDb();
    const rows = await db
      .selectFrom("deployments")
      .select("id")
      .where("status", "=", "waiting")
      .orderBy("started_at", "asc")
      .limit(200)
      .execute();
    for (const row of rows) await evaluateCiWait(row.id, { now });
    return rows.length;
  } catch (err) {
    console.error("[ci] Giro dell'attesa della CI fallito:", err);
    return 0;
  }
}

// --- by hand ------------------------------------------------------------------------------

/** The commit a branch points at now, or why it could not be read. */
export async function branchHead(project: ProjectsTable): Promise<{ sha: string } | { error: string }> {
  const slug = parseRepoSlug(project.source_url);
  if (!slug) return { error: "Il repository del progetto non è su GitHub: la CI non si può leggere." };
  const token = (await githubTokenForProject(project)) ?? "";
  const ref = project.source_branch.split("/").map(encodeURIComponent).join("/");
  try {
    const res = await githubRequest(`/repos/${slug.full}/git/ref/heads/${ref}`, token, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (res.status === 404) return { error: `Il branch ${project.source_branch} non c'è su GitHub, o il token non lo vede.` };
    if (!res.ok) return { error: `GitHub ha risposto ${res.status}: riprova tra poco.` };
    const body = (await res.json()) as { object?: { sha?: unknown } };
    const sha = typeof body.object?.sha === "string" ? body.object.sha.toLowerCase() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? { sha } : { error: "GitHub non ha dato il commit del branch." };
  } catch {
    return { error: "GitHub non risponde: riprova tra poco." };
  }
}

export type CiActionResult =
  | { ok: true; status: "pending" | "queued" | "skipped"; deploymentId: string }
  | { ok: false; status: number; error: string };

/**
 * «Deploy adesso» on a push waiting for its CI, «Deploy comunque» on the last
 * one skipped, and «Annulla».
 *
 * A deploy asked by hand goes even if the CI is red: it is the operator's
 * call. Not when the branch has moved on, though — the commit of the row is
 * no longer what the branch would deploy, and an ordinary deploy is.
 */
export async function ciAction(row: DeploymentsTable, action: "deploy-now" | "cancel"): Promise<CiActionResult> {
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", row.project_id).executeTakeFirst();
  if (!project) return { ok: false, status: 404, error: "Deploy non trovato" };

  if (action === "cancel") {
    if (row.status !== "waiting") return { ok: false, status: 409, error: "Questo push non è più in attesa della CI." };
    return serial(project.id, async () => {
      const fresh = await db.selectFrom("deployments").selectAll().where("id", "=", row.id).executeTakeFirst();
      if (!fresh || fresh.status !== "waiting") return { ok: false as const, status: 409, error: "Questo push non è più in attesa della CI." };
      const state = parseCiState(fresh.ci_state) ?? newCiState(new Date(fresh.started_at), parseCiSettings(project.ci_settings).timeoutMin);
      await close({ row: fresh, project, production: null, state, now: new Date() }, "cancelled", "Attesa della CI annullata");
      return { ok: true as const, status: "skipped" as const, deploymentId: fresh.id };
    });
  }

  if (!row.commit_sha) return { ok: false, status: 409, error: "Questo push non ha un commit da distribuire." };
  if (row.status !== "waiting") {
    const newest = await db
      .selectFrom("deployments")
      .select("id")
      .where("project_id", "=", project.id)
      .orderBy("started_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (row.status !== "skipped" || newest?.id !== row.id) {
      return { ok: false, status: 409, error: "Si può distribuire così solo un push in attesa o l'ultimo saltato: per gli altri usa «Scegli la versione»." };
    }
  }

  const preview = environmentKindOf(project) === "preview";
  if (!preview) {
    if (project.pinned_sha && project.pinned_sha !== row.commit_sha) {
      return { ok: false, status: 409, error: `Il progetto è fermo su ${project.pinned_sha.slice(0, 7)}: torna all'ultimo commit per distribuire i push.` };
    }
    if (!project.pinned_sha) {
      const head = await branchHead(project);
      if ("sha" in head && head.sha !== row.commit_sha) {
        return {
          ok: false,
          status: 409,
          error: `Il branch è andato avanti: ora è su ${head.sha.slice(0, 7)}. Fai un deploy normale per distribuire l'ultimo commit.`,
        };
      }
    }
  } else {
    const record = await db.selectFrom("project_previews").select("head_sha").where("project_id", "=", project.id).executeTakeFirst();
    if (record && record.head_sha !== row.commit_sha) {
      return { ok: false, status: 409, error: `La pull request è andata avanti: ora è su ${record.head_sha.slice(0, 7)}.` };
    }
  }

  const prepared = await serial(project.id, async () => {
    const fresh = await db.selectFrom("deployments").selectAll().where("id", "=", row.id).executeTakeFirst();
    if (!fresh || (fresh.status !== "waiting" && fresh.status !== "skipped")) return null;
    const settings = parseCiSettings(project.ci_settings);
    const state: CiState = {
      ...(parseCiState(fresh.ci_state) ?? newCiState(new Date(), settings.timeoutMin)),
      outcome: "now",
    };
    const reopened = await db
      .updateTable("deployments")
      .set({ status: "waiting", error_message: null, finished_at: null, ci_state: JSON.stringify(state) })
      .where("id", "=", fresh.id)
      .where("status", "=", fresh.status)
      .executeTakeFirst();
    if (rowCount(reopened) === 0) return null;
    writeLog(fresh.id, ["Deploy chiesto a mano, senza aspettare la CI."]);
    return { ...fresh, status: "waiting" as const, ci_state: JSON.stringify(state) };
  });
  if (!prepared) return { ok: false, status: 409, error: "Questo push è cambiato nel frattempo: ricarica la pagina." };

  if (isPanelClosing()) return { ok: true, status: "queued", deploymentId: prepared.id };
  const result = await enqueueDeploy(project.id, {
    mode: "deploy",
    trigger: prepared.trigger_type,
    commitSha: prepared.commit_sha,
    commitMessage: prepared.commit_message,
    deploymentId: prepared.id,
    exactCommit: prepared.commit_sha ?? undefined,
  });
  if (result.status === "started") return { ok: true, status: "pending", deploymentId: prepared.id };
  if (result.status === "stale") return { ok: false, status: 409, error: "Questo push è cambiato nel frattempo: ricarica la pagina." };
  if (result.status === "not-found") return { ok: false, status: 404, error: "Progetto non trovato" };
  // Queued behind what holds the project, or the panel closing: the waiter
  // asks again on its next tick, so the deploy is not lost either way.
  return { ok: true, status: "queued", deploymentId: prepared.id };
}

// --- whether the token can read the CI ----------------------------------------------------

export type CiAccess = { ok: true; repo: string } | { ok: false; reason: "no-repo" | "no-token" | "refused" | "unreachable"; message: string };

/**
 * For the settings: can the project's token read the checks and the commit
 * statuses of its repository? Asked on the branch, which the endpoints accept
 * as well as a commit.
 */
export async function probeCiAccess(project: ProjectsTable): Promise<CiAccess> {
  const slug = parseRepoSlug(project.source_url);
  if (!slug) return { ok: false, reason: "no-repo", message: "La CI si legge solo per un repository su GitHub." };
  const token = await githubTokenForProject(project);
  if (!token) return { ok: false, reason: "no-token", message: `Collega un account GitHub che veda ${slug.full}: la CI si legge con il suo token.` };
  const ref = encodeURIComponent(project.source_branch);
  for (const path of [`/repos/${slug.full}/commits/${ref}/check-runs?per_page=1`, `/repos/${slug.full}/commits/${ref}/status?per_page=1`]) {
    let res: Response;
    try {
      res = await githubRequest(path, token, { signal: AbortSignal.timeout(10_000) });
    } catch {
      return { ok: false, reason: "unreachable", message: "GitHub non risponde: non so se il token legge la CI." };
    }
    if (res.ok || res.status === 422) continue;
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      return { ok: false, reason: "unreachable", message: "GitHub ha raggiunto il limite di richieste: riprova più tardi." };
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { ok: false, reason: "refused", message: `Il token non legge la CI di ${slug.full}. ${CI_UNREADABLE_HINT}` };
    }
    return { ok: false, reason: "unreachable", message: `GitHub ha risposto ${res.status}: non so se il token legge la CI.` };
  }
  return { ok: true, repo: slug.full };
}
