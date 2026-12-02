import type { Kysely } from "kysely";
import { getDb } from "@/lib/db";
import type { Database } from "@/lib/db/schema";
import { TIER_MINUTE, TIER_QUARTER, TIER_RAW } from "@/lib/metrics-math";
import { TIER_DAY, TIER_HOUR, bucketStart, dayStart, hllCount, hllDecode, humanRequests, visitorsInWindow } from "@/lib/traffic";
import { weightedAverage } from "@/lib/uptime-math";
import { generateId } from "@/lib/utils";
import {
  ALARM_EVENTS,
  WEEK_MS,
  WEEKLY_EVENT,
  WEEKLY_MAX_CHARS,
  countAlarms,
  countCronOutages,
  outagesIn,
  tallyBackups,
  tallyDeploys,
  weeklyMessage,
  type DeployTally,
  type DiskFact,
  type Markup,
  type SecurityFact,
  type TrafficFact,
  type UptimeFact,
  type WeekFacts,
  type WeeklyLevel,
} from "@/lib/weekly-summary";
import { securitySummary } from "@/services/host-security/report";
import { diskUsage } from "@/services/host-metrics";
import { readSamples } from "@/services/metrics/store";
import { panelTimeZone } from "@/services/tasks/store";
import { panelOffset } from "@/services/traffic/settings";
import { getChannel, recordDelivery, type ChannelRecord } from "./channels";
import { deliver } from "./deliver";
import { deliveryFor } from "./index";
import { bold, clamp, escapeHtml, html, type Html } from "./messages";
import type { Delivery, SendResult } from "./transports";
import { claimDueSummaries } from "./weekly-claim";

/**
 * The weekly summary: once a week, on every channel that asked for it, how the
 * week went. The decisions and the words are `lib/weekly-summary.ts`; this is
 * where the numbers are read, and the timer that sends them.
 *
 * The timer has the shape of the others (`services/tasks/scheduler.ts`): a
 * minute's interval behind a guard on `globalThis`, `.unref()`, and a tick
 * that catches everything and never stops the interval. An occurrence is
 * claimed before anything is done about it — `weekly_next_at` moved forward
 * by a conditional UPDATE (`weekly-claim.ts`) — so it is sent once whoever
 * ticks, and a claimed one is sent or written down as failed on the channel's
 * row, never kept for a second try that could land twice.
 *
 * The week is read once per tick and shared by every channel due in it: one
 * read per source — the uptime samples once per app that has them — a few
 * hundred rows each on a busy server, once a week.
 *
 * It is not an event of the catalogue and never passes through `notify`: no
 * cooldown, no burst, no notification centre. It goes straight to the
 * channels that asked for it, which are where it belongs.
 */

const TICK_MS = 60_000;
/** After boot: the store open, and the Monitor's first readings written. */
const FIRST_TICK_DELAY_MS = 45_000;

const globalRef = globalThis as typeof globalThis & {
  __runpanelWeeklyTimer?: NodeJS.Timeout;
  __runpanelWeeklyFirstTick?: NodeJS.Timeout;
  __runpanelWeeklyBusy?: boolean;
};

type Db = Kysely<Database>;

const iso = (ms: number) => new Date(ms).toISOString();

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- The week's numbers ------------------------------------------------------------------------

/** Deploys that finished in the week, and the ones it left running or that were never deploys. */
async function deployTally(db: Db, from: number, to: number): Promise<DeployTally> {
  const fromIso = iso(from);
  const toIso = iso(to);
  const rows = await db
    .selectFrom("deployments")
    .innerJoin("projects", "projects.id", "deployments.project_id")
    .select(["deployments.status", "deployments.finished_at", "projects.name"])
    .where((eb) =>
      eb.or([
        eb("deployments.finished_at", ">=", fromIso),
        eb.and([eb("deployments.finished_at", "is", null), eb("deployments.started_at", ">=", fromIso)]),
      ])
    )
    .where("deployments.started_at", "<", toIso)
    .execute();
  return tallyDeploys(
    rows.filter((row) => !row.finished_at || row.finished_at < toIso).map((row) => ({ status: row.status, project: row.name }))
  );
}

async function backupTally(db: Db, from: number, to: number) {
  const rows = await db
    .selectFrom("backup_runs")
    .select(["status", "policy_name", "archive_bytes"])
    .where("started_at", ">=", iso(from))
    .where("started_at", "<", iso(to))
    .where("status", "in", ["success", "partial", "failed"])
    .execute();
  return tallyBackups(
    rows.map((row) => ({ status: row.status, policy: row.policy_name, bytes: row.archive_bytes === null ? null : Number(row.archive_bytes) }))
  );
}

/** The week's alarms and crons gone quiet, as the notification centre filed them (30 days kept). */
async function centreRows(db: Db, from: number, to: number) {
  const rows = await db
    .selectFrom("notifications")
    .select(["event", "level", "title", "repeats"])
    .where("created_at", ">=", iso(from))
    .where("created_at", "<", iso(to))
    .where("level", "in", ["warn", "danger"])
    .where("event", "in", [...ALARM_EVENTS, "heartbeat.down"])
    .execute();
  return rows.map((row) => ({ event: row.event, level: row.level, title: row.title, repeats: Number(row.repeats) || 0 }));
}

/**
 * Each app the uptime check asked in the week: its share of answered checks,
 * from the samples (`readSamples`, the coarsest tier first), and its
 * incidents cut to the week. An app asleep is not asked and has no incident
 * open (services/uptime/checker.ts), so its hours asleep are no outage.
 */
async function uptimeFacts(db: Db, from: number, to: number): Promise<UptimeFact[]> {
  const subjects = await db
    .selectFrom("metric_samples")
    .select("subject_id")
    .distinct()
    .where("scope", "=", "uptime")
    .where("ts", ">=", from)
    .where("ts", "<=", to)
    .execute();
  if (subjects.length === 0) return [];
  const ids = subjects.map((row) => row.subject_id);
  const [projects, incidents] = await Promise.all([
    // A project put in the trash during the week drops out of the summary, as from every list.
    db.selectFrom("projects").select(["id", "name"]).where("id", "in", ids).where("trashed_at", "is", null).execute(),
    db
      .selectFrom("uptime_incidents")
      .select(["project_id", "started_at", "ended_at"])
      .where("project_id", "in", ids)
      .where("started_at", "<", iso(to))
      .where((eb) => eb.or([eb("ended_at", "is", null), eb("ended_at", ">", iso(from))]))
      .execute(),
  ]);

  const facts: UptimeFact[] = [];
  for (const project of projects) {
    const samples = await readSamples("uptime", project.id, from, to, [TIER_QUARTER, TIER_MINUTE, TIER_RAW]);
    const average = weightedAverage(samples, "up");
    if (average.value === null) continue;
    const own = incidents
      .filter((row) => row.project_id === project.id)
      .map((row) => ({ startedAt: Date.parse(row.started_at), endedAt: row.ended_at ? Date.parse(row.ended_at) : null }));
    facts.push({ name: project.name, ratio: average.value, checks: average.n, ...outagesIn(own, from, to) });
  }
  return facts;
}

/**
 * The first and the last reading of the week of the panel's disk, by the
 * Monitor (migration 033), and what is free on it now as `df` says it — the
 * same disk the Monitor reads (`diskUsage`, cached for half a minute): the
 * readings keep only what is used.
 */
async function diskFacts(db: Db, from: number, to: number): Promise<DiskFact | null> {
  const readings = () =>
    db
      .selectFrom("metric_samples")
      .select(["ts", "disk", "disk_pct"])
      .where("scope", "=", "host")
      .where("subject_id", "=", "host")
      .where("disk", "is not", null)
      .where("disk_pct", ">", 0)
      .where("ts", ">=", from)
      .where("ts", "<=", to);
  const [first, last, now] = await Promise.all([
    readings().orderBy("ts", "asc").limit(1).executeTakeFirst(),
    readings().orderBy("ts", "desc").limit(1).executeTakeFirst(),
    diskUsage().catch(() => null),
  ]);
  if (!first || !last) return null;
  const used = Number(last.disk);
  const percent = Number(last.disk_pct);
  if (!(used > 0) || !(percent > 0)) return null;
  return {
    usedBytes: used,
    totalBytes: used / (percent / 100),
    freeBytes: now && now.total > 0 && Number.isFinite(now.free) && now.free >= 0 ? now.free : null,
    growthBytes: used - Number(first.disk),
    spanMs: Number(last.ts) - Number(first.ts),
  };
}

/**
 * Requests of the week by the hour, the week before for the comparison, and
 * the visitors day by day as the Traffic tab counts them (`visitorsInWindow`).
 * Null when nothing was counted.
 */
async function trafficFacts(db: Db, from: number, to: number): Promise<TrafficFact | null> {
  const offset = await panelOffset();
  const weekStart = bucketStart(from, TIER_HOUR);
  const previousStart = bucketStart(from - WEEK_MS, TIER_HOUR);
  const firstDay = dayStart(from, offset);
  const [hours, days, sketches, earliest, projects] = await Promise.all([
    db
      .selectFrom("traffic_samples")
      .select(["project_id", "ts", "requests", "bots"])
      .where("tier", "=", TIER_HOUR)
      .where("hostname", "=", "")
      .where("ts", ">=", previousStart)
      .where("ts", "<", to)
      .execute(),
    db
      .selectFrom("traffic_samples")
      .select(["project_id", "ts", "requests", "bots", "visitors"])
      .where("tier", "=", TIER_DAY)
      .where("hostname", "=", "")
      .where("ts", ">=", firstDay)
      .where("ts", "<", to)
      .execute(),
    db.selectFrom("traffic_sketches").select(["project_id", "day", "registers"]).where("hostname", "=", "").where("day", ">=", firstDay).execute(),
    db
      .selectFrom("traffic_samples")
      .select((eb) => eb.fn.min("ts").as("ts"))
      .where("tier", "=", TIER_HOUR)
      .where("hostname", "=", "")
      .executeTakeFirst(),
    db.selectFrom("projects").select(["id", "name"]).where("trashed_at", "is", null).execute(),
  ]);

  const requests = new Map<string, number>();
  let total = 0;
  let previous = 0;
  const inside = new Map<string, Map<number, number>>();
  for (const row of hours) {
    const ts = Number(row.ts);
    const count = Number(row.requests) || 0;
    if (ts < weekStart) {
      previous += count;
      continue;
    }
    total += count;
    requests.set(row.project_id, (requests.get(row.project_id) ?? 0) + count);
    const day = dayStart(ts, offset);
    const perDay = inside.get(row.project_id) ?? new Map<number, number>();
    perDay.set(day, (perDay.get(day) ?? 0) + humanRequests({ requests: count, bots: Number(row.bots) || 0 }));
    inside.set(row.project_id, perDay);
  }
  if (total <= 0) return null;

  const open = new Map(sketches.map((sketch) => [`${sketch.project_id}\u0000${Number(sketch.day)}`, hllCount(hllDecode(sketch.registers))]));
  let visitors = 0;
  for (const [projectId, perDay] of inside) {
    const own = days
      .filter((row) => row.project_id === projectId)
      .map((row) => {
        const day = Number(row.ts);
        const stored = row.visitors === null || row.visitors === undefined ? null : Number(row.visitors);
        return {
          day,
          visitors: stored ?? open.get(`${projectId}\u0000${day}`) ?? 0,
          humans: humanRequests({ requests: Number(row.requests) || 0, bots: Number(row.bots) || 0 }),
        };
      });
    visitors += visitorsInWindow(own, perDay);
  }

  // The week before is compared only when it was counted whole.
  const first = earliest?.ts === null || earliest?.ts === undefined ? null : Number(earliest.ts);
  const comparable = first !== null && first <= previousStart + TIER_HOUR;
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const busiest = [...requests].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  return {
    requests: total,
    previousRequests: comparable ? previous : null,
    visitors,
    top: busiest.length >= 2 ? (names.get(busiest[0][0]) ?? null) : null,
  };
}

/** The last security check's points to fix, where the check applies. */
async function securityFacts(): Promise<SecurityFact | null> {
  const summary = await securitySummary();
  if (!summary || !summary.applicable) return null;
  return { toFix: summary.toFix };
}

/** A source a summary can go without: its section is left out, and the log says why. */
async function optional<T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (err) {
    console.error(`[weekly] ${what}: lettura non riuscita:`, message(err));
    return fallback;
  }
}

/**
 * Everything the week's summary says, read once. Deploys, backups and the
 * alarms are the summary itself, and a failure to read them fails it; the
 * others leave their section out.
 */
export async function collectWeekFacts(from: number, to: number): Promise<WeekFacts> {
  const db = await getDb();
  const [deploys, backups, centre, uptime, disk, traffic, security] = await Promise.all([
    deployTally(db, from, to),
    backupTally(db, from, to),
    centreRows(db, from, to),
    optional("disponibilità", () => uptimeFacts(db, from, to), [] as UptimeFact[]),
    optional("disco", () => diskFacts(db, from, to), null),
    optional("traffico", () => trafficFacts(db, from, to), null),
    optional("sicurezza", securityFacts, null),
  ]);
  return {
    from: iso(from),
    to: iso(to),
    deploys,
    uptime,
    backups,
    disk,
    alarms: countAlarms(centre),
    cron: countCronOutages(centre),
    traffic,
    security,
  };
}

// --- The message --------------------------------------------------------------------------------

/** The catalogue's own escaping and markup: the summary's names are escaped like every notification's. */
const MARKUP: Markup<Html> = {
  text: escapeHtml,
  bold,
  concat: (pieces) => pieces.reduce<Html>((all, piece) => html`${all}${piece}`, html``),
};

export interface WeeklyPreview {
  level: WeeklyLevel;
  /** As the channels receive it: the server's name in front in a cluster. */
  title: string;
  /** The catalogue's HTML dialect. */
  body: Html;
  quiet: boolean;
  /** The numbers behind it: the preview's raw counts, and the webhook's `data`. */
  facts: WeekFacts;
}

/** The summary of the seven days up to `now`, ready to send and to show. */
export async function weeklySummary(now = Date.now()): Promise<{ preview: WeeklyPreview; delivery: Delivery }> {
  const [facts, zone] = await Promise.all([collectWeekFacts(now - WEEK_MS, now), panelTimeZone()]);
  const written = weeklyMessage(facts, MARKUP, { timeZone: zone });
  const body = clamp(written.body, WEEKLY_MAX_CHARS);
  const delivery = await deliveryFor(generateId(), { key: WEEKLY_EVENT, ...facts }, { level: written.level, title: written.title, body }, { href: "/" });
  return { preview: { level: written.level, title: delivery.title, body, quiet: written.quiet, facts }, delivery };
}

/**
 * «Invia ora un'anteprima»: the last seven days, now, to one channel. Not
 * retried, like the test button — whoever pressed is waiting for the answer —
 * and its outcome lands on the channel's row like any delivery. It is not the
 * week's summary: the scheduled one still goes on its day.
 */
export async function sendWeeklyNow(channel: ChannelRecord): Promise<SendResult> {
  let delivery: Delivery;
  try {
    delivery = (await weeklySummary()).delivery;
  } catch (err) {
    console.error("[weekly] Riepilogo non preparato:", message(err));
    return { ok: false, error: "Il riepilogo non si è potuto preparare: riprova tra poco." };
  }
  return deliver(channel, delivery, { retry: false });
}

// --- The timer --------------------------------------------------------------------------------

export function startWeeklySummary(): void {
  if (globalRef.__runpanelWeeklyTimer) return;
  globalRef.__runpanelWeeklyTimer = setInterval(() => void tick(), TICK_MS);
  globalRef.__runpanelWeeklyTimer.unref?.();
  globalRef.__runpanelWeeklyFirstTick = setTimeout(() => void tick(), FIRST_TICK_DELAY_MS);
  globalRef.__runpanelWeeklyFirstTick.unref?.();
}

export interface WeeklyTickResult {
  planned: number;
  sent: number;
  skipped: number;
  failed: number;
}

/** Exported so a test can drive a tick without waiting a minute for one. */
export async function tick(now = Date.now()): Promise<WeeklyTickResult> {
  const result: WeeklyTickResult = { planned: 0, sent: 0, skipped: 0, failed: 0 };
  // A tick still sending — a channel retrying after a 429 — is not joined by the next one.
  if (globalRef.__runpanelWeeklyBusy) return result;
  globalRef.__runpanelWeeklyBusy = true;
  try {
    const claims = await claimDueSummaries(await getDb(), now, panelTimeZone);
    result.planned = claims.planned;
    result.skipped = claims.skipped.length;
    for (const { row, next } of claims.skipped) {
      console.log(
        `[weekly] «${row.name}»: riepilogo delle ${row.weekly_next_at} saltato, in ritardo di più di 12 ore; il prossimo ${next === null ? "non è pianificato" : `è alle ${iso(next)}`}`
      );
    }
    if (claims.claimed.length === 0) return result;

    let delivery: Delivery;
    try {
      delivery = (await weeklySummary(now)).delivery;
    } catch (err) {
      // The occurrences are claimed: each says so on its row, and the next week tries again.
      console.error("[weekly] Riepilogo non preparato:", message(err));
      for (const row of claims.claimed) {
        await recordDelivery(row.id, { ok: false, error: "Il riepilogo settimanale non si è potuto preparare: il pannello riprova la settimana prossima." });
      }
      result.failed += claims.claimed.length;
      return result;
    }

    const outcomes = await Promise.all(
      claims.claimed.map(async (row) => {
        // Read again: the channel may have been switched off or deleted meanwhile.
        const channel = await getChannel(row.id);
        if (!channel || !channel.enabled) return null;
        return deliver(channel, delivery);
      })
    );
    for (const outcome of outcomes) {
      if (outcome?.ok) result.sent++;
      else if (outcome) result.failed++;
    }
  } catch (err) {
    // A tick that throws must not kill the interval.
    console.error("[weekly] Giro fallito:", message(err));
  } finally {
    globalRef.__runpanelWeeklyBusy = false;
  }
  return result;
}
