import { Kysely } from "kysely";

/**
 * The weekly summary of a notification channel: once a week, on the day and
 * at the time chosen, one message with how the week went. See
 * `lib/weekly-summary.ts` and `services/notify/weekly.ts`.
 *
 * Three columns on `notification_channels`, all NULL on every channel that
 * exists, which keeps them exactly as they were:
 *
 *   weekly_cron      the schedule, a cron line of one day a week in the
 *                    panel's zone (`0 9 * * 1`); NULL = off
 *   weekly_next_at   when the next summary is due, in UTC: also the claim
 *                    token the scheduler moves forward with a conditional
 *                    UPDATE, so one occurrence is sent once
 *   weekly_last_at   when the last scheduled summary went out; an edit of the
 *                    schedule never plans the next one closer than six days
 *                    after it
 *
 * Named `weekly_*` and not `digest_*`: «digest» is already the word for the
 * messages a burst is joined into (`services/notify/deliver.ts`).
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const existing = new Set(tables.find((t) => t.name === "notification_channels")?.columns.map((c) => c.name) ?? []);

  // One statement per column: SQLite accepts a single ADD COLUMN per ALTER.
  if (!existing.has("weekly_cron")) {
    await db.schema.alterTable("notification_channels").addColumn("weekly_cron", "text").execute();
  }
  if (!existing.has("weekly_next_at")) {
    await db.schema.alterTable("notification_channels").addColumn("weekly_next_at", "text").execute();
  }
  if (!existing.has("weekly_last_at")) {
    await db.schema.alterTable("notification_channels").addColumn("weekly_last_at", "text").execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_channels").dropColumn("weekly_last_at").execute();
  await db.schema.alterTable("notification_channels").dropColumn("weekly_next_at").execute();
  await db.schema.alterTable("notification_channels").dropColumn("weekly_cron").execute();
}
