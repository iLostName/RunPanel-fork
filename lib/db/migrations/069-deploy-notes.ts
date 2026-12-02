import { Kysely } from "kysely";

/**
 * A failed deploy opens a note for whoever fixes it — see `lib/deploy-notes.ts`
 * and `services/deploy-notes.ts`.
 *
 * `project_notes.origin` — what wrote the note when the panel did:
 *   `deploy:<id of the project whose deploys failed>`, so production and its
 *   staging each keep their own. NULL for every note a person wrote, which is
 *   every note that exists before this migration.
 *
 * `project_notes.origin_meta` — JSON `{ deploymentId, commit, failures,
 *   firstAt, code }`: the last failed deploy, how many failed since the note
 *   opened and when the first one did.
 *
 * `projects.deploy_notes` — INTEGER: NULL automatic (on once the project has a
 *   note a person wrote), 1 always, 0 never.
 *
 * The index is the lookup a deploy makes when it finishes: the open note of
 * its origin, if there is one.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const columns = (table: string) => new Set(tables.find((t) => t.name === table)?.columns.map((c) => c.name) ?? []);

  const notes = columns("project_notes");
  if (!notes.has("origin")) {
    await db.schema.alterTable("project_notes").addColumn("origin", "text").execute();
  }
  if (!notes.has("origin_meta")) {
    await db.schema.alterTable("project_notes").addColumn("origin_meta", "text").execute();
  }
  if (!columns("projects").has("deploy_notes")) {
    await db.schema.alterTable("projects").addColumn("deploy_notes", "integer").execute();
  }

  await db.schema
    .createIndex("project_notes_project_origin")
    .ifNotExists()
    .on("project_notes")
    .columns(["project_id", "origin"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("project_notes_project_origin").ifExists().execute();
  await db.schema.alterTable("projects").dropColumn("deploy_notes").execute();
  await db.schema.alterTable("project_notes").dropColumn("origin_meta").execute();
  await db.schema.alterTable("project_notes").dropColumn("origin").execute();
}
