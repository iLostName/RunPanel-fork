import crypto from "crypto";
import { getDb, nowIso, rowCount } from "@/lib/db";
import type { ErrorIssuesTable, ErrorSourcesTable } from "@/lib/db/schema";
import { generateId } from "@/lib/utils";
import { normalizeOrigin } from "@/lib/error-envelope";
import {
  DEFAULT_ERROR_SETTINGS,
  DEFAULT_RETENTION_DAYS,
  EVENTS_PER_ISSUE,
  ISSUES_PER_ENVIRONMENT,
  ISSUES_PER_PROJECT,
  PROJECT_EVENT_BYTES,
  eventsToTrim,
  hourOf,
  isBrowserKey,
  isDsnAddress,
  isIssueStatus,
  isRetentionDays,
  issuesToEvict,
  onEvent,
  retentionCutoff,
  type ErrorNotice,
  type ErrorSettings,
  type IssueStatus,
} from "@/lib/error-rules";

/**
 * The errors of the apps in the store: where each production project's app
 * sends them (`error_sources`), the errors (`error_issues`), the events kept
 * of each (`error_events`) and how many arrived each hour
 * (`error_issue_hours`). See migration 065 and `lib/error-rules.ts`.
 *
 * A staging copy or a preview has no source of its own: it reports to its
 * production's, under its own environment, and every function here takes
 * production's id.
 */

const globalRef = globalThis as typeof globalThis & {
  /** dsn_id → the source, or null for none, and when it was read. */
  __runpanelErrorSources?: Map<number, { row: ErrorSourcesTable | null; at: number }>;
  /** project → bytes of events stored, as last counted. */
  __runpanelErrorBytes?: Map<string, number>;
  /** project → the chain its writes go through one at a time. */
  __runpanelErrorWrites?: Map<string, Promise<unknown>>;
  __runpanelErrorsPrunedAt?: number;
  /** project → when its own room was last made, ms. */
  __runpanelErrorRoomAt?: Map<string, number>;
};

const SOURCE_CACHE_MS = 30_000;
const sourceCache = () => (globalRef.__runpanelErrorSources ??= new Map());
const byteCounts = () => (globalRef.__runpanelErrorBytes ??= new Map());
const writeChains = () => (globalRef.__runpanelErrorWrites ??= new Map());
const roomAt = () => (globalRef.__runpanelErrorRoomAt ??= new Map());

// --- The source ------------------------------------------------------------------------------

export { DEFAULT_ERROR_SETTINGS, type ErrorSettings };

export function parseOrigins(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.map(normalizeOrigin).filter((o): o is string => o !== null) : [];
  } catch {
    return [];
  }
}

/** A row's settings, never its key or its number. */
export function settingsOf(row: ErrorSourcesTable | null | undefined): ErrorSettings {
  if (!row) return { ...DEFAULT_ERROR_SETTINGS, origins: [] };
  return {
    enabled: row.enabled === 1,
    injectEnv: row.inject_env === 1,
    browserKey: isBrowserKey(row.browser_key) ? row.browser_key : null,
    dsnAddress: isDsnAddress(row.dsn_address) ? row.dsn_address : "auto",
    tunnel: row.tunnel === 1,
    origins: parseOrigins(row.origins),
    notifyAllEnvs: row.notify_all_envs === 1,
    retentionDays: isRetentionDays(row.retention_days) ? row.retention_days : DEFAULT_RETENTION_DAYS,
  };
}

export async function readSource(projectId: string): Promise<ErrorSourcesTable | null> {
  const db = await getDb();
  return (await db.selectFrom("error_sources").selectAll().where("project_id", "=", projectId).executeTakeFirst()) ?? null;
}

/** Forget what was read by number: a key replaced, the collection switched, a project gone. */
export function forgetSources(): void {
  sourceCache().clear();
}

/** The source an SDK names by its DSN's number, read at most every 30 seconds. */
export async function sourceForDsn(dsnId: number, now = Date.now()): Promise<ErrorSourcesTable | null> {
  const cache = sourceCache();
  const hit = cache.get(dsnId);
  if (hit && now - hit.at < SOURCE_CACHE_MS) return hit.row;
  const db = await getDb();
  const found = await db
    .selectFrom("error_sources")
    .innerJoin("projects", "projects.id", "error_sources.project_id")
    .selectAll("error_sources")
    .select("projects.trashed_at")
    .where("error_sources.dsn_id", "=", dsnId)
    .executeTakeFirst();
  // A project in the trash (lib/trash.ts) collects nothing: its SDKs get the
  // answer of a collection switched off, and stop.
  const row: ErrorSourcesTable | null = found
    ? (({ trashed_at, ...source }) => (trashed_at ? { ...source, enabled: 0 } : source))(found)
    : null;
  cache.delete(dsnId);
  cache.set(dsnId, { row, at: now });
  // Numbers anyone can make up: the map stays small.
  if (cache.size > 2000) cache.delete(cache.keys().next().value as number);
  return row;
}

/** Whether a key is the source's, compared in constant time. */
export function keyMatches(row: ErrorSourcesTable, key: string): boolean {
  const a = Buffer.from(row.public_key, "utf8");
  const b = Buffer.from(key, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function newKey(): string {
  return crypto.randomBytes(16).toString("hex");
}

async function freeDsnId(): Promise<number> {
  const db = await getDb();
  for (let tries = 0; tries < 50; tries++) {
    const candidate = crypto.randomInt(100_000, 1_000_000);
    const taken = await db.selectFrom("error_sources").select("project_id").where("dsn_id", "=", candidate).executeTakeFirst();
    if (!taken) return candidate;
  }
  throw new Error("Nessun numero libero per il DSN");
}

/** The project's source, made with a fresh number and key the first time. */
export async function ensureSource(projectId: string): Promise<ErrorSourcesTable> {
  const existing = await readSource(projectId);
  if (existing) return existing;
  const db = await getDb();
  const now = nowIso();
  const row: ErrorSourcesTable = {
    project_id: projectId,
    dsn_id: await freeDsnId(),
    public_key: newKey(),
    enabled: 0,
    inject_env: 0,
    browser_key: null,
    dsn_address: "auto",
    tunnel: 0,
    origins: "[]",
    notify_all_envs: 0,
    retention_days: DEFAULT_RETENTION_DAYS,
    created_at: now,
    updated_at: now,
  };
  await db.insertInto("error_sources").values(row).onConflict((oc) => oc.column("project_id").doNothing()).execute();
  return (await readSource(projectId)) ?? row;
}

/** Save what changed; the row is made first when there is none. */
export async function saveSettings(projectId: string, change: Partial<ErrorSettings>): Promise<ErrorSourcesTable> {
  await ensureSource(projectId);
  const db = await getDb();
  await db
    .updateTable("error_sources")
    .set({
      ...(change.enabled !== undefined ? { enabled: change.enabled ? 1 : 0 } : {}),
      ...(change.injectEnv !== undefined ? { inject_env: change.injectEnv ? 1 : 0 } : {}),
      ...(change.browserKey !== undefined ? { browser_key: change.browserKey } : {}),
      ...(change.dsnAddress !== undefined ? { dsn_address: change.dsnAddress } : {}),
      ...(change.tunnel !== undefined ? { tunnel: change.tunnel ? 1 : 0 } : {}),
      ...(change.origins !== undefined ? { origins: JSON.stringify(change.origins) } : {}),
      ...(change.notifyAllEnvs !== undefined ? { notify_all_envs: change.notifyAllEnvs ? 1 : 0 } : {}),
      ...(change.retentionDays !== undefined ? { retention_days: change.retentionDays } : {}),
      updated_at: nowIso(),
    })
    .where("project_id", "=", projectId)
    .execute();
  forgetSources();
  return (await readSource(projectId))!;
}

/** A new key: the old one stops at once. */
export async function rotateKey(projectId: string): Promise<ErrorSourcesTable> {
  await ensureSource(projectId);
  const db = await getDb();
  await db.updateTable("error_sources").set({ public_key: newKey(), updated_at: nowIso() }).where("project_id", "=", projectId).execute();
  forgetSources();
  return (await readSource(projectId))!;
}

/** Every error of the project — or of one of its environments — with its events and hours. The settings stay. */
export async function clearErrors(projectId: string, environment: string | null = null): Promise<number> {
  const db = await getDb();
  let query = db.deleteFrom("error_issues").where("project_id", "=", projectId);
  if (environment) query = query.where("environment", "=", environment);
  const res = await query.executeTakeFirst();
  byteCounts().delete(projectId);
  return rowCount(res);
}

/** One error, with its events and hours. */
export async function deleteIssue(projectId: string, issueId: string): Promise<boolean> {
  const db = await getDb();
  const res = await db.deleteFrom("error_issues").where("id", "=", issueId).where("project_id", "=", projectId).executeTakeFirst();
  byteCounts().delete(projectId);
  return rowCount(res) > 0;
}

/** A button of the tab on one error: its new state. */
export async function triageIssue(
  projectId: string,
  issueId: string,
  change: { status: IssueStatus; resolvedAt: number | null; resolvedBy: string | null; resolveOnDeploy: boolean }
): Promise<boolean> {
  const db = await getDb();
  const res = await db
    .updateTable("error_issues")
    .set({
      status: change.status,
      resolved_at: change.resolvedAt,
      resolved_by: change.resolvedBy,
      resolve_on_deploy: change.resolveOnDeploy ? 1 : 0,
    })
    .where("id", "=", issueId)
    .where("project_id", "=", projectId)
    .executeTakeFirst();
  return rowCount(res) > 0;
}

/**
 * The projects whose names carry the tunnel of the errors: a production with
 * the collection and the tunnel on, and its staging and previews, which
 * report to it. For nginx's blocks (services/proxy).
 */
export async function tunnelProjects(): Promise<Set<string>> {
  const db = await getDb();
  const sources = await db.selectFrom("error_sources").select("project_id").where("enabled", "=", 1).where("tunnel", "=", 1).execute();
  if (sources.length === 0) return new Set();
  const owners = sources.map((s) => s.project_id);
  const rows = await db
    .selectFrom("projects")
    .select("id")
    .where((eb) => eb.or([eb("id", "in", owners), eb("environment_of", "in", owners)]))
    // In the trash a project has no names in nginx, so no tunnel either.
    .where("trashed_at", "is", null)
    .execute();
  return new Set(rows.map((row) => row.id));
}

/** What a project's configuration backup carries: the settings, never the key or the number. */
export async function exportedErrorSettings(projectId: string): Promise<ErrorSettings | null> {
  const row = await readSource(projectId);
  return row ? settingsOf(row) : null;
}

/** An archive's settings put back. A project with no row gets one, with a key of its own. */
export async function restoreErrorSettings(projectId: string, settings: ErrorSettings): Promise<void> {
  await saveSettings(projectId, settings);
}

/**
 * What a move to another server carries of the collection (services/project-move):
 * the settings, the key and the DSN's number, so the SDKs already pointed at
 * the project's own names keep sending. The number stays when nobody here has
 * it, and is new otherwise: the DSN the app receives (`SENTRY_DSN`) is written
 * again at its first start here. The errors themselves stay behind.
 */
export async function exportedErrorSource(projectId: string): Promise<{ settings: ErrorSettings; dsnId: number; publicKey: string } | null> {
  const row = await readSource(projectId);
  return row ? { settings: settingsOf(row), dsnId: row.dsn_id, publicKey: row.public_key } : null;
}

export async function adoptErrorSource(projectId: string, moved: { settings: ErrorSettings; dsnId: number; publicKey: string }): Promise<{ newNumber: boolean }> {
  const db = await getDb();
  const taken = await db.selectFrom("error_sources").select("project_id").where("dsn_id", "=", moved.dsnId).executeTakeFirst();
  const keep = !taken && Number.isSafeInteger(moved.dsnId) && moved.dsnId >= 100_000 && moved.dsnId < 1_000_000;
  const key = typeof moved.publicKey === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(moved.publicKey) ? moved.publicKey : newKey();
  const now = nowIso();
  await db.deleteFrom("error_sources").where("project_id", "=", projectId).execute();
  await db
    .insertInto("error_sources")
    .values({
      project_id: projectId,
      dsn_id: keep ? moved.dsnId : await freeDsnId(),
      public_key: key,
      enabled: 0,
      inject_env: 0,
      browser_key: null,
      dsn_address: "auto",
      tunnel: 0,
      origins: "[]",
      notify_all_envs: 0,
      retention_days: DEFAULT_RETENTION_DAYS,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await saveSettings(projectId, moved.settings);
  return { newNumber: !keep };
}

// --- Writing an event -------------------------------------------------------------------------

export interface IncomingEvent {
  eventId: string;
  receivedAt: number;
  occurredAt: number;
  release: string | null;
  environment: string;
  level: string;
  /** Cleaned (lib/error-scrub.ts), as JSON. */
  payload: string;
  bytes: number;
  /** sha256 of the grouping key, 32 hex. */
  fingerprint: string;
  title: string;
  culprit: string | null;
  platform: string | null;
}

export type RecordOutcome =
  /** Kept, with its event. */
  | "stored"
  /** Counted on its error, the event itself not kept: the project's events are full. */
  | "counted"
  /** Sent before: nothing changed. */
  | "duplicate"
  /** A new error with no room for it: dropped. */
  | "dropped";

export interface RecordResult {
  outcome: RecordOutcome;
  issue: Pick<ErrorIssuesTable, "id" | "title" | "culprit" | "environment" | "level" | "status"> | null;
  notify: ErrorNotice | null;
}

/** One write at a time per project: two first events of one error must not make two rows. */
function serialized<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const chains = writeChains();
  const previous = chains.get(projectId) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => undefined);
  chains.set(projectId, tail);
  void tail.then(() => {
    if (chains.get(projectId) === tail) chains.delete(projectId);
  });
  return next;
}

/** Bytes of events the project keeps, counted once and then kept up to date here. */
async function storedBytes(projectId: string): Promise<number> {
  const counts = byteCounts();
  const known = counts.get(projectId);
  if (known !== undefined) return known;
  const db = await getDb();
  const row = await db
    .selectFrom("error_events")
    .select((eb) => eb.fn.sum<number | string | null>("bytes").as("n"))
    .where("project_id", "=", projectId)
    .executeTakeFirst();
  const total = Number(row?.n ?? 0);
  counts.set(projectId, total);
  return total;
}

function addBytes(projectId: string, delta: number): void {
  const counts = byteCounts();
  const known = counts.get(projectId);
  if (known !== undefined) counts.set(projectId, Math.max(0, known + delta));
}

/**
 * The project a production's environment names: production itself, its
 * staging, or the preview of a pull request. For «Risolvi al prossimo
 * deploy», which waits for a deploy of that one.
 */
export async function projectOfEnvironment(productionId: string, environment: string): Promise<string> {
  const db = await getDb();
  if (environment === "staging") {
    const staging = await db
      .selectFrom("projects")
      .select("id")
      .where("environment_of", "=", productionId)
      .where("environment", "=", "staging")
      // A staging in the trash deploys nothing: the error waits on production.
      .where("trashed_at", "is", null)
      .executeTakeFirst();
    return staging?.id ?? productionId;
  }
  const preview = /^preview-(\d+)$/.exec(environment);
  if (preview) {
    const row = await db
      .selectFrom("project_previews")
      .select("project_id")
      .where("production_id", "=", productionId)
      .where("pr_number", "=", Number(preview[1]))
      .executeTakeFirst();
    return row?.project_id ?? productionId;
  }
  return productionId;
}

/** Whether a deploy that worked finished after `since`. */
async function deployedSince(projectId: string, since: number): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .selectFrom("deployments")
    .select("id")
    .where("project_id", "=", projectId)
    .where("status", "in", ["running", "superseded"])
    .where("finished_at", ">", new Date(since).toISOString())
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** Room for one more error in an environment: the resolved and ignored least recently seen give way. */
async function makeRoomForIssue(projectId: string, environment: string): Promise<boolean> {
  const db = await getDb();
  const count = async (env: string | null) => {
    let q = db.selectFrom("error_issues").select((eb) => eb.fn.countAll<number | string>().as("n")).where("project_id", "=", projectId);
    if (env !== null) q = q.where("environment", "=", env);
    return Number((await q.executeTakeFirst())?.n ?? 0);
  };
  const inEnv = await count(environment);
  const inProject = await count(null);
  const room = Math.max(inEnv - ISSUES_PER_ENVIRONMENT + 1, inProject - ISSUES_PER_PROJECT + 1, 0);
  if (room === 0) return true;
  const candidates = await db
    .selectFrom("error_issues")
    .select(["id", "status", "last_seen"])
    .where("project_id", "=", projectId)
    .where("status", "in", ["resolved", "ignored"])
    .$if(inEnv >= ISSUES_PER_ENVIRONMENT, (q) => q.where("environment", "=", environment))
    .orderBy("last_seen", "asc")
    .limit(room)
    .execute();
  const evict = issuesToEvict(
    candidates.map((c) => ({ id: c.id, status: c.status, lastSeen: Number(c.last_seen) })),
    room
  );
  if (evict.length < room) return false;
  await db.deleteFrom("error_issues").where("id", "in", evict).execute();
  byteCounts().delete(projectId);
  return true;
}

/**
 * Make room in a project's events: the events of its resolved and ignored
 * errors go first, the oldest first. At most once a minute per project.
 * Whatever is still over, the new events are counted but not kept.
 */
async function makeRoomForEvents(projectId: string, now: number): Promise<boolean> {
  if ((await storedBytes(projectId)) <= PROJECT_EVENT_BYTES) return true;
  const last = roomAt().get(projectId) ?? 0;
  if (now - last < 60_000) return false;
  roomAt().set(projectId, now);
  const db = await getDb();
  let total = await storedBytes(projectId);
  for (let round = 0; round < 20 && total > PROJECT_EVENT_BYTES; round++) {
    const batch = await db
      .selectFrom("error_events")
      .innerJoin("error_issues", "error_issues.id", "error_events.issue_id")
      .select(["error_events.id", "error_events.bytes"])
      .where("error_events.project_id", "=", projectId)
      .where("error_issues.status", "in", ["resolved", "ignored"])
      .orderBy("error_events.received_at", "asc")
      .limit(200)
      .execute();
    if (batch.length === 0) break;
    await db.deleteFrom("error_events").where("id", "in", batch.map((b) => b.id)).execute();
    total -= batch.reduce((n, b) => n + Number(b.bytes), 0);
  }
  byteCounts().set(projectId, Math.max(0, total));
  return total <= PROJECT_EVENT_BYTES;
}

/**
 * Write one event: its error (made, or counted), the event itself, its hour.
 * One transaction, and one write at a time per project. The notification is
 * the caller's, after.
 */
export async function recordEvent(source: Pick<ErrorSourcesTable, "project_id" | "notify_all_envs">, event: IncomingEvent): Promise<RecordResult> {
  const projectId = source.project_id;
  return serialized(projectId, async () => {
    const db = await getDb();
    const seen = await db
      .selectFrom("error_events")
      .select("id")
      .where("project_id", "=", projectId)
      .where("event_id", "=", event.eventId)
      .executeTakeFirst();
    if (seen) return { outcome: "duplicate", issue: null, notify: null } satisfies RecordResult;

    const existing = await db
      .selectFrom("error_issues")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("environment", "=", event.environment)
      .where("fingerprint", "=", event.fingerprint)
      .executeTakeFirst();

    if (!existing && !(await makeRoomForIssue(projectId, event.environment))) {
      return { outcome: "dropped", issue: null, notify: null } satisfies RecordResult;
    }

    const state = existing
      ? {
          status: (isIssueStatus(existing.status) ? existing.status : "open") as IssueStatus,
          resolvedAt: existing.resolved_at === null ? null : Number(existing.resolved_at),
          resolveOnDeploy: existing.resolve_on_deploy === 1,
        }
      : null;
    const deployed =
      state?.status === "resolved" && state.resolveOnDeploy && state.resolvedAt !== null
        ? await deployedSince(await projectOfEnvironment(projectId, event.environment), state.resolvedAt)
        : false;
    const verdict = onEvent(state, {
      level: event.level,
      environment: event.environment,
      notifyAllEnvs: source.notify_all_envs === 1,
      deployedSinceResolved: deployed,
    });

    const keep = await makeRoomForEvents(projectId, event.receivedAt);
    const issueId = existing?.id ?? generateId();
    const hour = hourOf(event.receivedAt);

    await db.transaction().execute(async (trx) => {
      if (existing) {
        await trx
          .updateTable("error_issues")
          .set((eb) => ({
            event_count: eb("event_count", "+", 1),
            last_seen: Math.max(Number(existing.last_seen), event.receivedAt),
            last_release: event.release ?? existing.last_release,
            level: event.level,
            title: event.title,
            culprit: event.culprit,
            platform: event.platform ?? existing.platform,
            status: verdict.status,
            ...(verdict.reopened ? { resolved_at: null, resolved_by: null, resolve_on_deploy: 0 } : {}),
          }))
          .where("id", "=", existing.id)
          .execute();
      } else {
        await trx
          .insertInto("error_issues")
          .values({
            id: issueId,
            project_id: projectId,
            environment: event.environment,
            fingerprint: event.fingerprint,
            status: verdict.status,
            level: event.level,
            title: event.title,
            culprit: event.culprit,
            platform: event.platform,
            first_seen: event.receivedAt,
            last_seen: event.receivedAt,
            event_count: 1,
            first_release: event.release,
            last_release: event.release,
            resolved_at: null,
            resolved_by: null,
            resolve_on_deploy: 0,
          })
          .execute();
      }
      if (keep) {
        await trx
          .insertInto("error_events")
          .values({
            id: generateId(),
            event_id: event.eventId,
            issue_id: issueId,
            project_id: projectId,
            received_at: event.receivedAt,
            occurred_at: event.occurredAt,
            release: event.release,
            environment: event.environment,
            level: event.level,
            payload: event.payload,
            bytes: event.bytes,
          })
          .onConflict((oc) => oc.columns(["project_id", "event_id"]).doNothing())
          .execute();
      }
      await trx
        .insertInto("error_issue_hours")
        .values({ issue_id: issueId, hour, count: 1 })
        .onConflict((oc) => oc.columns(["issue_id", "hour"]).doUpdateSet((eb) => ({ count: eb("error_issue_hours.count", "+", 1) })))
        .execute();
    });

    if (keep) {
      addBytes(projectId, event.bytes);
      if ((existing?.event_count ?? 0) + 1 > EVENTS_PER_ISSUE + 1) await trimIssueEvents(projectId, issueId);
    }

    return {
      outcome: keep ? "stored" : "counted",
      issue: { id: issueId, title: event.title, culprit: event.culprit, environment: event.environment, level: event.level, status: verdict.status },
      notify: verdict.notify,
    } satisfies RecordResult;
  });
}

/** An error keeps its first event and its newest 50. */
async function trimIssueEvents(projectId: string, issueId: string): Promise<void> {
  const db = await getDb();
  const rows = await db.selectFrom("error_events").select(["id", "received_at", "bytes"]).where("issue_id", "=", issueId).execute();
  const drop = eventsToTrim(rows.map((r) => ({ id: r.id, receivedAt: Number(r.received_at) })));
  if (drop.length === 0) return;
  await db.deleteFrom("error_events").where("id", "in", drop).execute();
  const freed = rows.filter((r) => drop.includes(r.id)).reduce((n, r) => n + Number(r.bytes), 0);
  addBytes(projectId, -freed);
}

// --- Housekeeping -------------------------------------------------------------------------------

/**
 * What the conservation and the limits leave: per project, the events and
 * hours past its retention, the errors not seen since, and its events back
 * under 50 MB, resolved and ignored ones first. From the write path at most
 * once an hour, and from the store's housekeeping every six (services/docker/gc.ts).
 */
export async function pruneErrors(now = Date.now()): Promise<{ events: number; issues: number }> {
  const db = await getDb();
  const sources = await db.selectFrom("error_sources").select(["project_id", "retention_days"]).execute();
  let events = 0;
  let issues = 0;
  for (const source of sources) {
    const cutoff = retentionCutoff(now, source.retention_days);
    events += rowCount(
      await db.deleteFrom("error_events").where("project_id", "=", source.project_id).where("received_at", "<", cutoff).executeTakeFirst()
    );
    issues += rowCount(
      await db.deleteFrom("error_issues").where("project_id", "=", source.project_id).where("last_seen", "<", cutoff).executeTakeFirst()
    );
    await db
      .deleteFrom("error_issue_hours")
      .where("hour", "<", cutoff)
      .where("issue_id", "in", db.selectFrom("error_issues").select("id").where("project_id", "=", source.project_id))
      .execute();
    byteCounts().delete(source.project_id);
    roomAt().delete(source.project_id);
    await makeRoomForEvents(source.project_id, now);
  }
  globalRef.__runpanelErrorsPrunedAt = now;
  return { events, issues };
}

/** The write path's turn of `pruneErrors`, at most once an hour. Never throws. */
export async function pruneErrorsSoon(now = Date.now()): Promise<void> {
  const last = globalRef.__runpanelErrorsPrunedAt ?? 0;
  if (now - last < 3_600_000) return;
  globalRef.__runpanelErrorsPrunedAt = now;
  try {
    await pruneErrors(now);
  } catch (err) {
    console.error("[errors] Pulizia degli errori non riuscita:", err instanceof Error ? err.message : err);
  }
}
