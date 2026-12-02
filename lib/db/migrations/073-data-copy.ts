import { Kysely } from "kysely";

/**
 * Production's data in a staging copy or a preview, anonymised on the way.
 * See `lib/data-copy/` and `services/data-copy/`.
 *
 * `data_copy_rules` — what happens to a column, or to a table's rows, when a
 * database of production is copied into one of an environment's:
 *   project_id    the production project, cascade: the rules go with it
 *   service_id    the production database they are written for, cascade
 *   database      the logical database inside it ('' for Redis and Valkey)
 *   table_schema  PostgreSQL's schema; '' for MySQL and MariaDB
 *   table_name, column_name (NULL for «Rimuovi righe», which acts on rows)
 *   action        'email' | 'name' | 'hash' | 'null' | 'fixed' | 'remove'
 *   value         «Valore fisso»'s value, or «Rimuovi righe»'s condition as
 *                 JSON `{ column, op: '=' | '!=', value }`; NULL otherwise
 *   position      the order the set was saved in
 *   created_by, created_at, updated_at
 * Unique on the database, the table and the column: one rule per column.
 * The rows a removal names have no column, and SQL lets several NULLs share
 * the index: the route allows one «Rimuovi tutte le righe» per table.
 *
 * `data_copies` — one copy, from start to end:
 *   environment_id     the staging or preview written into, cascade
 *   source_service_id, target_service_id, source_database, target_database
 *                      no key: the history outlives a database deleted later
 *   status             'running' | 'success' | 'failed' | 'cancelled'
 *   phase              'check' | 'dump' | 'transform' | 'write' | 'restart' | 'done'
 *   bytes_total        the estimate; bytes_done how far the current step is
 *   counts             JSON: per rule, what it changed; per table, the rows
 *                      written. Numbers and names, never a value
 *   rules_hash         the set it applied (lib/data-copy/rules.ts)
 *   plain              0 | 1 — copied as it is (MongoDB, Redis, Valkey)
 *   error, started_by, started_at, finished_at, heartbeat_at
 * A copy that is `running` when the panel starts again was cut short: the
 * boot turns it into `failed`, and empties the destination if it was being
 * written (services/data-copy/run.ts). Its log is
 * `data/logs/data-copies/<id>.log`, like a backup's.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("data_copy_rules")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("service_id", "text", (col) => col.notNull().references("services.id").onDelete("cascade"))
    .addColumn("database", "text", (col) => col.notNull())
    .addColumn("table_schema", "text", (col) => col.notNull())
    .addColumn("table_name", "text", (col) => col.notNull())
    .addColumn("column_name", "text")
    .addColumn("action", "text", (col) => col.notNull())
    .addColumn("value", "text")
    .addColumn("position", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("data_copy_rules_column")
    .ifNotExists()
    .unique()
    .on("data_copy_rules")
    .columns(["service_id", "database", "table_schema", "table_name", "column_name"])
    .execute();
  // The rules of a production, read by every copy of its environments and by its export.
  await db.schema.createIndex("data_copy_rules_project").ifNotExists().on("data_copy_rules").column("project_id").execute();

  await db.schema
    .createTable("data_copies")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("environment_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("source_service_id", "text", (col) => col.notNull())
    .addColumn("target_service_id", "text", (col) => col.notNull())
    .addColumn("source_database", "text")
    .addColumn("target_database", "text")
    .addColumn("status", "text", (col) => col.notNull())
    .addColumn("phase", "text", (col) => col.notNull())
    .addColumn("bytes_total", "double precision")
    .addColumn("bytes_done", "double precision")
    .addColumn("counts", "text")
    .addColumn("rules_hash", "text")
    .addColumn("plain", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("error", "text")
    .addColumn("started_by", "text")
    .addColumn("started_at", "text", (col) => col.notNull())
    .addColumn("finished_at", "text")
    .addColumn("heartbeat_at", "text")
    .execute();

  // An environment's last copies, newest first; and the copies a boot finds running.
  await db.schema.createIndex("data_copies_environment").ifNotExists().on("data_copies").columns(["environment_id", "started_at"]).execute();
  await db.schema.createIndex("data_copies_status").ifNotExists().on("data_copies").column("status").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("data_copies_status").ifExists().execute();
  await db.schema.dropIndex("data_copies_environment").ifExists().execute();
  await db.schema.dropTable("data_copies").ifExists().execute();
  await db.schema.dropIndex("data_copy_rules_project").ifExists().execute();
  await db.schema.dropIndex("data_copy_rules_column").ifExists().execute();
  await db.schema.dropTable("data_copy_rules").ifExists().execute();
}
