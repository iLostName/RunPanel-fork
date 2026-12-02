import { Kysely } from "kysely";

/**
 * The errors apps send with the SDKs of Sentry — see `lib/error-envelope.ts`,
 * `lib/error-rules.ts` and `services/errors/`.
 *
 * `error_sources` — one row per production project that has been set up:
 *   dsn_id          a six-digit number, unique: the SDKs want the last part
 *                   of a DSN to be digits
 *   public_key      32 hex characters, unique. Public by nature: it ends up in
 *                   the code a browser downloads. «Nuova chiave» replaces it
 *   enabled         0 | 1, the collection; off answers 403
 *   inject_env      0 | 1, «Passa SENTRY_DSN all'app»
 *   browser_key     the build variable the browser's DSN goes in
 *                   (`NEXT_PUBLIC_SENTRY_DSN`…), or NULL
 *   dsn_address     'auto' | 'internal' | 'public'
 *   tunnel          0 | 1, the location on the app's own names (second phase)
 *   origins         JSON list of origins allowed besides the project's names
 *   notify_all_envs 0 | 1, notifications for staging and previews too
 *   retention_days  7 | 30 | 90
 *
 * `error_issues` — one error: the same fingerprint in the same environment.
 *   status 'open' | 'resolved' | 'ignored' | 'regressed'; times in ms.
 *
 * `error_events` — the events kept of an error, cleaned before they were
 *   written (`payload`, JSON) and `bytes` long. `event_id` is the SDK's, unique
 *   per project: an event sent twice counts once.
 *
 * `error_issue_hours` — how many events an error had in each hour, for the
 *   bars and «nelle ultime 24 ore» once old events are gone.
 *
 * Times are epoch milliseconds in `bigint`, as in migration 033. Everything
 * goes with its project, by cascade, like the notes. A staging copy or a
 * preview has no row of its own: it reports to its production's, under its
 * own environment.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("error_sources")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.primaryKey().references("projects.id").onDelete("cascade"))
    .addColumn("dsn_id", "integer", (col) => col.notNull())
    .addColumn("public_key", "text", (col) => col.notNull())
    .addColumn("enabled", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("inject_env", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("browser_key", "text")
    .addColumn("dsn_address", "text", (col) => col.notNull().defaultTo("auto"))
    .addColumn("tunnel", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("origins", "text", (col) => col.notNull().defaultTo("[]"))
    .addColumn("notify_all_envs", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("retention_days", "integer", (col) => col.notNull().defaultTo(30))
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();
  await db.schema.createIndex("idx_error_sources_dsn").ifNotExists().unique().on("error_sources").column("dsn_id").execute();
  await db.schema.createIndex("idx_error_sources_key").ifNotExists().unique().on("error_sources").column("public_key").execute();

  await db.schema
    .createTable("error_issues")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("environment", "text", (col) => col.notNull())
    .addColumn("fingerprint", "text", (col) => col.notNull())
    .addColumn("status", "text", (col) => col.notNull())
    .addColumn("level", "text", (col) => col.notNull())
    .addColumn("title", "text", (col) => col.notNull())
    .addColumn("culprit", "text")
    .addColumn("platform", "text")
    .addColumn("first_seen", "bigint", (col) => col.notNull())
    .addColumn("last_seen", "bigint", (col) => col.notNull())
    .addColumn("event_count", "integer", (col) => col.notNull())
    .addColumn("first_release", "text")
    .addColumn("last_release", "text")
    .addColumn("resolved_at", "bigint")
    .addColumn("resolved_by", "text")
    .addColumn("resolve_on_deploy", "integer", (col) => col.notNull().defaultTo(0))
    .execute();
  await db.schema
    .createIndex("idx_error_issues_fingerprint")
    .ifNotExists()
    .unique()
    .on("error_issues")
    .columns(["project_id", "environment", "fingerprint"])
    .execute();
  await db.schema
    .createIndex("idx_error_issues_status")
    .ifNotExists()
    .on("error_issues")
    .columns(["project_id", "status", "last_seen"])
    .execute();

  await db.schema
    .createTable("error_events")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("event_id", "text", (col) => col.notNull())
    .addColumn("issue_id", "text", (col) => col.notNull().references("error_issues.id").onDelete("cascade"))
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("received_at", "bigint", (col) => col.notNull())
    .addColumn("occurred_at", "bigint", (col) => col.notNull())
    .addColumn("release", "text")
    .addColumn("environment", "text", (col) => col.notNull())
    .addColumn("level", "text", (col) => col.notNull())
    .addColumn("payload", "text", (col) => col.notNull())
    .addColumn("bytes", "integer", (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex("idx_error_events_event")
    .ifNotExists()
    .unique()
    .on("error_events")
    .columns(["project_id", "event_id"])
    .execute();
  await db.schema
    .createIndex("idx_error_events_issue")
    .ifNotExists()
    .on("error_events")
    .columns(["issue_id", "received_at"])
    .execute();
  await db.schema
    .createIndex("idx_error_events_project")
    .ifNotExists()
    .on("error_events")
    .columns(["project_id", "received_at"])
    .execute();

  await db.schema
    .createTable("error_issue_hours")
    .ifNotExists()
    .addColumn("issue_id", "text", (col) => col.notNull().references("error_issues.id").onDelete("cascade"))
    .addColumn("hour", "bigint", (col) => col.notNull())
    .addColumn("count", "integer", (col) => col.notNull())
    .addPrimaryKeyConstraint("error_issue_hours_pkey", ["issue_id", "hour"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("error_issue_hours").ifExists().execute();
  await db.schema.dropIndex("idx_error_events_project").ifExists().execute();
  await db.schema.dropIndex("idx_error_events_issue").ifExists().execute();
  await db.schema.dropIndex("idx_error_events_event").ifExists().execute();
  await db.schema.dropTable("error_events").ifExists().execute();
  await db.schema.dropIndex("idx_error_issues_status").ifExists().execute();
  await db.schema.dropIndex("idx_error_issues_fingerprint").ifExists().execute();
  await db.schema.dropTable("error_issues").ifExists().execute();
  await db.schema.dropIndex("idx_error_sources_key").ifExists().execute();
  await db.schema.dropIndex("idx_error_sources_dsn").ifExists().execute();
  await db.schema.dropTable("error_sources").ifExists().execute();
}
