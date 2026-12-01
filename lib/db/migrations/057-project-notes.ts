import { Kysely } from "kysely";

/**
 * A project's notes: what to fix, what to add, anything to remember — written
 * in the panel, read and worked through by an AI assistant over MCP. See
 * `lib/project-notes.ts` and `services/project-notes.ts`.
 *
 *   kind        `'fix'` | `'feature'` | `'note'`
 *   status      `'open'` | `'doing'` | `'question'` | `'done'`
 *   body        what the person wrote, as typed
 *   reply       the last word on it from whoever worked on it — what was done,
 *               or the question that needs an answer
 *   reply_by    who wrote the reply, by email, for the list to say
 *   urgent      0 | 1 — first in the list, and first for the assistant
 *
 * A note belongs to the production project: a staging copy or a preview shows
 * the notes of the project it is an environment of (`environment_of`), so the
 * key is that project's id and the notes go when it does.
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("project_notes")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("project_id", "text", (col) => col.notNull().references("projects.id").onDelete("cascade"))
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("status", "text", (col) => col.notNull())
    .addColumn("body", "text", (col) => col.notNull())
    .addColumn("urgent", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("reply", "text")
    .addColumn("reply_by", "text")
    .addColumn("reply_at", "text")
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .addColumn("done_at", "text")
    .execute();

  await db.schema
    .createIndex("project_notes_project_status")
    .ifNotExists()
    .on("project_notes")
    .columns(["project_id", "status"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("project_notes_project_status").ifExists().execute();
  await db.schema.dropTable("project_notes").ifExists().execute();
}
