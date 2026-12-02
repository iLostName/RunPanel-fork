import crypto from "crypto";
import { getDb, nowIso } from "@/lib/db";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import type { ProjectBadgesTable } from "@/lib/db/schema";
import { DEFAULT_BADGE_SETTINGS, badgeSettingsOf, restoreNeedsFreshToken, type BadgeSettings } from "@/lib/badge";

export { DEFAULT_BADGE_SETTINGS, badgeSettingsOf, type BadgeSettings };

/**
 * A project's badges in the store: whether each is on, in which words, and
 * the secret of their address.
 *
 * The secret is stored twice, as the cron checks' is (migration 062): its
 * hash, which a request is looked up by, and the secret itself sealed for the
 * purpose "badge", so the settings can show the address again. What the
 * database's comparison could reveal about a guess is a hash, never the secret.
 */

/** The address's secret: 16 random bytes, 22 characters of base64url. */
export function newBadgeToken(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export function hashBadgeToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function openBadgeToken(sealed: string): string | null {
  return tryDecrypt(sealed, "badge");
}

export async function readBadges(projectId: string): Promise<ProjectBadgesTable | null> {
  const db = await getDb();
  return (await db.selectFrom("project_badges").selectAll().where("project_id", "=", projectId).executeTakeFirst()) ?? null;
}

/**
 * The badges an address names, or null. Looked up by the secret's hash, then
 * the hashes compared in constant time.
 */
export async function badgesByToken(token: string): Promise<ProjectBadgesTable | null> {
  const hash = hashBadgeToken(token);
  const db = await getDb();
  const row = await db.selectFrom("project_badges").selectAll().where("token_hash", "=", hash).executeTakeFirst();
  if (!row) return null;
  const stored = Buffer.from(row.token_hash, "hex");
  const given = Buffer.from(hash, "hex");
  if (stored.length !== given.length || !crypto.timingSafeEqual(stored, given)) return null;
  // A project in the trash shows nothing: the same 404 as badges switched off.
  const project = await db.selectFrom("projects").select("trashed_at").where("id", "=", row.project_id).executeTakeFirst();
  return project && !project.trashed_at ? row : null;
}

/**
 * What the settings asked for, over what is stored. The row, and with it the
 * secret, is made at the first save: a project nobody touched has none.
 */
export async function saveBadges(projectId: string, patch: Partial<BadgeSettings>): Promise<ProjectBadgesTable> {
  const db = await getDb();
  const now = nowIso();
  return db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom("project_badges").selectAll().where("project_id", "=", projectId).executeTakeFirst();
    const next = { ...badgeSettingsOf(current), ...patch };
    const columns = {
      deploy: next.deploy ? 1 : 0,
      uptime: next.uptime ? 1 : 0,
      uptime_period: next.uptimePeriod,
      lang: next.lang,
      updated_at: now,
    };
    if (current) {
      await trx.updateTable("project_badges").set(columns).where("project_id", "=", projectId).execute();
      return { ...current, ...columns };
    }
    const token = newBadgeToken();
    const row: ProjectBadgesTable = {
      project_id: projectId,
      token_hash: hashBadgeToken(token),
      token_sealed: encrypt(token, "badge"),
      ...columns,
      created_at: now,
    };
    await trx.insertInto("project_badges").values(row).execute();
    return row;
  });
}

/**
 * A new secret: every address given out so far stops working, at once. A
 * project with no row gets one, every badge off.
 */
export async function rotateBadgeToken(projectId: string): Promise<ProjectBadgesTable> {
  const db = await getDb();
  const now = nowIso();
  const token = newBadgeToken();
  const secret = { token_hash: hashBadgeToken(token), token_sealed: encrypt(token, "badge"), updated_at: now };
  return db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom("project_badges").selectAll().where("project_id", "=", projectId).executeTakeFirst();
    if (current) {
      await trx.updateTable("project_badges").set(secret).where("project_id", "=", projectId).execute();
      return { ...current, ...secret };
    }
    const settings = badgeSettingsOf(null);
    const row: ProjectBadgesTable = {
      project_id: projectId,
      ...secret,
      deploy: settings.deploy ? 1 : 0,
      uptime: settings.uptime ? 1 : 0,
      uptime_period: settings.uptimePeriod,
      lang: settings.lang,
      created_at: now,
    };
    await trx.insertInto("project_badges").values(row).execute();
    return row;
  });
}

/**
 * What a project's configuration backup carries of its badges: the settings
 * (`badgeSettingsOf`), never the secret or its hash. Null when the project has
 * no row.
 */
export async function exportedBadges(projectId: string): Promise<BadgeSettings | null> {
  const row = await readBadges(projectId);
  return row ? badgeSettingsOf(row) : null;
}

/**
 * An archive's settings put back. Null — the project had no row — is every
 * badge off. A restore that switches the badges on gets a fresh address
 * (`restoreNeedsFreshToken`); one that finds a badge already on keeps the
 * address it serves. Says whether the address is new.
 */
export async function restoreBadges(projectId: string, settings: BadgeSettings | null): Promise<{ freshAddress: boolean }> {
  const current = await readBadges(projectId);
  const next = settings ?? DEFAULT_BADGE_SETTINGS;
  if (!current && settings === null) return { freshAddress: false };
  const fresh = restoreNeedsFreshToken(current ? badgeSettingsOf(current) : null, next);
  if (fresh && current) await rotateBadgeToken(projectId);
  // A project with no row gets one here, with a secret of its own.
  await saveBadges(projectId, next);
  return { freshAddress: fresh };
}
