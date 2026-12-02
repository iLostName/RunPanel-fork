import { Kysely } from "kysely";

/**
 * Watching the cron jobs: an address a periodic job calls at every run, and a
 * notification when the call does not come. See `lib/heartbeat-rules.ts` and
 * `services/heartbeats/`.
 *
 * `heartbeat_checks` — one row per check:
 *   project_id      the project it is about, or NULL. SET NULL, not CASCADE:
 *                   the cron calling the address lives outside the panel, and
 *                   a check that vanished with its project would turn every
 *                   one of its pings into a 404 nobody reads
 *   token_hash      sha256 of the address's secret, hex, unique: what a ping
 *                   is looked up by. `token_sealed` is the secret itself,
 *                   encrypted for the purpose "heartbeat", so the page can
 *                   show the address again
 *   schedule_kind   'period' (`period_sec`) | 'cron' (`cron`, in `timezone`,
 *                   NULL = the panel's)
 *   grace_sec       how late a ping may be before the check is down
 *   status          'new' | 'up' | 'down', what was last announced, since
 *                   `status_since`; `down_cause` 'missing' | 'stuck' |
 *                   'failed' while down
 *   due_at          when the next ping is expected; NULL before the first
 *   last_start_at   a `/start` whose end has not arrived
 *   notified_down   0 | 1, a «giù» went out and its «di nuovo regolare» not
 *   paused          0 | 1
 *
 * `heartbeat_pings` — the last hundred pings of each check: kind
 * ('success' | 'start' | 'fail' | 'log'), exit code, duration of the run,
 * the sender's address and user agent (200 characters), and what a POST
 * carried (10 KB).
 *
 * `project_tasks.watch_missed` — 0 | 1, «Avvisami anche se non parte»: a
 * scheduled task skipped or missed is announced as well. 0 for every task
 * that exists, which keeps them exactly as they were.
 * `project_tasks.missed_notified_at` — when that was last announced, cleared
 * by the first run that starts after it (the pair `failure_notified_at`
 * keeps for `task.failed`).
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("heartbeat_checks")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("project_id", "text", (col) => col.references("projects.id").onDelete("set null"))
    .addColumn("token_hash", "text", (col) => col.notNull())
    .addColumn("token_sealed", "text", (col) => col.notNull())
    .addColumn("schedule_kind", "text", (col) => col.notNull())
    .addColumn("period_sec", "integer")
    .addColumn("cron", "text")
    .addColumn("timezone", "text")
    .addColumn("grace_sec", "integer", (col) => col.notNull())
    .addColumn("status", "text", (col) => col.notNull())
    .addColumn("status_since", "text", (col) => col.notNull())
    .addColumn("down_cause", "text")
    .addColumn("last_ping_at", "text")
    .addColumn("last_ping_kind", "text")
    .addColumn("last_start_at", "text")
    .addColumn("last_duration_ms", "integer")
    .addColumn("due_at", "text")
    .addColumn("notified_down", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("paused", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("idx_heartbeat_checks_token")
    .ifNotExists()
    .unique()
    .on("heartbeat_checks")
    .column("token_hash")
    .execute();
  await db.schema.createIndex("idx_heartbeat_checks_project").ifNotExists().on("heartbeat_checks").column("project_id").execute();

  await db.schema
    .createTable("heartbeat_pings")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("check_id", "text", (col) => col.notNull().references("heartbeat_checks.id").onDelete("cascade"))
    .addColumn("at", "text", (col) => col.notNull())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("exit_code", "integer")
    .addColumn("duration_ms", "integer")
    .addColumn("source_ip", "text")
    .addColumn("user_agent", "text")
    .addColumn("body", "text")
    .execute();

  await db.schema
    .createIndex("idx_heartbeat_pings_check_at")
    .ifNotExists()
    .on("heartbeat_pings")
    .columns(["check_id", "at"])
    .execute();

  const tables = await db.introspection.getTables();
  const taskColumns = new Set(tables.find((t) => t.name === "project_tasks")?.columns.map((c) => c.name) ?? []);
  if (!taskColumns.has("watch_missed")) {
    await db.schema
      .alterTable("project_tasks")
      .addColumn("watch_missed", "integer", (col) => col.notNull().defaultTo(0))
      .execute();
  }
  if (!taskColumns.has("missed_notified_at")) {
    await db.schema.alterTable("project_tasks").addColumn("missed_notified_at", "text").execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_heartbeat_pings_check_at").ifExists().execute();
  await db.schema.dropTable("heartbeat_pings").ifExists().execute();
  await db.schema.dropIndex("idx_heartbeat_checks_project").ifExists().execute();
  await db.schema.dropIndex("idx_heartbeat_checks_token").ifExists().execute();
  await db.schema.dropTable("heartbeat_checks").ifExists().execute();
}
