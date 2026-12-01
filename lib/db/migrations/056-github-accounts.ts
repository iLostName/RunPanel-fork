import { Kysely } from "kysely";

/**
 * More than one GitHub account — see `services/github-accounts.ts`.
 *
 * Until now the panel held one token, the shared setting `github_token`, and
 * every clone, webhook and branch list went through it: repositories of a
 * second account, or of an organisation the first one is not in, were out of
 * reach. Each connected account is now a row.
 *
 *   id          GitHub's numeric user id, as decimal text. The account's own
 *               identity rather than one made up here: the same account added
 *               on two servers of a cluster is one row on both, and a login
 *               renamed on GitHub changes nothing.
 *   login       the name GitHub shows, refreshed whenever the token is checked
 *   name        the profile's display name, when it has one
 *   avatar_url  for the list; never fetched by the server
 *   token       AES-256-GCM ciphertext, like every credential in the store
 *   scopes      what GitHub reported in X-OAuth-Scopes when the token was
 *               checked; NULL for a fine-grained token, which reports none
 *   is_default  0 | 1 — the account used when nothing else decides
 *
 * And `projects.github_account_id`: the account a project goes through. NULL
 * is automatic (the account whose login owns the repository, else the
 * default), which is what every project created before this migration gets.
 * No foreign key: a removed account leaves its projects on automatic, which
 * the readers already handle, and SQLite cannot add one to a populated table.
 *
 * The legacy `github_token` setting is left where it is. It keeps the default
 * account's token, so a server of the cluster still on an older release, or a
 * panel rolled back, clones exactly as before; a token found there that no row
 * holds is adopted as an account the first time the GitHub page is opened.
 *
 * Checked before each step, like every migration here, so it can run again.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("github_accounts")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("login", "text", (col) => col.notNull())
    .addColumn("name", "text")
    .addColumn("avatar_url", "text")
    .addColumn("token", "text", (col) => col.notNull())
    .addColumn("scopes", "text")
    .addColumn("is_default", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  const tables = await db.introspection.getTables();
  const existing = new Set(tables.find((t) => t.name === "projects")?.columns.map((c) => c.name) ?? []);
  if (!existing.has("github_account_id")) {
    await db.schema.alterTable("projects").addColumn("github_account_id", "text").execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("projects").dropColumn("github_account_id").execute();
  await db.schema.dropTable("github_accounts").ifExists().execute();
}
