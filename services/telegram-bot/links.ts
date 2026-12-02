import crypto from "node:crypto";
import { getDb, nowIso } from "@/lib/db";
import { LINK_CODE_TTL_MS } from "@/lib/notify-actions";
import { generateId } from "@/lib/utils";

/**
 * Who a Telegram account is on this panel (migration 061).
 *
 * A person links their own account from Account › Telegram: the page asks for
 * a code, valid ten minutes and kept only as its sha256 (a row of
 * `notify_actions` of kind `link`), and opens `t.me/<bot>?start=<code>`;
 * Telegram hands the code to the bot with the person's numeric id, which is
 * the one thing a message cannot fake. One Telegram account is one person on
 * a channel, and the other way round: a new link replaces the old ones.
 */

export interface TelegramLink {
  id: string;
  channelId: string;
  userId: string;
  tgUserId: string;
  tgUsername: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

function fromRow(row: {
  id: string;
  channel_id: string;
  user_id: string;
  tg_user_id: string;
  tg_username: string | null;
  created_at: string;
  last_used_at: string | null;
}): TelegramLink {
  return {
    id: row.id,
    channelId: row.channel_id,
    userId: row.user_id,
    tgUserId: row.tg_user_id,
    tgUsername: row.tg_username,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

/** A new code for this person and this bot; the ones they asked for before stop working. */
export async function createLinkCode(userId: string, channelId: string): Promise<{ code: string; expiresAt: string }> {
  const db = await getDb();
  await db.deleteFrom("notify_actions").where("kind", "=", "link").where("user_id", "=", userId).where("used_at", "is", null).execute();
  const code = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS).toISOString();
  await db
    .insertInto("notify_actions")
    .values({ id: sha256(code), kind: "link", asks: 0, user_id: userId, channel_id: channelId, expires_at: expiresAt, created_at: nowIso() })
    .execute();
  return { code, expiresAt };
}

/** The account a code links, taken once: null when it is unknown, used, expired or another bot's. */
export async function takeLinkCode(code: string, channelId: string): Promise<string | null> {
  const db = await getDb();
  const id = sha256(code);
  const now = nowIso();
  const taken = await db
    .updateTable("notify_actions")
    .set({ used_at: now })
    .where("id", "=", id)
    .where("kind", "=", "link")
    .where("channel_id", "=", channelId)
    .where("used_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  if (Number(taken.numUpdatedRows ?? 0) === 0) return null;
  const row = await db.selectFrom("notify_actions").select("user_id").where("id", "=", id).executeTakeFirst();
  return row?.user_id ?? null;
}

/** Link a Telegram account to a person, replacing whatever either was linked to on this channel. */
export async function linkAccount(channelId: string, userId: string, tg: { id: string; username: string | null }): Promise<TelegramLink> {
  const db = await getDb();
  const now = nowIso();
  const id = generateId();
  await db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("telegram_links")
      .where("channel_id", "=", channelId)
      .where((eb) => eb.or([eb("user_id", "=", userId), eb("tg_user_id", "=", tg.id)]))
      .execute();
    await trx
      .insertInto("telegram_links")
      .values({ id, channel_id: channelId, user_id: userId, tg_user_id: tg.id, tg_username: tg.username, created_at: now, last_used_at: now })
      .execute();
  });
  return { id, channelId, userId, tgUserId: tg.id, tgUsername: tg.username, createdAt: now, lastUsedAt: now };
}

export async function linkOf(channelId: string, tgUserId: string): Promise<TelegramLink | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("telegram_links")
    .selectAll()
    .where("channel_id", "=", channelId)
    .where("tg_user_id", "=", tgUserId)
    .executeTakeFirst();
  return row ? fromRow(row) : null;
}

/** A person's link on a channel, or on any when none is named. */
export async function linkOfUser(userId: string, channelId?: string | null): Promise<TelegramLink | null> {
  const db = await getDb();
  let query = db.selectFrom("telegram_links").selectAll().where("user_id", "=", userId);
  if (channelId) query = query.where("channel_id", "=", channelId);
  const row = await query.orderBy("created_at", "desc").limit(1).executeTakeFirst();
  return row ? fromRow(row) : null;
}

/** Every link of a person, gone. How many there were. */
export async function unlinkUser(userId: string): Promise<number> {
  const db = await getDb();
  const result = await db.deleteFrom("telegram_links").where("user_id", "=", userId).executeTakeFirst();
  return Number(result.numDeletedRows ?? 0);
}

/**
 * Every link of a person and every code they asked for that is still unused,
 * gone, because their sessions or their credentials were just revoked: a new
 * password, «esci da tutti», two-step sign-in turned on or off, the account
 * disabled. Whoever holds a linked Telegram account acts as them from the
 * chat, and a link is no session: left alone, one made by someone who once had
 * the password would outlive the change meant to shut them out, and a code
 * they asked for would make another. How many links there were.
 */
export async function revokeTelegramLinks(userId: string): Promise<number> {
  const db = await getDb();
  await db.deleteFrom("notify_actions").where("kind", "=", "link").where("user_id", "=", userId).where("used_at", "is", null).execute();
  return unlinkUser(userId);
}

export async function touchLink(id: string): Promise<void> {
  const db = await getDb();
  await db.updateTable("telegram_links").set({ last_used_at: nowIso() }).where("id", "=", id).execute();
}

/** The username Telegram gave, kept in step: people change them. */
export async function renameLink(id: string, username: string | null): Promise<void> {
  const db = await getDb();
  await db.updateTable("telegram_links").set({ tg_username: username }).where("id", "=", id).execute();
}
