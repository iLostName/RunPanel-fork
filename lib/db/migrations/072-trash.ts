import { Kysely } from "kysely";

/**
 * The trash: deleting a project or a database puts it here for seven days
 * instead of taking it off the machine. See `lib/trash.ts` and
 * `services/trash/`.
 *
 * `projects.trashed_at`, `services.trashed_at`
 *   when the row went into the trash, ISO; NULL is alive, which is what every
 *   row before this migration is. Nullable with no default, so both apply to a
 *   populated table on both drivers. The row stays exactly as it was
 *   otherwise: its port, its slug and its name stay taken (the indexes and the
 *   port checks already see it), and its deployments, variables and history
 *   wait with it.
 *
 * `trash_items` — one row per thing the trash page lists:
 *   kind          'project' | 'service'
 *   ref_id        the project's or the database's id. No foreign key: the row
 *                 outlives what it names for the moment the purge takes it
 *   name          what it was called, for the page and the log
 *   members       JSON `{ projects, services }`: every row that went in with
 *                 it and comes back with it — a production and its staging,
 *                 the databases deleted together with a project
 *   reason        'deleted' | 'moved' (to another server of the cluster)
 *   moved_to      the member it moved to, for 'moved'
 *   delete_data   0 | 1, a database's volume goes with it at the purge
 *   snapshot      JSON encrypted with the panel's key for this use ("trash"):
 *                 the settings switched off, the addresses taken away with
 *                 their domain's name, the shared groups, the databases
 *                 detached — what «Ripristina» puts back
 *   bytes         the room it takes, measured in the background; NULL until then
 *                 (a float, like the traffic's: gigabytes, a number on both drivers)
 *   kept          JSON, measured with it: what is kept, part by part — the
 *                 containers, the volumes and the images by name with their
 *                 size, the checkout's, the ports and slugs held. Names and
 *                 numbers only, for expert mode
 *   state         'trashed' | 'restoring' | 'purging' | 'restored' | 'failed'
 *   outcome       JSON: what a restore could not put back, in words
 *   error         why the last restore or purge did not finish
 *   trashed_by    the account — no foreign key, the entry stays if it goes
 *   trashed_at, purge_after, warned_at (the «domani» notification), updated_at
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  for (const table of ["projects", "services"]) {
    const columns = new Set(tables.find((t) => t.name === table)?.columns.map((c) => c.name) ?? []);
    if (!columns.has("trashed_at")) {
      await db.schema.alterTable(table).addColumn("trashed_at", "text").execute();
    }
  }

  await db.schema
    .createTable("trash_items")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("ref_id", "text", (col) => col.notNull())
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("members", "text", (col) => col.notNull())
    .addColumn("reason", "text", (col) => col.notNull())
    .addColumn("moved_to", "text")
    .addColumn("delete_data", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("snapshot", "text")
    .addColumn("bytes", "double precision")
    .addColumn("kept", "text")
    .addColumn("state", "text", (col) => col.notNull())
    .addColumn("outcome", "text")
    .addColumn("error", "text")
    .addColumn("trashed_by", "text")
    .addColumn("trashed_at", "text", (col) => col.notNull())
    .addColumn("purge_after", "text", (col) => col.notNull())
    .addColumn("warned_at", "text")
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  // The sweep asks for what is due, every six hours.
  await db.schema.createIndex("idx_trash_items_purge_after").ifNotExists().on("trash_items").column("purge_after").execute();
  // A link to something in the trash asks which entry holds it.
  await db.schema.createIndex("idx_trash_items_ref").ifNotExists().on("trash_items").columns(["kind", "ref_id"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_trash_items_ref").ifExists().execute();
  await db.schema.dropIndex("idx_trash_items_purge_after").ifExists().execute();
  await db.schema.dropTable("trash_items").ifExists().execute();
  await db.schema.alterTable("services").dropColumn("trashed_at").execute();
  await db.schema.alterTable("projects").dropColumn("trashed_at").execute();
}
