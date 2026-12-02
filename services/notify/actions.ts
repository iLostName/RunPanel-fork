import crypto from "node:crypto";
import { purposeKey } from "@/lib/crypto";
import { getDb, nowIso } from "@/lib/db";
import type { NotifyActionsTable } from "@/lib/db/schema";
import { actionState, actionToken, parseActionToken, type ActionKind, type ActionState } from "@/lib/notify-actions";

/**
 * The buttons on notifications, as rows: made when a notification leaves,
 * taken once when pressed (`lib/notify-actions.ts` decides which buttons there
 * are and the words around them; `run-action.ts` what pressing one does).
 *
 * A token is `<id>.<mac>`: sixteen random characters and an HMAC-SHA256 of
 * them, cut to sixteen bytes, with a key derived from the panel's for this
 * use alone. A forged or mistyped token is refused before the store is asked,
 * so guessing costs nothing but the attempt; one that is real works once,
 * before it expires, and — when it is someone's — only for them.
 */

const PURPOSE = "notify-actions";

function macOf(id: string): string {
  return crypto.createHmac("sha256", purposeKey(PURPOSE)).update(id).digest().subarray(0, 16).toString("base64url");
}

export type ActionRecord = NotifyActionsTable;

export interface MintInput {
  kind: Exclude<ActionKind, "link">;
  ttlMs: number;
  userId?: string | null;
  projectId: string;
  deploymentId?: string | null;
  commitSha?: string | null;
  channelId?: string | null;
  chatId?: string | null;
  notificationId?: string | null;
  /** On Telegram: pressing it asks «Sì / Annulla» first. */
  asks?: boolean;
  /** The button this one confirms. */
  parentId?: string | null;
}

/** A new button: its row, and the token that travels. */
export async function mintAction(input: MintInput): Promise<{ id: string; token: string; expiresAt: string }> {
  const id = crypto.randomBytes(12).toString("base64url");
  const expiresAt = new Date(Date.now() + input.ttlMs).toISOString();
  const db = await getDb();
  await db
    .insertInto("notify_actions")
    .values({
      id,
      kind: input.kind,
      asks: input.asks ? 1 : 0,
      parent_id: input.parentId ?? null,
      user_id: input.userId ?? null,
      project_id: input.projectId,
      deployment_id: input.deploymentId ?? null,
      commit_sha: input.commitSha ?? null,
      channel_id: input.channelId ?? null,
      chat_id: input.chatId ?? null,
      message_id: null,
      notification_id: input.notificationId ?? null,
      expires_at: expiresAt,
      used_at: null,
      used_by: null,
      result: null,
      created_at: nowIso(),
    })
    .execute();
  void purgeExpiredActions();
  return { id, token: actionToken(id, macOf(id)), expiresAt };
}

/** The row a token stands for, when its signature holds; null for anything forged, mistyped, or gone. */
export async function readAction(token: string): Promise<ActionRecord | null> {
  const parsed = parseActionToken(token);
  if (!parsed) return null;
  const expected = Buffer.from(macOf(parsed.id));
  const given = Buffer.from(parsed.mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  const db = await getDb();
  const row = await db.selectFrom("notify_actions").selectAll().where("id", "=", parsed.id).executeTakeFirst();
  return row && row.kind !== "link" ? row : null;
}

export function stateOf(record: ActionRecord, now = Date.now()): ActionState {
  return actionState(record, now);
}

/** Take a button for one use: true for the one caller that got it, false if it was used or expired first. */
export async function claimAction(id: string, userId: string): Promise<boolean> {
  const db = await getDb();
  const now = nowIso();
  const result = await db
    .updateTable("notify_actions")
    .set({ used_at: now, used_by: userId })
    .where("id", "=", id)
    .where("used_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

/** Give a button back: the operation it started was refused before doing anything. */
export async function releaseAction(id: string): Promise<void> {
  const db = await getDb();
  await db.updateTable("notify_actions").set({ used_at: null, used_by: null }).where("id", "=", id).execute();
}

/** How a restart asked from a notification ended, for the device that asks. */
export async function recordActionResult(id: string, result: "ok" | "failed"): Promise<void> {
  try {
    const db = await getDb();
    await db.updateTable("notify_actions").set({ result }).where("id", "=", id).execute();
  } catch (err) {
    console.error("[notify] Esito dell'azione non salvato:", err instanceof Error ? err.message : err);
  }
}

/** Where a Telegram button ended up, once the message is sent. */
export async function attachMessage(ids: readonly string[], messageId: string): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  await db.updateTable("notify_actions").set({ message_id: messageId }).where("id", "in", [...ids]).execute();
}

const globalRef = globalThis as typeof globalThis & { __runpanelActionsPurgedAt?: number };

/**
 * Buttons a day past their end go. On the write path, at most once an hour,
 * like the notification centre's own purge: a panel that sends nothing has
 * nothing to tidy.
 */
export async function purgeExpiredActions(now = Date.now()): Promise<void> {
  if (globalRef.__runpanelActionsPurgedAt && now - globalRef.__runpanelActionsPurgedAt < 3_600_000) return;
  globalRef.__runpanelActionsPurgedAt = now;
  try {
    const db = await getDb();
    await db.deleteFrom("notify_actions").where("expires_at", "<", new Date(now - 86_400_000).toISOString()).execute();
  } catch (err) {
    console.error("[notify] Pulizia dei bottoni scaduti non riuscita:", err instanceof Error ? err.message : err);
  }
}

