import type { Kysely } from "kysely";
import { nextAfter, parseCron } from "@/lib/cron";
import { rowCount } from "@/lib/db/compat";
import type { Database } from "@/lib/db/schema";
import { parseWeeklyCron, planWeeklyTick, weeklyCron, type WeeklyStep } from "@/lib/weekly-summary";

/**
 * Which channels' weekly summaries are due, claimed so each occurrence is
 * sent once.
 *
 * The claim is the move itself: `weekly_next_at` set to the next occurrence by
 * a conditional UPDATE that only matches the value read (and the schedule it
 * was planned for), so whoever wins owns the occurrence and a second tick — or
 * a second process — cannot see it as due. An edit of the day or the hour in
 * between changes the value, and the claim is lost to the edit, which is what
 * the person editing wants.
 *
 * Takes the database it works on and the clock, like `services/traffic/store.ts`,
 * so `weekly-summary-unit` runs it on a store of its own: two ticks at once, a
 * week of ticks, a panel off for two hours or two days.
 */

export interface WeeklyRow {
  id: string;
  name: string;
  weekly_cron: string | null;
  weekly_next_at: string | null;
  weekly_last_at: string | null;
}

export interface WeeklyClaims {
  /** Due, and now this tick's to send. */
  claimed: WeeklyRow[];
  /** Planned for the first time, or again on a clock that changed. */
  planned: number;
  /** Too late to send: moved to the next one, which is `next`. */
  skipped: { row: WeeklyRow; next: number | null }[];
}

const iso = (ms: number) => new Date(ms).toISOString();

function instant(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** What a tick does with one channel, on the panel's clock as it is now. */
function stepFor(row: WeeklyRow, zone: string, now: number): WeeklyStep | null {
  const schedule = parseWeeklyCron(row.weekly_cron);
  if (!schedule) return null;
  const parsed = parseCron(weeklyCron(schedule));
  if (!parsed.ok) return null;
  const next = (from: number) => nextAfter(parsed.spec, new Date(from), zone)?.getTime() ?? null;
  return planWeeklyTick({ dueAt: instant(row.weekly_next_at), lastSentAt: instant(row.weekly_last_at) }, now, next);
}

/**
 * Move `weekly_next_at` on, but only if it is still the value read and the
 * schedule is still the one it was planned for. `sentAt` marks the occurrence
 * as being sent.
 */
async function move(db: Kysely<Database>, row: WeeklyRow, next: number | null, sentAt: number | null): Promise<boolean> {
  const nextIso = next === null ? null : iso(next);
  if (sentAt === null && nextIso === row.weekly_next_at) return false;
  let query = db
    .updateTable("notification_channels")
    .set({ weekly_next_at: nextIso, ...(sentAt !== null ? { weekly_last_at: iso(sentAt) } : {}) })
    .where("id", "=", row.id)
    .where("weekly_cron", "=", row.weekly_cron as string);
  query = row.weekly_next_at === null ? query.where("weekly_next_at", "is", null) : query.where("weekly_next_at", "=", row.weekly_next_at);
  return rowCount(await query.executeTakeFirst()) === 1;
}

/**
 * One tick's decisions for every channel with its summary on, claimed.
 * `zoneOf` is asked only when there is a channel to look at: a panel where
 * nobody turned the summary on pays one read a minute and nothing more.
 */
export async function claimDueSummaries(db: Kysely<Database>, now: number, zoneOf: () => Promise<string>): Promise<WeeklyClaims> {
  const result: WeeklyClaims = { claimed: [], planned: 0, skipped: [] };
  const rows = await db
    .selectFrom("notification_channels")
    .select(["id", "name", "weekly_cron", "weekly_next_at", "weekly_last_at"])
    .where("enabled", "=", 1)
    .where("weekly_cron", "is not", null)
    .execute();
  if (rows.length === 0) return result;

  const zone = await zoneOf();
  for (const row of rows) {
    try {
      const step = stepFor(row, zone, now);
      if (!step || step.kind === "wait") continue;
      if (step.kind === "plan") {
        if (await move(db, row, step.next, null)) result.planned++;
      } else if (step.kind === "skip") {
        if (await move(db, row, step.next, null)) result.skipped.push({ row, next: step.next });
      } else if (await move(db, row, step.next, now)) {
        result.claimed.push(row);
      }
    } catch (err) {
      // One channel that throws must not keep the others from their summary.
      console.error(`[weekly] «${row.name}»: giro non riuscito:`, err instanceof Error ? err.message : err);
    }
  }
  return result;
}
