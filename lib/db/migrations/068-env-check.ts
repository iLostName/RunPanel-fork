import { Kysely } from "kysely";

/**
 * «Variabili mancanti» — see `lib/env-check.ts` and `services/env-check.ts`.
 *
 * `projects.env_check` — JSON `{ block, ignore[] }`: whether a deploy stops
 *   when the code expects a variable the app does not receive, and the names
 *   the operator said the app does without. NULL is every default: a warning
 *   in the deploy log, no block, nothing ignored — so every existing project
 *   deploys exactly as before.
 *
 * The example files themselves are never stored: they are read from the
 * checkout, names only.
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const columns = new Set(tables.find((t) => t.name === "projects")?.columns.map((c) => c.name) ?? []);
  if (!columns.has("env_check")) {
    await db.schema.alterTable("projects").addColumn("env_check", "text").execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("projects").dropColumn("env_check").execute();
}
