import { Kysely } from "kysely";

/**
 * Acting from a notification: the buttons of a push and of a Telegram
 * message, and the people who may talk to the bot. See `lib/notify-actions.ts`,
 * `services/notify/actions.ts` and `services/telegram-bot/`.
 *
 * `notify_actions` — one row per button that does something, and per code
 * that links a Telegram account:
 *   id              16 random characters, signed in the token that travels
 *                   (`<id>.<mac>`); for a link code, the code's sha256 in hex,
 *                   so the code itself is never stored
 *   kind            'restart' | 'rollback' | 'deploy' | 'ci-deploy' | 'link'
 *   asks            0 | 1: on Telegram, pressing it first asks «Sì / Annulla»
 *                   (a rollback, a deploy over a red CI); the «Sì» is a row of
 *                   its own with 0, bound to whoever pressed
 *   parent_id       the button a «Sì» confirms, taken with it: two people
 *                   confirming the same rollback run it once
 *   user_id         whose it is: the account of the device a push went to, or
 *                   whoever pressed for a confirmation. NULL for a message in
 *                   a chat, where whoever presses decides, with their own
 *                   permissions
 *   project_id, deployment_id, commit_sha   what it acts on
 *   channel_id, chat_id, message_id         where a Telegram button lives
 *   notification_id the notification it came with
 *   expires_at      60 minutes for an alert's buttons, 2 for a confirmation,
 *                   10 for a link code
 *   used_at, used_by  single use: taken with a conditional UPDATE
 *   result          'ok' | 'failed' once a restart is over, for a push that
 *                   asks how it went
 *
 * `telegram_links` — who a Telegram account is on this panel, per channel:
 * unique both ways, so one person is one account and one account one person.
 * Both go with the channel and with the user.
 *
 * `notification_channels.bot_offset`, `bot_seen_at`, `bot_error` — the bot of
 * the one channel with commands on: the next update to read, the last answer
 * from Telegram, and what went wrong, in words and without the token.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("notify_actions")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("asks", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("parent_id", "text")
    .addColumn("user_id", "text", (col) => col.references("users.id").onDelete("cascade"))
    .addColumn("project_id", "text", (col) => col.references("projects.id").onDelete("cascade"))
    .addColumn("deployment_id", "text")
    .addColumn("commit_sha", "text")
    .addColumn("channel_id", "text", (col) => col.references("notification_channels.id").onDelete("cascade"))
    .addColumn("chat_id", "text")
    .addColumn("message_id", "text")
    .addColumn("notification_id", "text")
    .addColumn("expires_at", "text", (col) => col.notNull())
    .addColumn("used_at", "text")
    .addColumn("used_by", "text")
    .addColumn("result", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();
  await db.schema.createIndex("idx_notify_actions_expires").ifNotExists().on("notify_actions").column("expires_at").execute();

  await db.schema
    .createTable("telegram_links")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("channel_id", "text", (col) => col.notNull().references("notification_channels.id").onDelete("cascade"))
    .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
    .addColumn("tg_user_id", "text", (col) => col.notNull())
    .addColumn("tg_username", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("last_used_at", "text")
    .execute();
  await db.schema
    .createIndex("idx_telegram_links_tg")
    .ifNotExists()
    .unique()
    .on("telegram_links")
    .columns(["channel_id", "tg_user_id"])
    .execute();
  await db.schema
    .createIndex("idx_telegram_links_user")
    .ifNotExists()
    .unique()
    .on("telegram_links")
    .columns(["channel_id", "user_id"])
    .execute();

  const tables = await db.introspection.getTables();
  const channels = new Set(tables.find((t) => t.name === "notification_channels")?.columns.map((c) => c.name) ?? []);
  if (!channels.has("bot_offset")) await db.schema.alterTable("notification_channels").addColumn("bot_offset", "bigint").execute();
  if (!channels.has("bot_seen_at")) await db.schema.alterTable("notification_channels").addColumn("bot_seen_at", "text").execute();
  if (!channels.has("bot_error")) await db.schema.alterTable("notification_channels").addColumn("bot_error", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("telegram_links").ifExists().execute();
  await db.schema.dropTable("notify_actions").ifExists().execute();
  await db.schema.alterTable("notification_channels").dropColumn("bot_error").execute();
  await db.schema.alterTable("notification_channels").dropColumn("bot_seen_at").execute();
  await db.schema.alterTable("notification_channels").dropColumn("bot_offset").execute();
}
