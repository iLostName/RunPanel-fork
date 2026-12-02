import { Kysely } from "kysely";

/**
 * Traffic from nginx's logs — see `lib/traffic.ts` and
 * `services/traffic/collector.ts`.
 *
 * `traffic_samples` — the counts, per project and per name, condensed in
 * buckets like `metric_samples` (033): epoch milliseconds in `bigint`, the
 * natural key, written by application code only.
 *   hostname    the name, or '' for the whole project
 *   tier        300000 (five minutes, the whole project only), 3600000 (an
 *               hour), 86400000 (a day, from midnight in the panel's zone)
 *   ts          the bucket's first instant
 *   requests … bots   counts; `page_served` the answers the panel's own page
 *               gave (maintenance, an app waking up), in no other class
 *   bytes       sent, `double precision`: a busy month passes 2^31
 *   latency     JSON: counts per bin of `LATENCY_BINS`, the app's time only
 *   visitors    the day tier only: the day's estimate, once the day is over
 *
 * `traffic_top` — each day's most viewed pages (normalised) and referring
 * sites (by name), the first 50.
 *
 * `traffic_files` — where the reader is in each name's log, so a restart
 * neither counts a line twice nor loses one. `started_at` (and
 * `prev_started_at` for the previous log, `.1`) is the first line's time,
 * which tells a file from another on a reused inode. `offset` is quoted by
 * Kysely like every name, so the keyword does not matter.
 *
 * `traffic_sketches` — the HyperLogLog of a day still open, per project and
 * per name (base64, 4 KB): it becomes `visitors` when the day is over, and
 * goes.
 *
 * `project_traffic` — when a person last reached the project, bots and the
 * panel's own page excluded. Its own table for 055's reason: the project row
 * travels on every poll, and this one changes every few seconds.
 *
 * No address, no query string and no whole referrer is ever written here.
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("traffic_samples")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("hostname", "text", (col) => col.notNull())
    .addColumn("tier", "integer", (col) => col.notNull())
    .addColumn("ts", "bigint", (col) => col.notNull())
    .addColumn("requests", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("pageviews", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("s2xx", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("s3xx", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("s4xx", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("s5xx", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("page_served", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("bots", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("bytes", "double precision", (col) => col.notNull().defaultTo(0))
    .addColumn("latency", "text")
    .addColumn("visitors", "integer")
    .addPrimaryKeyConstraint("traffic_samples_pkey", ["project_id", "hostname", "tier", "ts"])
    .execute();

  // For the purge, which asks by tier and age whatever the project.
  await db.schema.createIndex("idx_traffic_samples_tier_ts").ifNotExists().on("traffic_samples").columns(["tier", "ts"]).execute();

  await db.schema
    .createTable("traffic_top")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("day", "bigint", (col) => col.notNull())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("value", "text", (col) => col.notNull())
    .addColumn("hits", "integer", (col) => col.notNull())
    .addPrimaryKeyConstraint("traffic_top_pkey", ["project_id", "day", "kind", "value"])
    .execute();
  await db.schema.createIndex("idx_traffic_top_day").ifNotExists().on("traffic_top").column("day").execute();

  await db.schema
    .createTable("traffic_files")
    .ifNotExists()
    .addColumn("hostname", "text", (col) => col.primaryKey())
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("ino", "bigint")
    .addColumn("offset", "bigint", (col) => col.notNull().defaultTo(0))
    .addColumn("prev_ino", "bigint")
    .addColumn("prev_offset", "bigint", (col) => col.notNull().defaultTo(0))
    .addColumn("started_at", "bigint")
    .addColumn("prev_started_at", "bigint")
    .addColumn("read_at", "bigint")
    .addColumn("lag_bytes", "bigint", (col) => col.notNull().defaultTo(0))
    .addColumn("last_error", "text")
    .execute();

  await db.schema
    .createTable("traffic_sketches")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("hostname", "text", (col) => col.notNull())
    .addColumn("day", "bigint", (col) => col.notNull())
    .addColumn("registers", "text", (col) => col.notNull())
    .addPrimaryKeyConstraint("traffic_sketches_pkey", ["project_id", "hostname", "day"])
    .execute();

  await db.schema
    .createTable("project_traffic")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.primaryKey().references("projects.id").onDelete("cascade"))
    .addColumn("last_request_at", "bigint")
    .addColumn("updated_at", "bigint", (col) => col.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("project_traffic").ifExists().execute();
  await db.schema.dropTable("traffic_sketches").ifExists().execute();
  await db.schema.dropTable("traffic_files").ifExists().execute();
  await db.schema.dropTable("traffic_top").ifExists().execute();
  await db.schema.dropTable("traffic_samples").ifExists().execute();
}
