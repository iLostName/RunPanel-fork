import { Kysely } from "kysely";

/**
 * Waiting for a green CI before an automatic deploy — see `lib/ci-gate.ts`
 * and `services/ci-gate.ts`.
 *
 * `projects.ci_settings` — JSON `CiSettings`: `{ enabled, timeoutMin,
 *   checks[], previews }`. NULL is every default, which is off: every
 *   existing project deploys on a push exactly as before.
 *
 * `deployments.ci_state` — JSON `CiState`: what the wait of a row has seen
 *   (deadline, grace, the checks done, failed and still running, how it
 *   ended). NULL on every row that never waited.
 *
 * No new status column: `deployments.status` is free text with no CHECK, and
 * the two new values, `waiting` and `skipped`, need no migration. The index is
 * for the waiter, which asks for the `waiting` rows every fifteen seconds.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const columns = (table: string) => new Set(tables.find((t) => t.name === table)?.columns.map((c) => c.name) ?? []);

  if (!columns("projects").has("ci_settings")) {
    await db.schema.alterTable("projects").addColumn("ci_settings", "text").execute();
  }
  if (!columns("deployments").has("ci_state")) {
    await db.schema.alterTable("deployments").addColumn("ci_state", "text").execute();
  }

  await db.schema.createIndex("idx_deployments_status").ifNotExists().on("deployments").column("status").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_deployments_status").ifExists().execute();
  await db.schema.alterTable("deployments").dropColumn("ci_state").execute();
  await db.schema.alterTable("projects").dropColumn("ci_settings").execute();
}
