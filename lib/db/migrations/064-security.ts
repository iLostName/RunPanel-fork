import { Kysely } from "kysely";

/**
 * The security check of the server (Salute › Sicurezza): the risks the owner
 * accepted. See `lib/host-security.ts` and `services/host-security/`.
 *
 * `security_acks` — one row per accepted risk:
 *   check_id    which check: `ports`, `ssh-password`, … (`SECURITY_CHECKS`)
 *   subject     what inside it: `tcp/5432`, `project:<id>`, or '' for the
 *               whole check. NOT NULL, so the pair is unique on Postgres too,
 *               where two NULLs would not collide
 *   note        why, in the owner's words
 *   user_id     who accepted it; no foreign key, like `created_by` elsewhere:
 *               the risk stays accepted when the account goes
 *
 * The last report is not a table: it is one JSON value in `settings`
 * (`security_report`), replaced at every check, so it survives a restart.
 *
 * Checked first, so the migration runs again over a store that already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("security_acks")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("check_id", "text", (col) => col.notNull())
    .addColumn("subject", "text", (col) => col.notNull().defaultTo(""))
    .addColumn("note", "text")
    .addColumn("user_id", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("idx_security_acks_check_subject")
    .ifNotExists()
    .unique()
    .on("security_acks")
    .columns(["check_id", "subject"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_security_acks_check_subject").ifExists().execute();
  await db.schema.dropTable("security_acks").ifExists().execute();
}
