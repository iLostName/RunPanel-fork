import { getDb } from "@/lib/db";
import type { Selectable } from "kysely";
import type { ErrorIssuesTable, ProjectsTable } from "@/lib/db/schema";

type IssueDbRow = Selectable<ErrorIssuesTable>;
import { buildDsn } from "@/lib/error-envelope";
import {
  TO_WATCH,
  appOrigin,
  browserOrigin,
  hourBars,
  isIssueStatus,
  last24hStart,
  type IssueStatus,
} from "@/lib/error-rules";
import { environmentKindOf } from "@/lib/environments";
import { panelBaseUrl } from "@/lib/panel-url";
import { connectionOrigin } from "@/lib/service-env";
import { parseContractJson } from "@/lib/deploy-contract";
import { projectWorkDir } from "@/services/project-releases";
import { loadSnapshot, resolveFor } from "@/services/project-env";
import { ingestStats } from "./ingest";
import { appAddresses, environmentOfProject, panelPort, suggestedBrowserKey } from "./env";
import { readSource, settingsOf, type ErrorSettings } from "./store";

/**
 * What the «Errori» tab and the API read: the settings, the counts, a page of
 * errors and one error in detail. A staging copy or a preview reads its
 * production's errors, filtered on its own environment.
 */

type ProjectKey = Pick<ProjectsTable, "id" | "slug" | "name" | "environment_of" | "environment" | "runtime_type" | "builder_config">;

/** The production whose errors these are. */
export function errorsOwner(project: Pick<ProjectsTable, "id" | "environment_of">): string {
  return project.environment_of ?? project.id;
}

/** The environment a project's tab is filtered on: null for production, which sees them all. */
export async function environmentFilter(project: Pick<ProjectsTable, "id" | "environment_of" | "environment">): Promise<string | null> {
  return environmentKindOf(project) === null ? null : environmentOfProject(project);
}

export interface IssueRow {
  id: string;
  /** The grouping's fingerprint, for the expert view. */
  fingerprint: string;
  environment: string;
  status: IssueStatus;
  level: string;
  title: string;
  culprit: string | null;
  platform: string | null;
  firstSeen: string;
  lastSeen: string;
  eventCount: number;
  last24h: number;
  /** The last 24 hours, oldest first. */
  bars: number[];
  firstRelease: string | null;
  lastRelease: string | null;
  /** The deploy of the last release, when the panel knows it. */
  release: ReleaseRef | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolveOnDeploy: boolean;
}

export interface ReleaseRef {
  /** The commit cut to 7, or the release as it is. */
  short: string;
  deploymentId: string | null;
  projectId: string | null;
}

const iso = (ms: number | string | null) => (ms === null ? null : new Date(Number(ms)).toISOString());

function toRow(row: IssueDbRow, bars: number[], release: ReleaseRef | null): IssueRow {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    environment: row.environment,
    status: isIssueStatus(row.status) ? row.status : "open",
    level: row.level,
    title: row.title,
    culprit: row.culprit,
    platform: row.platform,
    firstSeen: iso(row.first_seen)!,
    lastSeen: iso(row.last_seen)!,
    eventCount: row.event_count,
    last24h: bars.reduce((n, b) => n + b, 0),
    bars,
    firstRelease: row.first_release,
    lastRelease: row.last_release,
    release,
    resolvedAt: iso(row.resolved_at),
    resolvedBy: row.resolved_by,
    resolveOnDeploy: row.resolve_on_deploy === 1,
  };
}

async function familyIds(productionId: string): Promise<string[]> {
  const db = await getDb();
  // Without a copy in the trash: a link to its deploys would only say «nel cestino».
  const rows = await db
    .selectFrom("projects")
    .select("id")
    .where((eb) => eb.or([eb("id", "=", productionId), eb("environment_of", "=", productionId)]))
    .where("trashed_at", "is", null)
    .execute();
  return rows.map((r) => r.id);
}

/** Releases → the deploys that put them online, in the project's family. */
async function releaseRefs(productionId: string, releases: readonly (string | null)[]): Promise<Map<string, ReleaseRef>> {
  const wanted = [...new Set(releases.filter((r): r is string => typeof r === "string" && r.length > 0))];
  const out = new Map<string, ReleaseRef>();
  for (const release of wanted) {
    out.set(release, { short: /^[0-9a-f]{40}$/i.test(release) ? release.slice(0, 7) : release.slice(0, 40), deploymentId: null, projectId: null });
  }
  if (wanted.length === 0) return out;
  const db = await getDb();
  const rows = await db
    .selectFrom("deployments")
    .select(["id", "project_id", "commit_sha", "started_at"])
    .where("project_id", "in", await familyIds(productionId))
    .where((eb) => eb.or([eb("commit_sha", "in", wanted), eb("id", "in", wanted)]))
    .where("status", "in", ["running", "superseded", "failed"])
    .orderBy("started_at", "asc")
    .execute();
  for (const row of rows) {
    const key = row.commit_sha && out.has(row.commit_sha) ? row.commit_sha : row.id;
    const ref = out.get(key);
    if (ref && !ref.deploymentId) {
      ref.deploymentId = row.id;
      ref.projectId = row.project_id;
    }
  }
  return out;
}

async function barsFor(issueIds: readonly string[], now: number): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (issueIds.length === 0) return out;
  const db = await getDb();
  const rows = await db
    .selectFrom("error_issue_hours")
    .select(["issue_id", "hour", "count"])
    .where("issue_id", "in", [...issueIds])
    .where("hour", ">=", last24hStart(now))
    .execute();
  const byIssue = new Map<string, { hour: number; count: number }[]>();
  for (const row of rows) {
    const list = byIssue.get(row.issue_id) ?? [];
    list.push({ hour: Number(row.hour), count: row.count });
    byIssue.set(row.issue_id, list);
  }
  for (const id of issueIds) out.set(id, hourBars(byIssue.get(id) ?? [], now));
  return out;
}

export type StatusFilter = "watch" | "resolved" | "ignored" | "all";
export type SortOrder = "last" | "frequent" | "new";

export interface ListQuery {
  status: StatusFilter;
  environment: string | null;
  q: string | null;
  sort: SortOrder;
  /** The cursor the previous page ended on. */
  before: string | null;
  limit: number;
}

export function readListQuery(search: URLSearchParams): ListQuery {
  const status = search.get("status");
  const sort = search.get("sort");
  const environment = search.get("environment")?.trim() || null;
  const q = search.get("q")?.trim().slice(0, 200) || null;
  const limit = Number(search.get("limit") ?? 50);
  return {
    status: status === "resolved" || status === "ignored" || status === "all" ? status : "watch",
    environment: environment ? environment.slice(0, 64) : null,
    q,
    sort: sort === "frequent" || sort === "new" ? sort : "last",
    before: search.get("before")?.slice(0, 120) || null,
    limit: Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50,
  };
}

const SORT_COLUMN = { last: "last_seen", frequent: "event_count", new: "first_seen" } as const;

/** A page of errors, and the cursor of the next one. */
export async function listIssues(productionId: string, query: ListQuery, now = Date.now()): Promise<{ issues: IssueRow[]; next: string | null }> {
  const db = await getDb();
  const column = SORT_COLUMN[query.sort];
  let q = db.selectFrom("error_issues").selectAll().where("project_id", "=", productionId);
  if (query.status === "watch") q = q.where("status", "in", [...TO_WATCH]);
  else if (query.status !== "all") q = q.where("status", "=", query.status);
  if (query.environment) q = q.where("environment", "=", query.environment);
  if (query.q) {
    // Lower case on both sides: Postgres' LIKE minds the case, SQLite's does
    // not. A `%` or `_` typed in the box widens the search, which is harmless.
    const like = `%${query.q.toLowerCase()}%`;
    q = q.where((eb) =>
      eb.or([eb(eb.fn<string>("lower", [eb.ref("title")]), "like", like), eb(eb.fn<string>("lower", [eb.ref("culprit")]), "like", like)])
    );
  }
  if (query.before) {
    const [value, id] = query.before.split("|");
    const n = Number(value);
    if (Number.isFinite(n) && id) q = q.where((eb) => eb.or([eb(column, "<", n), eb.and([eb(column, "=", n), eb("id", "<", id)])]));
  }
  const rows = await q.orderBy(column, "desc").orderBy("id", "desc").limit(query.limit + 1).execute();
  const page = rows.slice(0, query.limit);
  const [bars, releases] = await Promise.all([
    barsFor(page.map((r) => r.id), now),
    releaseRefs(productionId, page.map((r) => r.last_release)),
  ]);
  const issues = page.map((row) => toRow(row, bars.get(row.id) ?? hourBars([], now), row.last_release ? (releases.get(row.last_release) ?? null) : null));
  const last = page[page.length - 1];
  const next = rows.length > query.limit && last ? `${Number(last[column])}|${last.id}` : null;
  return { issues, next };
}

/** How many errors in each state, for the filters and the tab's count. */
export async function issueCounts(productionId: string, environment: string | null): Promise<Record<IssueStatus, number>> {
  const db = await getDb();
  let q = db
    .selectFrom("error_issues")
    .select((eb) => ["status", eb.fn.countAll<number | string>().as("n")])
    .where("project_id", "=", productionId);
  if (environment) q = q.where("environment", "=", environment);
  const rows = await q.groupBy("status").execute();
  const out: Record<IssueStatus, number> = { open: 0, resolved: 0, ignored: 0, regressed: 0 };
  for (const row of rows) if (isIssueStatus(row.status)) out[row.status] = Number(row.n);
  return out;
}

/** What `GET /api/projects/{id}` says of a project's errors, like `notes`. */
export async function errorsSummary(project: Pick<ProjectsTable, "id" | "environment_of" | "environment">): Promise<{ enabled: boolean; open: number; regressed: number }> {
  const productionId = errorsOwner(project);
  const source = await readSource(productionId);
  if (!source) return { enabled: false, open: 0, regressed: 0 };
  const counts = await issueCounts(productionId, await environmentFilter(project));
  return { enabled: source.enabled === 1, open: counts.open, regressed: counts.regressed };
}

export interface DsnView {
  /** The number and the key, for the expert view. */
  id: number;
  key: string;
  /** What the app is handed now, from where it runs; null when that address does not exist. */
  app: string | null;
  /** For the browser: the public HTTPS address, or with the tunnel any. */
  browser: string | null;
  /** Both addresses, to switch when the app cannot reach one. */
  public: string | null;
  internal: string;
}

export interface ErrorsView {
  projectId: string;
  environment: string | null;
  canManage: boolean;
  canTriage: boolean;
  settings: ErrorSettings;
  /** Only for whoever manages the project. */
  dsn: DsnView | null;
  suggestedBrowserKey: string | null;
  /** The panel's address a browser can use: public and over HTTPS. */
  httpsAddress: boolean;
  warnings: {
    /** `SENTRY_DSN` is the project's own: the app keeps using that. */
    ownDsn: boolean;
    dropped: number;
    refusedOrigin: number;
    lastRefusedOrigin: string | null;
    /** On, handed over, deployed since, and still nothing came. */
    silentSinceDeploy: boolean;
  };
  counts: Record<IssueStatus, number>;
  environments: string[];
  /** Whether anything ever arrived. */
  anyEvent: boolean;
  issues: IssueRow[];
  next: string | null;
}

/** The tab's whole answer. */
export async function errorsView(
  project: ProjectKey,
  opts: { canManage: boolean; canTriage: boolean; query: ListQuery; request?: Request }
): Promise<ErrorsView> {
  const productionId = errorsOwner(project);
  const environment = await environmentFilter(project);
  const source = await readSource(productionId);
  const settings = settingsOf(source);
  const query = { ...opts.query, environment: environment ?? opts.query.environment };
  const db = await getDb();

  const origin = connectionOrigin(project.runtime_type, parseContractJson(project.builder_config).docker.network);
  const [counts, list, envRows, snap] = await Promise.all([
    issueCounts(productionId, query.environment),
    listIssues(productionId, query),
    db.selectFrom("error_issues").select("environment").distinct().where("project_id", "=", productionId).execute(),
    loadSnapshot(project.id),
  ]);
  const anyEvent = envRows.length > 0;
  // Set by the project, a group or what it inherits: whichever, it wins over the panel's.
  const ownDsn = resolveFor(snap, origin).vars.some((v) => v.key === "SENTRY_DSN" && v.source.kind !== "panel");

  let dsn: DsnView | null = null;
  let httpsAddress = false;
  if (opts.canManage && source) {
    const addresses = await appAddresses();
    // For the screen, the address the browser is using now is a fair guess
    // when none is configured; the app itself is only ever given a configured one.
    const shown = addresses.public ?? (opts.request ? ((await panelBaseUrl(opts.request))?.origin ?? null) : null);
    httpsAddress = Boolean(addresses.public?.startsWith("https://"));
    const key = source.public_key;
    const id = String(source.dsn_id);
    const app = appOrigin(settings.dsnAddress, addresses, origin);
    const browser = browserOrigin(addresses, settings.tunnel);
    dsn = {
      id: source.dsn_id,
      key,
      app: app ? buildDsn(app, key, id) : null,
      browser: browser ? buildDsn(browser, key, id) : null,
      public: shown ? buildDsn(shown, key, id) : null,
      internal: buildDsn(appOrigin("internal", { public: null, port: panelPort() }, origin) as string, key, id),
    };
  }

  let silentSinceDeploy = false;
  if (source && settings.enabled && settings.injectEnv && !anyEvent) {
    const deployed = await db
      .selectFrom("deployments")
      .select("id")
      .where("project_id", "=", project.id)
      .where("status", "in", ["running", "superseded"])
      .where("finished_at", ">", source.updated_at)
      .limit(1)
      .executeTakeFirst();
    silentSinceDeploy = deployed !== undefined;
  }

  const stats = ingestStats(productionId);
  return {
    projectId: productionId,
    environment,
    canManage: opts.canManage,
    canTriage: opts.canTriage,
    settings,
    dsn,
    suggestedBrowserKey: opts.canManage ? suggestedBrowserKey(projectWorkDir(project.slug)) : null,
    httpsAddress,
    warnings: {
      ownDsn,
      dropped: stats.dropped,
      refusedOrigin: stats.refusedOrigin,
      lastRefusedOrigin: opts.canManage ? stats.lastRefusedOrigin : null,
      silentSinceDeploy,
    },
    counts,
    environments: envRows.map((r) => r.environment).sort(),
    anyEvent,
    issues: list.issues,
    next: list.next,
  };
}

// --- One error -----------------------------------------------------------------------------------

export interface EventRef {
  id: string;
  eventId: string;
  receivedAt: string;
  occurredAt: string;
  release: string | null;
  environment: string;
  level: string;
  bytes: number;
}

export interface IssueDetail {
  issue: IssueRow;
  /** The event shown: the newest, or the one asked for. Null when none is kept. */
  event: (EventRef & { payload: Record<string, unknown> }) | null;
  /** Every event kept, newest first. */
  events: EventRef[];
  /** «Comparso con il deploy abc1234». */
  firstDeploy: ReleaseRef | null;
}

export async function readIssue(productionId: string, issueId: string): Promise<IssueDbRow | null> {
  const db = await getDb();
  return (await db.selectFrom("error_issues").selectAll().where("id", "=", issueId).where("project_id", "=", productionId).executeTakeFirst()) ?? null;
}

function parsePayload(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function issueDetail(productionId: string, issueId: string, eventRowId: string | null, now = Date.now()): Promise<IssueDetail | null> {
  const row = await readIssue(productionId, issueId);
  if (!row) return null;
  const db = await getDb();
  const events = await db
    .selectFrom("error_events")
    .select(["id", "event_id", "received_at", "occurred_at", "release", "environment", "level", "bytes"])
    .where("issue_id", "=", issueId)
    .orderBy("received_at", "desc")
    .orderBy("id", "desc")
    .execute();
  const refs: EventRef[] = events.map((e) => ({
    id: e.id,
    eventId: e.event_id,
    receivedAt: iso(e.received_at)!,
    occurredAt: iso(e.occurred_at)!,
    release: e.release,
    environment: e.environment,
    level: e.level,
    bytes: e.bytes,
  }));
  const chosen = (eventRowId ? refs.find((e) => e.id === eventRowId || e.eventId === eventRowId) : null) ?? refs[0] ?? null;
  const payload = chosen
    ? await db.selectFrom("error_events").select("payload").where("id", "=", chosen.id).executeTakeFirst()
    : undefined;
  const [bars, releases] = await Promise.all([barsFor([row.id], now), releaseRefs(productionId, [row.first_release, row.last_release])]);
  return {
    issue: toRow(row, bars.get(row.id) ?? hourBars([], now), row.last_release ? (releases.get(row.last_release) ?? null) : null),
    event: chosen && payload ? { ...chosen, payload: parsePayload(payload.payload) } : null,
    events: refs,
    firstDeploy: row.first_release ? (releases.get(row.first_release) ?? null) : null,
  };
}

/** One kept event as JSON, already cleaned: «Scarica JSON». */
export async function eventPayload(productionId: string, issueId: string, eventRowId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("error_events")
    .select("payload")
    .where("issue_id", "=", issueId)
    .where("project_id", "=", productionId)
    .where((eb) => eb.or([eb("id", "=", eventRowId), eb("event_id", "=", eventRowId)]))
    .executeTakeFirst();
  return row?.payload ?? null;
}
