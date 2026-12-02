import { getDb } from "@/lib/db";
import {
  TIER_DAY,
  TIER_HOUR,
  TRAFFIC_RANGE_SPECS,
  bucketStart,
  dayStart,
  errorRate,
  hllCount,
  humanRequests,
  percentile,
  seriesPoints,
  sumCounts,
  visitorsInWindow,
  type DayVisitors,
  type TrafficRange,
  type TrafficSettings,
} from "@/lib/traffic";
import { proxyProbe } from "@/services/proxy";
import { LOGS_DIR } from "@/services/proxy/render";
import { trafficReaderInfo } from "./collector";
import { loadTrafficSettings, panelOffset, trafficAvailability } from "./settings";
import { firstSampleAt, lastRequestAt, loadFiles, loadSamples, loadSketches, loadTops, requestsByHost, type SampleRow } from "./store";

/**
 * The traffic as the pages read it: a project's period, the Domains page's
 * switch and reader, and what an app that sleeps asks before it does.
 *
 * Nothing that leaves here names an address, a query or a whole referrer:
 * the store never had them.
 */

export type TrafficState = "on" | "off" | "no-hosts" | "unsupported";

export interface TrafficTotals {
  requests: number;
  pageviews: number;
  visitors: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  /** Server errors among the app's answers, 0–1; null with none. */
  errorRate: number | null;
  bots: number;
  bytes: number;
  pageServed: number;
  /** The app's response time, ms. */
  p50: number | null;
  p95: number | null;
}

export interface ProjectTrafficView {
  state: TrafficState;
  /** Why not on, in words: nginx's probe, or why the panel turned the statistics off. */
  reason: string | null;
  range: TrafficRange;
  from: number;
  to: number;
  step: number;
  lastRequestAt: number | null;
  totals: TrafficTotals;
  series: {
    t: number[];
    requests: (number | null)[];
    pageviews: (number | null)[];
    errors: (number | null)[];
    p50: (number | null)[];
    p95: (number | null)[];
  };
  hosts: { hostname: string; requests: number; pageviews: number; visitors: number; s4xx: number; s5xx: number; bots: number; bytes: number; pageServed: number }[];
  topPaths: { value: string; hits: number }[];
  topReferrers: { value: string; hits: number }[];
  reader: { lastReadAt: number | null; lagBytes: number; errors: { hostname: string; error: string }[] };
  /** Some of the names are behind Cloudflare: its cache answers part of the requests, which never reach nginx. */
  cloudflare: boolean;
}

const TOP_SHOWN = 10;

function totalsOf(rows: readonly SampleRow[], visitors: number): TrafficTotals {
  const sum = sumCounts(rows);
  return {
    requests: sum.requests,
    pageviews: sum.pageviews,
    visitors,
    s2xx: sum.s2xx,
    s3xx: sum.s3xx,
    s4xx: sum.s4xx,
    s5xx: sum.s5xx,
    errorRate: errorRate(sum),
    bots: sum.bots,
    bytes: sum.bytes,
    pageServed: sum.pageServed,
    p50: percentile(sum.latency, 0.5),
    p95: percentile(sum.latency, 0.95),
  };
}

/**
 * A project's traffic over one of the periods. `tzOffset` is the reader's
 * `getTimezoneOffset()`: the month's points are the reader's days. The days
 * the visitors are counted in are the panel's, as the status page's.
 */
export async function projectTrafficView(projectId: string, range: TrafficRange, tzOffset: number): Promise<ProjectTrafficView> {
  const db = await getDb();
  const now = Date.now();
  const spec = TRAFFIC_RANGE_SPECS[range];
  const from = now - spec.span;
  const [settings, found, names, offset] = await Promise.all([
    loadTrafficSettings(),
    proxyProbe(),
    db
      .selectFrom("project_hosts")
      .innerJoin("domains", "domains.id", "project_hosts.domain_id")
      .select(["project_hosts.hostname", "project_hosts.redirect_to", "domains.cloudflare"])
      .where("project_hosts.project_id", "=", projectId)
      .orderBy("project_hosts.hostname")
      .execute(),
    panelOffset(),
  ]);
  const served = names.filter((name) => !name.redirect_to);
  const availability = trafficAvailability(found);
  const state: TrafficState = !availability.supported ? "unsupported" : !settings.enabled ? "off" : served.length === 0 ? "no-hosts" : "on";

  const firstDay = dayStart(from, offset);
  const windowStart = bucketStart(from, spec.tier);
  const hourStart = bucketStart(from, TIER_HOUR);
  const [rows, since, dayRows, hourRows, sketches, topPaths, topReferrers, last, files] = await Promise.all([
    loadSamples(db, projectId, spec.tier, windowStart),
    firstSampleAt(db, projectId, spec.tier),
    loadSamples(db, projectId, TIER_DAY, firstDay, "all"),
    loadSamples(db, projectId, TIER_HOUR, Math.min(firstDay, hourStart), "all"),
    loadSketches(db, projectId, firstDay),
    loadTops(db, projectId, firstDay, "path", TOP_SHOWN),
    loadTops(db, projectId, firstDay, "referrer", TOP_SHOWN),
    lastRequestAt(db, projectId),
    loadFiles(db, projectId),
  ]);

  // A day's visitors: its number once it is over, its sketch counted now while it is open.
  const open = new Map(sketches.map((sketch) => [`${sketch.hostname}\u0000${sketch.day}`, hllCount(sketch.registers)]));
  const visitorsOf = (hostname: string): number => {
    const days: DayVisitors[] = dayRows
      .filter((row) => row.hostname === hostname)
      .map((row) => ({ day: row.ts, visitors: row.visitors ?? open.get(`${hostname}\u0000${row.ts}`) ?? 0, humans: humanRequests(row.counts) }));
    const inside = new Map<number, number>();
    for (const row of hourRows) {
      if (row.hostname !== hostname || row.ts < hourStart) continue;
      const day = dayStart(row.ts, offset);
      inside.set(day, (inside.get(day) ?? 0) + humanRequests(row.counts));
    }
    return visitorsInWindow(days, inside);
  };

  const points = seriesPoints(rows, { from, to: now, step: spec.step, since, offsetMinutes: tzOffset });
  const pick = (read: (counts: NonNullable<(typeof points.points)[number]>) => number | null) =>
    points.points.map((point) => (point ? read(point) : null));

  return {
    state,
    reason: state === "unsupported" ? availability.reason : state === "off" ? settings.problem : null,
    range,
    from: points.t[0] ?? windowStart,
    to: now,
    step: spec.step,
    lastRequestAt: last,
    totals: totalsOf(rows, visitorsOf("")),
    series: {
      t: points.t,
      requests: pick((p) => p.requests),
      pageviews: pick((p) => p.pageviews),
      errors: pick((p) => p.s5xx),
      p50: pick((p) => percentile(p.latency, 0.5)),
      p95: pick((p) => percentile(p.latency, 0.95)),
    },
    hosts: served.map((name) => {
      const sum = sumCounts(hourRows.filter((row) => row.hostname === name.hostname && row.ts >= hourStart));
      return {
        hostname: name.hostname,
        requests: sum.requests,
        pageviews: sum.pageviews,
        visitors: visitorsOf(name.hostname),
        s4xx: sum.s4xx,
        s5xx: sum.s5xx,
        bots: sum.bots,
        bytes: sum.bytes,
        pageServed: sum.pageServed,
      };
    }),
    topPaths,
    topReferrers,
    reader: {
      lastReadAt: files.reduce<number | null>((latest, file) => (file.readAt !== null && (latest === null || file.readAt > latest) ? file.readAt : latest), null),
      lagBytes: files.reduce((sum, file) => sum + file.lagBytes, 0),
      errors: files.filter((file) => file.lastError).map((file) => ({ hostname: file.hostname, error: file.lastError as string })),
    },
    cloudflare: served.some((name) => name.cloudflare === 1),
  };
}

export interface DomainsTrafficView {
  settings: TrafficSettings;
  /** Whether this server's nginx can write the logs, and why not. */
  supported: boolean;
  reason: string | null;
  /** Where the raw logs are, for the expert. */
  logsDir: string;
  reader: { running: boolean; intervalMs: number; lastTickAt: number | null; lastError: string | null };
  files: { hostname: string; readAt: number | null; lagBytes: number; error: string | null }[];
}

/** The Domains page's section: the switch, what nginx can do, and where the reader is in each name's log. */
export async function domainsTrafficView(): Promise<DomainsTrafficView> {
  const db = await getDb();
  const [settings, found, files] = await Promise.all([loadTrafficSettings(), proxyProbe(), loadFiles(db)]);
  const availability = trafficAvailability(found);
  return {
    settings,
    supported: availability.supported,
    reason: availability.reason,
    logsDir: LOGS_DIR,
    reader: trafficReaderInfo(),
    files: files.map((file) => ({ hostname: file.hostname, readAt: file.readAt, lagBytes: file.lagBytes, error: file.lastError })),
  };
}

/** Requests of each name over the last 24 hours, for the Domains page's list. */
export async function requestsLastDay(now = Date.now()): Promise<Map<string, number>> {
  return requestsByHost(await getDb(), bucketStart(now - TIER_DAY, TIER_HOUR));
}

export interface TrafficFreshness {
  /** A person's last request that reached the app: bots and the panel's own page left out. */
  lastRequestAt: number | null;
  /** The stalest of the project's logs: when the reader last looked at it. Null with no log read yet. */
  lastReadAt: number | null;
  /** Bytes of its logs still to read. */
  pendingBytes: number;
  /** How many of its names have a log the reader follows. */
  files: number;
}

/**
 * How far the traffic reader can be trusted about a project right now: the
 * question an app that sleeps asks before it does. With no log read, a stale
 * look or bytes still waiting, "nobody came" is not known.
 */
export async function trafficFreshness(projectId: string): Promise<TrafficFreshness> {
  const db = await getDb();
  const [last, files] = await Promise.all([lastRequestAt(db, projectId), loadFiles(db, projectId)]);
  const reads = files.map((file) => file.readAt);
  const lastReadAt = reads.length === 0 || reads.some((at) => at === null) ? null : Math.min(...(reads as number[]));
  return { lastRequestAt: last, lastReadAt, pendingBytes: files.reduce((sum, file) => sum + file.lagBytes, 0), files: files.length };
}
