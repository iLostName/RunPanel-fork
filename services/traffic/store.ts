import type { Kysely, Selectable, Transaction } from "kysely";
import type { Database, TrafficSamplesTable } from "@/lib/db/schema";
import {
  TIER_DAY,
  TIER_HOUR,
  TRAFFIC_TIERS,
  emptyCounts,
  hllCount,
  hllDecode,
  hllEncode,
  mergeCounts,
  parseHistogram,
  purgeCutoffs,
  type CountsAt,
  type TrafficCounts,
} from "@/lib/traffic";
import type { ReadState } from "@/lib/traffic-files";

/**
 * The traffic tables. Every function takes the database it works on, so the
 * unit suite runs them on a store of its own, with its own clock: nothing
 * here opens the panel's.
 *
 * One writer: the collector, one tick at a time. A tick's counts, lists,
 * visitors, last request and file positions go in one transaction
 * (`writeTick`), so a panel that stops halfway leaves either all of a tick or
 * none of it — a line is never counted twice, and none is lost.
 */

type Db = Kysely<Database>;
type Tx = Transaction<Database>;

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A row's counts, whatever the driver returned for each column. */
export function countsOfRow(row: Pick<Selectable<TrafficSamplesTable>, "requests" | "pageviews" | "s2xx" | "s3xx" | "s4xx" | "s5xx" | "page_served" | "bots" | "bytes" | "latency">): TrafficCounts {
  return {
    requests: num(row.requests),
    pageviews: num(row.pageviews),
    s2xx: num(row.s2xx),
    s3xx: num(row.s3xx),
    s4xx: num(row.s4xx),
    s5xx: num(row.s5xx),
    pageServed: num(row.page_served),
    bots: num(row.bots),
    bytes: num(row.bytes),
    latency: parseHistogram(row.latency),
  };
}

function rowValues(counts: TrafficCounts) {
  return {
    requests: counts.requests,
    pageviews: counts.pageviews,
    s2xx: counts.s2xx,
    s3xx: counts.s3xx,
    s4xx: counts.s4xx,
    s5xx: counts.s5xx,
    page_served: counts.pageServed,
    bots: counts.bots,
    bytes: counts.bytes,
    latency: counts.latency.some((n) => n > 0) ? JSON.stringify(counts.latency) : null,
  };
}

// --- A tick ----------------------------------------------------------------------------

export interface SampleDelta {
  projectId: string;
  /** '' for the whole project. */
  hostname: string;
  tier: number;
  ts: number;
  counts: TrafficCounts;
}

/** A day's list, written whole: the collector keeps the counting in memory. */
export interface TopWrite {
  projectId: string;
  day: number;
  kind: "path" | "referrer";
  entries: { value: string; hits: number }[];
}

export interface SketchWrite {
  projectId: string;
  hostname: string;
  day: number;
  registers: Uint8Array;
}

export interface FileWrite {
  hostname: string;
  projectId: string;
  state: ReadState;
  readAt: number;
  lagBytes: number;
  lastError: string | null;
}

export interface TickBatch {
  now: number;
  samples: SampleDelta[];
  tops: TopWrite[];
  sketches: SketchWrite[];
  /** The newest visit seen per project, this tick. */
  lastRequests: Map<string, number>;
  files: FileWrite[];
}

async function addSample(trx: Tx, delta: SampleDelta): Promise<void> {
  const existing = await trx
    .selectFrom("traffic_samples")
    .selectAll()
    .where("project_id", "=", delta.projectId)
    .where("hostname", "=", delta.hostname)
    .where("tier", "=", delta.tier)
    .where("ts", "=", delta.ts)
    .executeTakeFirst();
  if (!existing) {
    await trx
      .insertInto("traffic_samples")
      .values({ project_id: delta.projectId, hostname: delta.hostname, tier: delta.tier, ts: delta.ts, ...rowValues(delta.counts), visitors: null })
      .execute();
    return;
  }
  const merged = mergeCounts(countsOfRow(existing), delta.counts);
  await trx
    .updateTable("traffic_samples")
    .set(rowValues(merged))
    .where("project_id", "=", delta.projectId)
    .where("hostname", "=", delta.hostname)
    .where("tier", "=", delta.tier)
    .where("ts", "=", delta.ts)
    .execute();
}

async function replaceTop(trx: Tx, top: TopWrite): Promise<void> {
  await trx
    .deleteFrom("traffic_top")
    .where("project_id", "=", top.projectId)
    .where("day", "=", top.day)
    .where("kind", "=", top.kind)
    .execute();
  const rows = top.entries.map((entry) => ({ project_id: top.projectId, day: top.day, kind: top.kind, value: entry.value, hits: entry.hits }));
  for (let i = 0; i < rows.length; i += 100) {
    await trx.insertInto("traffic_top").values(rows.slice(i, i + 100)).execute();
  }
}

async function saveSketch(trx: Tx, sketch: SketchWrite): Promise<void> {
  const registers = hllEncode(sketch.registers);
  await trx
    .insertInto("traffic_sketches")
    .values({ project_id: sketch.projectId, hostname: sketch.hostname, day: sketch.day, registers })
    .onConflict((oc) => oc.columns(["project_id", "hostname", "day"]).doUpdateSet({ registers }))
    .execute();
}

async function bumpLastRequest(trx: Tx, projectId: string, at: number, now: number): Promise<void> {
  const row = await trx.selectFrom("project_traffic").select("last_request_at").where("project_id", "=", projectId).executeTakeFirst();
  if (!row) {
    await trx.insertInto("project_traffic").values({ project_id: projectId, last_request_at: at, updated_at: now }).execute();
    return;
  }
  const previous = numOrNull(row.last_request_at);
  if (previous !== null && previous >= at) return;
  await trx.updateTable("project_traffic").set({ last_request_at: at, updated_at: now }).where("project_id", "=", projectId).execute();
}

async function saveFile(trx: Tx, file: FileWrite): Promise<void> {
  const values = {
    project_id: file.projectId,
    ino: file.state.ino,
    offset: file.state.offset,
    prev_ino: file.state.prevIno,
    prev_offset: file.state.prevOffset,
    started_at: file.state.head,
    prev_started_at: file.state.prevHead,
    read_at: file.readAt,
    lag_bytes: file.lagBytes,
    last_error: file.lastError ? file.lastError.slice(0, 500) : null,
  };
  await trx
    .insertInto("traffic_files")
    .values({ hostname: file.hostname, ...values })
    .onConflict((oc) => oc.column("hostname").doUpdateSet(values))
    .execute();
}

/**
 * Everything one tick read, in one transaction. A project deleted while the
 * tick ran is left out rather than failing the rest on its foreign key.
 */
export async function writeTick(db: Db, batch: TickBatch): Promise<void> {
  const ids = [
    ...new Set([
      ...batch.samples.map((s) => s.projectId),
      ...batch.tops.map((t) => t.projectId),
      ...batch.sketches.map((s) => s.projectId),
      ...batch.lastRequests.keys(),
      ...batch.files.map((f) => f.projectId),
    ]),
  ];
  if (ids.length === 0) return;
  await db.transaction().execute(async (trx) => {
    // Not the trash: what its old names still log is nobody's visits now.
    const alive = new Set(
      (await trx.selectFrom("projects").select("id").where("id", "in", ids).where("trashed_at", "is", null).execute()).map((row) => row.id)
    );
    for (const sample of batch.samples) if (alive.has(sample.projectId)) await addSample(trx, sample);
    for (const top of batch.tops) if (alive.has(top.projectId)) await replaceTop(trx, top);
    for (const sketch of batch.sketches) if (alive.has(sketch.projectId)) await saveSketch(trx, sketch);
    for (const [projectId, at] of batch.lastRequests) if (alive.has(projectId)) await bumpLastRequest(trx, projectId, at, batch.now);
    for (const file of batch.files) if (alive.has(file.projectId)) await saveFile(trx, file);
  });
}

// --- Chores ------------------------------------------------------------------------------

/**
 * Days that are over: each sketch becomes its day's `visitors`, and goes. A
 * day that already has a number keeps the larger of the two — a sketch begun
 * by a few late lines must not replace the whole day's count.
 */
export async function closeDays(db: Db, before: number): Promise<{ projectId: string; hostname: string; day: number }[]> {
  const sketches = await db.selectFrom("traffic_sketches").selectAll().where("day", "<", before).execute();
  if (sketches.length === 0) return [];
  const closed: { projectId: string; hostname: string; day: number }[] = [];
  await db.transaction().execute(async (trx) => {
    for (const sketch of sketches) {
      const day = Number(sketch.day);
      const count = hllCount(hllDecode(sketch.registers));
      const row = await trx
        .selectFrom("traffic_samples")
        .select("visitors")
        .where("project_id", "=", sketch.project_id)
        .where("hostname", "=", sketch.hostname)
        .where("tier", "=", TIER_DAY)
        .where("ts", "=", day)
        .executeTakeFirst();
      if (row) {
        const visitors = Math.max(numOrNull(row.visitors) ?? 0, count);
        await trx
          .updateTable("traffic_samples")
          .set({ visitors })
          .where("project_id", "=", sketch.project_id)
          .where("hostname", "=", sketch.hostname)
          .where("tier", "=", TIER_DAY)
          .where("ts", "=", day)
          .execute();
      } else {
        await trx
          .insertInto("traffic_samples")
          .values({ project_id: sketch.project_id, hostname: sketch.hostname, tier: TIER_DAY, ts: day, ...rowValues(emptyCounts()), visitors: count })
          .execute();
      }
      await trx
        .deleteFrom("traffic_sketches")
        .where("project_id", "=", sketch.project_id)
        .where("hostname", "=", sketch.hostname)
        .where("day", "=", sketch.day)
        .execute();
      closed.push({ projectId: sketch.project_id, hostname: sketch.hostname, day });
    }
  });
  return closed;
}

/** Each tier and the daily lists past their retention (`KEEP_MS`). Returns the rows removed. */
export async function purgeTraffic(db: Db, now: number): Promise<number> {
  const cutoffs = purgeCutoffs(now);
  let removed = 0;
  for (const tier of TRAFFIC_TIERS) {
    const result = await db.deleteFrom("traffic_samples").where("tier", "=", tier).where("ts", "<", cutoffs.tiers[tier]).executeTakeFirst();
    removed += Number(result.numDeletedRows ?? 0);
  }
  const top = await db.deleteFrom("traffic_top").where("day", "<", cutoffs.top).executeTakeFirst();
  removed += Number(top.numDeletedRows ?? 0);
  // A sketch is closed within a day of its end; one older than a week is a leftover.
  const sketches = await db.deleteFrom("traffic_sketches").where("day", "<", now - 7 * 86_400_000).executeTakeFirst();
  removed += Number(sketches.numDeletedRows ?? 0);
  return removed;
}

export async function forgetFile(db: Db, hostname: string): Promise<void> {
  await db.deleteFrom("traffic_files").where("hostname", "=", hostname).execute();
}

// --- What the collector reloads ------------------------------------------------------------

export interface StoredFile {
  hostname: string;
  projectId: string;
  state: ReadState;
  readAt: number | null;
  lagBytes: number;
  lastError: string | null;
}

export async function loadFiles(db: Db, projectId?: string): Promise<StoredFile[]> {
  let query = db.selectFrom("traffic_files").selectAll();
  if (projectId) query = query.where("project_id", "=", projectId);
  const rows = await query.orderBy("hostname").execute();
  return rows.map((row) => ({
    hostname: row.hostname,
    projectId: row.project_id,
    state: {
      ino: numOrNull(row.ino),
      head: numOrNull(row.started_at),
      offset: num(row.offset),
      prevIno: numOrNull(row.prev_ino),
      prevHead: numOrNull(row.prev_started_at),
      prevOffset: num(row.prev_offset),
    },
    readAt: numOrNull(row.read_at),
    lagBytes: num(row.lag_bytes),
    lastError: row.last_error,
  }));
}

export async function loadSketch(db: Db, projectId: string, hostname: string, day: number): Promise<Uint8Array | null> {
  const row = await db
    .selectFrom("traffic_sketches")
    .select("registers")
    .where("project_id", "=", projectId)
    .where("hostname", "=", hostname)
    .where("day", "=", day)
    .executeTakeFirst();
  return row ? hllDecode(row.registers) : null;
}

export async function loadTop(db: Db, projectId: string, day: number, kind: "path" | "referrer"): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom("traffic_top")
    .select(["value", "hits"])
    .where("project_id", "=", projectId)
    .where("day", "=", day)
    .where("kind", "=", kind)
    .execute();
  return new Map(rows.map((row) => [row.value, num(row.hits)]));
}

// --- What the pages read ---------------------------------------------------------------------

export interface SampleRow extends CountsAt {
  hostname: string;
  visitors: number | null;
}

/** The rows of a project's tier from `from` on: the project's own, or those of the project and of every name. */
export async function loadSamples(db: Db, projectId: string, tier: number, from: number, which: "project" | "all" = "project"): Promise<SampleRow[]> {
  let query = db
    .selectFrom("traffic_samples")
    .selectAll()
    .where("project_id", "=", projectId)
    .where("tier", "=", tier)
    .where("ts", ">=", from);
  if (which === "project") query = query.where("hostname", "=", "");
  const rows = await query.orderBy("ts").execute();
  return rows.map((row) => ({ ts: Number(row.ts), hostname: row.hostname, visitors: numOrNull(row.visitors), counts: countsOfRow(row) }));
}

/** The first instant a tier counted anything for the project: before it, nobody was counting. */
export async function firstSampleAt(db: Db, projectId: string, tier: number): Promise<number | null> {
  const row = await db
    .selectFrom("traffic_samples")
    .select((eb) => eb.fn.min("ts").as("ts"))
    .where("project_id", "=", projectId)
    .where("hostname", "=", "")
    .where("tier", "=", tier)
    .executeTakeFirst();
  return numOrNull(row?.ts);
}

/** The days still open, per name ('' the project): their visitors are counted from the sketch. */
export async function loadSketches(db: Db, projectId: string, fromDay: number): Promise<{ hostname: string; day: number; registers: Uint8Array }[]> {
  const rows = await db
    .selectFrom("traffic_sketches")
    .selectAll()
    .where("project_id", "=", projectId)
    .where("day", ">=", fromDay)
    .execute();
  return rows.map((row) => ({ hostname: row.hostname, day: Number(row.day), registers: hllDecode(row.registers) }));
}

/** A list over several days: the hits of each value added up, the most first. */
export async function loadTops(db: Db, projectId: string, fromDay: number, kind: "path" | "referrer", limit: number): Promise<{ value: string; hits: number }[]> {
  const rows = await db
    .selectFrom("traffic_top")
    .select(["value", (eb) => eb.fn.sum<number | string>("hits").as("hits")])
    .where("project_id", "=", projectId)
    .where("day", ">=", fromDay)
    .where("kind", "=", kind)
    .groupBy("value")
    .execute();
  return rows
    .map((row) => ({ value: row.value, hits: num(row.hits) }))
    .sort((a, b) => b.hits - a.hits || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
    .slice(0, limit);
}

export async function lastRequestAt(db: Db, projectId: string): Promise<number | null> {
  const row = await db.selectFrom("project_traffic").select("last_request_at").where("project_id", "=", projectId).executeTakeFirst();
  return numOrNull(row?.last_request_at);
}

/** Requests of each name since `since`, from the hourly rows: what the Domains page shows beside each name. */
export async function requestsByHost(db: Db, since: number): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom("traffic_samples")
    .select(["hostname", (eb) => eb.fn.sum<number | string>("requests").as("requests")])
    .where("tier", "=", TIER_HOUR)
    .where("ts", ">=", since)
    .where("hostname", "!=", "")
    .groupBy("hostname")
    .execute();
  return new Map(rows.map((row) => [row.hostname, num(row.requests)]));
}
