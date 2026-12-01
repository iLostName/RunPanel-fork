import { Kysely } from "kysely";

/**
 * The maintenance page of each project — see `lib/maintenance-page.ts` and
 * `services/maintenance.ts`.
 *
 * Its own table rather than columns of `projects`: a logo and a custom page
 * can weigh a few hundred kilobytes, and the project row travels on every
 * poll of the project page and in every list. No row means every default —
 * the page on, the generic words, no planned maintenance — so the existing
 * projects need no backfill and get the page as they are.
 *
 *   design        JSON `MaintenanceDesign`; NULL is every default
 *   planned       0 | 1, a planned maintenance in progress: every visitor
 *                 gets the page whether or not the app answers
 *   planned_note  what the page says about it, shown under the message
 *   planned_until when the owner expects the site back (ISO-8601)
 *   planned_since when it began, for the panel to say how long it has been
 *   bypass_token  the secret of the link that lets someone past a planned
 *                 maintenance, as a cookie nginx compares
 *
 * The design and the planned maintenance are separate columns because they
 * are saved by separate actions: the settings' save bar, and the button that
 * starts or ends a maintenance. Neither may write over the other.
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("project_maintenance")
    .ifNotExists()
    .addColumn("project_id", "text", (col) => col.primaryKey().references("projects.id").onDelete("cascade"))
    .addColumn("design", "text")
    .addColumn("planned", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("planned_note", "text")
    .addColumn("planned_until", "text")
    .addColumn("planned_since", "text")
    .addColumn("bypass_token", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("project_maintenance").ifExists().execute();
}
