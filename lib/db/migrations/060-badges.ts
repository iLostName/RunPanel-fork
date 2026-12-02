import { Kysely } from "kysely";

/**
 * A project's README badges: how its last deploy went, and its uptime. See
 * `lib/badge.ts` and `services/badges/`.
 *
 * `project_badges` — one row per project that ever had one switched on; no
 * row is every badge off, which is every project there is today:
 *   project_id     the project; CASCADE, so a deleted project's address is
 *                  the same 404 as one that never existed
 *   token_hash     sha256 of the address's secret, hex, unique: what a
 *                  request is looked up by. `token_sealed` is the secret
 *                  itself, encrypted for the purpose "badge", so the settings
 *                  can show the address again
 *   deploy         0 | 1, the last deploy's badge
 *   uptime         0 | 1, the uptime's badge
 *   uptime_period  '24h' | '30d'
 *   lang           'it' | 'en': the words of the picture, for whoever reads
 *                  the README
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("project_badges")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.primaryKey().references("projects.id").onDelete("cascade"))
    .addColumn("token_hash", "text", (col) => col.notNull())
    .addColumn("token_sealed", "text", (col) => col.notNull())
    .addColumn("deploy", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("uptime", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("uptime_period", "text", (col) => col.notNull().defaultTo("30d"))
    .addColumn("lang", "text", (col) => col.notNull().defaultTo("it"))
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("project_badges_token_hash")
    .ifNotExists()
    .unique()
    .on("project_badges")
    .column("token_hash")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("project_badges_token_hash").ifExists().execute();
  await db.schema.dropTable("project_badges").ifExists().execute();
}
