import { getDb } from "@/lib/db";
import type { HeartbeatChecksTable } from "@/lib/db/schema";
import { getSetting, setSetting } from "@/lib/settings";
import { afterOutage, evaluate, graceWords, whileAsleep, type HeartbeatNotice, type HeartbeatRecord } from "@/lib/heartbeat-rules";
import { notify } from "@/services/notify";
import { getCheck, recordOf, saveRecord, withCheck, zoneFor } from "./store";

/**
 * The watcher: every thirty seconds, every check that is up is asked whether
 * its ping is overdue past the grace, or its run started and never ended.
 * `evaluate` decides; a check that goes down is announced once, and the
 * «di nuovo regolare» comes from the ping that brings it back (the route).
 *
 * The shape of the other timers (`services/tasks/scheduler.ts`): a guard on
 * `globalThis`, `.unref()`, a tick that catches everything and never stops
 * the interval. The last tick is kept in `settings`, as the backup scheduler
 * keeps its own: the first tick after the panel was off knows for how long,
 * and gives every deadline that fell in the gap a whole grace from now
 * (`afterOutage`) — the pings sent meanwhile found nobody to answer them.
 */

const TICK_MS = 30_000;
const TICK_SETTING = "heartbeat_watch_last_tick";
/** Long enough after boot for the store to be ready, short enough to matter. */
const FIRST_TICK_DELAY_MS = 20_000;

const globalRef = globalThis as typeof globalThis & {
  __runpanelHeartbeatTimer?: NodeJS.Timeout;
  __runpanelHeartbeatFirstTick?: NodeJS.Timeout;
  __runpanelHeartbeatBusy?: boolean;
};

export function startHeartbeatWatch(): void {
  if (globalRef.__runpanelHeartbeatTimer) return;
  globalRef.__runpanelHeartbeatTimer = setInterval(() => void tick(), TICK_MS);
  globalRef.__runpanelHeartbeatTimer.unref?.();
  globalRef.__runpanelHeartbeatFirstTick = setTimeout(() => void tick(), FIRST_TICK_DELAY_MS);
  globalRef.__runpanelHeartbeatFirstTick.unref?.();
}

/** Whether this server watches its checks: off with the background timers (RUNPANEL_DISABLE_SCHEDULERS). */
export function heartbeatWatching(): boolean {
  return Boolean(globalRef.__runpanelHeartbeatTimer);
}

export interface HeartbeatTickResult {
  watched: number;
  wentDown: number;
  rescheduled: number;
}

/** Exported so a test can drive a tick. */
export async function tick(now = Date.now()): Promise<HeartbeatTickResult> {
  const result: HeartbeatTickResult = { watched: 0, wentDown: 0, rescheduled: 0 };
  if (globalRef.__runpanelHeartbeatBusy) return result;
  globalRef.__runpanelHeartbeatBusy = true;
  try {
    const stored = await getSetting(TICK_SETTING);
    const lastTick = stored ? Date.parse(stored) : NaN;
    const lastTickAt = Number.isFinite(lastTick) ? lastTick : null;

    const db = await getDb();
    const rows = await db
      .selectFrom("heartbeat_checks")
      .select("id")
      .where("paused", "=", 0)
      .where("status", "=", "up")
      .execute();
    // The projects that sleep (lib/sleep.ts): a job inside a stopped app
    // cannot ping, so their checks wait (`whileAsleep`) instead of going down.
    // And those in the trash (lib/trash.ts), for the same reason: their checks
    // stay alive — the cron calling them lives outside the panel — and wait
    // with them, marked on the Cron page, until a restore or a purge.
    const asleep = new Set(
      (
        await db
          .selectFrom("projects")
          .select("id")
          .where((eb) => eb.or([eb.and([eb("status", "=", "stopped"), eb("asleep_since", "is not", null)]), eb("trashed_at", "is not", null)]))
          .execute()
      ).map((p) => p.id)
    );

    for (const { id } of rows) {
      try {
        await withCheck(id, async () => {
          const row = await getCheck(id);
          if (!row) return;
          result.watched++;
          if (row.project_id && asleep.has(row.project_id)) {
            const kept = whileAsleep(recordOf(row), now, TICK_MS);
            if (kept) {
              await saveRecord(id, kept);
              result.rescheduled++;
            }
            return;
          }
          let record = recordOf(row);
          const resumed = afterOutage(record, lastTickAt, now, TICK_MS);
          if (resumed) {
            record = resumed;
            result.rescheduled++;
          }
          const { check, notice } = evaluate(record, now);
          if (resumed || notice) await saveRecord(id, check);
          if (notice) {
            result.wentDown++;
            await announce(row, notice, record, now);
          }
        });
      } catch (err) {
        // One check that throws must not keep the others unwatched.
        console.error(`[heartbeat] Controllo ${id}: giro fallito:`, err instanceof Error ? err.message : err);
      }
    }

    await setSetting(TICK_SETTING, new Date(now).toISOString());
  } catch (err) {
    // A tick that throws must not kill the interval.
    console.error("[heartbeat] Giro fallito:", err instanceof Error ? err.message : err);
  } finally {
    globalRef.__runpanelHeartbeatBusy = false;
  }
  return result;
}

const timeIn = (zone: string) =>
  new Intl.DateTimeFormat("it-IT", { hour: "2-digit", minute: "2-digit", timeZone: zone });

/**
 * What a check's change of state tells the channels. Only names, times and
 * the panel's own words: never what a ping carried.
 */
export async function announce(
  row: HeartbeatChecksTable,
  notice: HeartbeatNotice,
  before: HeartbeatRecord,
  at: number,
  exitCode: number | null = null
): Promise<void> {
  if (!notice) return;
  let expected: string | null = null;
  if (!notice.up && notice.cause === "missing" && before.dueAt !== null) {
    try {
      expected = timeIn(await zoneFor(row)).format(before.dueAt);
    } catch {
      expected = null;
    }
  }
  void notify({
    key: "heartbeat.down",
    up: notice.up,
    name: row.name,
    cause: notice.up ? null : notice.cause,
    expected,
    grace: graceWords(row.grace_sec),
    exitCode: !notice.up && notice.cause === "failed" ? exitCode : null,
    lastPingAt: before.lastPingAt !== null ? new Date(before.lastPingAt).toISOString() : null,
    durationMs: notice.up ? Math.max(0, at - notice.downSince) : null,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    checkId: row.id,
  });
}
