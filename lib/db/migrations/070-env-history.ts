import { Kysely } from "kysely";

/**
 * The history of the variables: one row per version of a list — a project's
 * own variables, the ones every preview of a project receives, or a shared
 * group's. See `lib/env-history.ts` and `services/env-writes.ts`.
 *
 *   scope          `'project'` | `'previews'` | `'group'`
 *   project_id     the project, for `project` and `previews`; gone with it
 *   group_id       the group, for `group`; gone with it
 *   seq            1, 2, 3… per list
 *   user_id        who saved it — no foreign key: the account may go, the
 *                  history stays
 *   author         how the list says who: an email, "Token (email)"
 *   reason         `edit` | `restore` | `copy` | `catalog` | `backup` | `initial`
 *   restored_from  for a restore, the `seq` it put back
 *   added, removed, changed   JSON arrays of names, never values
 *   snapshot       the whole list after the change, encrypted with the
 *                  panel's key derived for this use ("env-history")
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("env_versions")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("scope", "text", (col) => col.notNull())
    .addColumn("project_id", "text", (col) => col.references("projects.id").onDelete("cascade"))
    .addColumn("group_id", "text", (col) => col.references("env_groups.id").onDelete("cascade"))
    .addColumn("seq", "integer", (col) => col.notNull())
    .addColumn("user_id", "text")
    .addColumn("author", "text")
    .addColumn("reason", "text", (col) => col.notNull())
    .addColumn("restored_from", "integer")
    .addColumn("added", "text", (col) => col.notNull())
    .addColumn("removed", "text", (col) => col.notNull())
    .addColumn("changed", "text", (col) => col.notNull())
    .addColumn("snapshot", "text", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  // Unique: one number per version of a list. A group's rows have no project,
  // and NULLs never collide, so each index only speaks for its own lists.
  await db.schema
    .createIndex("idx_env_versions_project")
    .ifNotExists()
    .unique()
    .on("env_versions")
    .columns(["project_id", "scope", "seq"])
    .execute();
  await db.schema
    .createIndex("idx_env_versions_group")
    .ifNotExists()
    .unique()
    .on("env_versions")
    .columns(["group_id", "seq"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_env_versions_group").ifExists().execute();
  await db.schema.dropIndex("idx_env_versions_project").ifExists().execute();
  await db.schema.dropTable("env_versions").ifExists().execute();
}
