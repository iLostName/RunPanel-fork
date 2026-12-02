import { Kysely } from "kysely";

/**
 * Apps that sleep — see `lib/sleep.ts` and `services/sleep/`.
 *
 * `projects.asleep_since` — when the sleep stopped the app. Runtime state,
 * like `crashed_at` and `live_port`: a sleeping app is `status = 'stopped'`
 * with this set, and everything that starts or stops the app for any other
 * reason clears it — a deploy, a start, a stop by hand (a real stop), the
 * status sweep finding the app up. Nullable with no default, so it applies to
 * a populated table on both drivers.
 *
 * `project_sleep` — the switch and the counters, one row per project that
 * ever had the switch shown. Its own table for 055's reason: the project row
 * travels on every poll, and these change at every wake.
 *   enabled         0 | 1, off by default; a preview sleeps by its
 *                   production's previews instead (`preview_settings`)
 *   idle_minutes    minutes without visits before it sleeps
 *   wake_token      what nginx sends with every wake, compared in constant
 *                   time: `[A-Za-z0-9_-]{22,64}`
 *   last_sleep_at   when it last fell asleep
 *   last_wake_at    when it last woke up, and `last_wake_ms` how long it took
 *   wakes_day       the day `wakes_count` counts, `YYYY-MM-DD` in the panel's
 *                   zone
 *   wake_failures   wakes that failed in a row; `next_wake_at` the earliest
 *                   the next may try, and `last_error` why the last one failed
 *
 * Automatic sleeps and wakes are not in the activity log, which they would
 * fill: these counters and times are their record, as `restart_last_result`
 * is for the scheduled restart.
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const existing = new Set(tables.find((t) => t.name === "projects")?.columns.map((c) => c.name) ?? []);
  if (!existing.has("asleep_since")) {
    await db.schema.alterTable("projects").addColumn("asleep_since", "text").execute();
  }

  await db.schema
    .createTable("project_sleep")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.primaryKey().references("projects.id").onDelete("cascade"))
    .addColumn("enabled", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("idle_minutes", "integer", (col) => col.notNull().defaultTo(30))
    .addColumn("wake_token", "text", (col) => col.notNull())
    .addColumn("last_sleep_at", "text")
    .addColumn("last_wake_at", "text")
    .addColumn("last_wake_ms", "integer")
    .addColumn("wakes_day", "text")
    .addColumn("wakes_count", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("wake_failures", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("next_wake_at", "text")
    .addColumn("last_error", "text")
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("project_sleep").ifExists().execute();
  await db.schema.alterTable("projects").dropColumn("asleep_since").execute();
}
