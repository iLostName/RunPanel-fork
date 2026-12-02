import crypto from "crypto";
import bcrypt from "bcryptjs";
import { cookies, headers } from "next/headers";

import { HDR_API_TOKEN_MARK, TOKEN_SESSION_PREFIX, isApiTokenMark, lookupApiToken, readBearer } from "./api-tokens";
import { verifySignedHeaders } from "./cluster-auth";
import { HDR_BROWSER, HDR_MEMBER, HDR_SIGNATURE, isBrowserMark } from "./cluster-sign";
import { sessionCookieSecure } from "./cookie-security";
import { getDb, rowCount } from "./db";
import { getSetting } from "./settings";
import { generateId } from "./utils";
import { authzEvents } from "@/services/events";
import { revokeTelegramLinks } from "@/services/telegram-bot/links";

export const SESSION_COOKIE = "runpanel_session";
const SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7 days

/** Only the hash is stored, so a database copy cannot be replayed as a cookie. */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// --- Password ---

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Compared against when no account matched, so a wrong email costs the same
 * bcrypt round as a wrong password and response time does not say which
 * addresses exist.
 */
const DUMMY_HASH = bcrypt.hashSync("runpanel-no-such-user", 12);

export async function verifyPasswordOrDummy(password: string, hash: string | null): Promise<boolean> {
  const ok = await bcrypt.compare(password, hash ?? DUMMY_HASH);
  return ok && hash !== null;
}

// --- Session ---

export interface SessionUser {
  id: string;
  /** Null only for the owner migrated from the single password, until they set one. */
  email: string | null;
  isOwner: boolean;
}

export interface SessionInfo {
  sessionId: string;
  user: SessionUser;
  /** Set when the request signed in with an API token rather than a cookie. */
  apiToken?: { id: string; access: "read" | "full" };
  /**
   * A request another panel forwarded for someone signed in there with the
   * browser, which it marked so (`HDR_BROWSER` in lib/cluster-sign.ts).
   */
  forwardedFromBrowser?: true;
}

/**
 * Whether a person is behind this session with a browser: a session cookie
 * of this panel, or a request another panel forwarded for one and marked so.
 * Never an API token, never MCP (which acts with one), never a call a panel
 * makes for itself. What only a browser may do — deleting for good from the
 * trash — asks this.
 */
export function isBrowserSession(session: SessionInfo): boolean {
  if (session.apiToken) return false;
  if (isClusterSession(session.sessionId)) return session.forwardedFromBrowser === true;
  return true;
}

function generateToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * Sessions are rows, not a singleton.
 *
 * The panel previously kept one `session_token` in the settings table, so
 * signing in anywhere signed you out everywhere else, and there was no way to
 * revoke one device without revoking all of them. Each row now belongs to a
 * user (migration 023).
 */
export async function createSession(userId: string, meta: { userAgent?: string; ip?: string } = {}): Promise<string> {
  const token = generateToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE * 1000).toISOString();

  const db = await getDb();
  await db
    .insertInto("sessions")
    .values({
      id: generateId(),
      token_hash: hashToken(token),
      user_id: userId,
      user_agent: meta.userAgent?.slice(0, 255) ?? null,
      ip: meta.ip?.slice(0, 64) ?? null,
      created_at: now.toISOString(),
      last_seen_at: now.toISOString(),
      expires_at: expiresAt,
    })
    .execute();

  // Opportunistic tidy-up: expired rows have no other reaper.
  await db.deleteFrom("sessions").where("expires_at", "<", now.toISOString()).execute();

  // `Secure` follows the scheme the browser is on: see lib/cookie-security.ts.
  const requestHeaders = await headers();
  const secure = sessionCookieSecure({
    production: process.env.NODE_ENV === "production",
    origin: requestHeaders.get("origin"),
    forwardedProto: requestHeaders.get("x-forwarded-proto"),
  });

  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    maxAge: SESSION_MAX_AGE,
    path: "/",
  });

  return token;
}

/**
 * The session a cookie value names, with its user, or null.
 *
 * A session of a disabled account, or one no account owns (a row from before
 * migration 023 on a store that had no password yet), is not a session.
 */
async function lookupSession(token: string, touch: boolean): Promise<SessionInfo | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("sessions")
    .innerJoin("users", "users.id", "sessions.user_id")
    .select([
      "sessions.id as session_id",
      "sessions.expires_at",
      "sessions.last_seen_at",
      "users.id as user_id",
      "users.email",
      "users.is_owner",
      "users.disabled",
    ])
    .where("sessions.token_hash", "=", hashToken(token))
    .executeTakeFirst();

  if (!row || row.disabled === 1) return null;

  if (new Date(row.expires_at) < new Date()) {
    await db.deleteFrom("sessions").where("id", "=", row.session_id).execute();
    return null;
  }

  // Throttled: without this every request would write a row.
  if (touch && Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
    await db
      .updateTable("sessions")
      .set({ last_seen_at: new Date().toISOString() })
      .where("id", "=", row.session_id)
      .execute();
  }

  return {
    sessionId: row.session_id,
    user: { id: row.user_id, email: row.email, isOwner: row.is_owner === 1 },
  };
}

/**
 * Whether a cookie value names a live session, without recording a visit.
 *
 * Split out for `proxy.ts`, which runs before the route handlers and has a
 * `NextRequest` rather than the `cookies()` store. Leaving `last_seen_at` alone
 * keeps the write on the request path it was already on, instead of doubling it.
 */
export async function isSessionTokenValid(token: string | undefined | null): Promise<boolean> {
  if (!token) return false;
  try {
    return (await lookupSession(token, false)) !== null;
  } catch {
    return false;
  }
}

/**
 * Whether a cookie value names a live session of the owner, without recording
 * a visit: `proxy.ts` asks it for the one page outside the panel that has an
 * owner-only view, the status page's preview.
 */
export async function isOwnerSessionToken(token: string | undefined | null): Promise<boolean> {
  if (!token) return false;
  try {
    return (await lookupSession(token, false))?.user.isOwner === true;
  } catch {
    return false;
  }
}

export async function getSession(): Promise<SessionInfo | null> {
  try {
    const requestHeaders = await headers();
    if (requestHeaders.get(HDR_MEMBER)) return await clusterSession(requestHeaders);

    const bearer = readBearer((name) => requestHeaders.get(name));
    if (bearer) return await tokenSession(bearer, requestHeaders.get(HDR_API_TOKEN_MARK));

    const cookieStore = await cookies();
    const token = cookieStore.get(SESSION_COOKIE)?.value;
    if (!token) return null;
    return await lookupSession(token, true);
  } catch {
    return null;
  }
}

/**
 * A request forwarded by another panel of the cluster acts for one of the
 * replicated users: the signed headers name the member and the user, and the
 * user is read from the local copy of the directory. The synthetic session id
 * tells streams there is no `sessions` row to watch.
 */
async function clusterSession(requestHeaders: { get(name: string): string | null }): Promise<SessionInfo | null> {
  const caller = await verifySignedHeaders((name) => requestHeaders.get(name));
  if (!caller?.userId) return null;
  const db = await getDb();
  const user = await db
    .selectFrom("users")
    .select(["id", "email", "is_owner", "disabled"])
    .where("id", "=", caller.userId)
    .executeTakeFirst();
  if (!user || user.disabled === 1) return null;
  const signature = requestHeaders.get(HDR_SIGNATURE) ?? "";
  const fromBrowser = isBrowserMark(caller.secret, signature, requestHeaders.get(HDR_BROWSER));
  return {
    sessionId: `cluster:${caller.member.id}`,
    user: { id: user.id, email: user.email, isOwner: user.is_owner === 1 },
    ...(fromBrowser ? { forwardedFromBrowser: true as const } : {}),
  };
}

/**
 * A request that signed in with an API token. Only accepted with the mark
 * `proxy.ts` sets after checking the token itself and its `read` limit, so a
 * route the proxy does not cover never takes a token for a session.
 */
async function tokenSession(token: string, mark: string | null): Promise<SessionInfo | null> {
  const info = await lookupApiToken(token, true);
  if (!info || !isApiTokenMark(info.tokenHash, mark)) return null;
  return {
    sessionId: `${TOKEN_SESSION_PREFIX}${info.id}`,
    user: info.user,
    apiToken: { id: info.id, access: info.access },
  };
}

export function isClusterSession(sessionId: string | undefined): boolean {
  return sessionId !== undefined && sessionId.startsWith("cluster:");
}

/**
 * Whether a browser session was opened in the last `ms` — that is, whoever
 * holds it has just signed in, with every step the account asks for.
 *
 * The stand-in for "type your current password" where there is none: an
 * account that signs in only with GitHub choosing its first password. A
 * session left open on a shared machine is old by then. A token or a cluster
 * call has no row here, so it is never fresh.
 */
export async function isFreshSession(sessionId: string, ms: number): Promise<boolean> {
  const db = await getDb();
  const row = await db.selectFrom("sessions").select("created_at").where("id", "=", sessionId).executeTakeFirst();
  return row !== undefined && Date.now() - new Date(row.created_at).getTime() <= ms;
}

export async function destroySession(): Promise<void> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;

  if (token) {
    const db = await getDb();
    const row = await db
      .deleteFrom("sessions")
      .where("token_hash", "=", hashToken(token))
      .returning(["id", "user_id"])
      .executeTakeFirst();
    if (row?.user_id) authzEvents.emit(row.user_id, { type: "session-revoked", sessionId: row.id });
  }

  cookieStore.delete(SESSION_COOKIE);
}

/** Revoke one session by id. Returns whose it was, or null if there was none. */
export async function revokeSession(sessionId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .deleteFrom("sessions")
    .where("id", "=", sessionId)
    .returning(["id", "user_id"])
    .executeTakeFirst();
  if (!row) return null;
  if (row.user_id) authzEvents.emit(row.user_id, { type: "session-revoked", sessionId: row.id });
  return row.user_id ?? null;
}

/**
 * Sign a user out everywhere, except optionally the session doing it. Used
 * after a password change, a reset, «esci da tutti», or when an account is
 * disabled. Everywhere includes the Telegram bot: a linked chat acts as the
 * person just as a session does, so its link goes too, even when the session
 * doing it is kept.
 */
export async function destroyUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
  const db = await getDb();
  let query = db.deleteFrom("sessions").where("user_id", "=", userId);
  if (exceptSessionId) query = query.where("id", "!=", exceptSessionId);
  const result = await query.executeTakeFirst();
  await revokeTelegramLinks(userId);
  authzEvents.emit(userId, { type: "user-changed" });
  return rowCount(result);
}

/** Sessions of one user, or of everyone when `userId` is omitted. */
export async function listSessions(userId?: string) {
  const db = await getDb();
  let query = db
    .selectFrom("sessions")
    .leftJoin("users", "users.id", "sessions.user_id")
    .select([
      "sessions.id",
      "sessions.user_id",
      "users.email",
      "sessions.user_agent",
      "sessions.ip",
      "sessions.created_at",
      "sessions.last_seen_at",
      "sessions.expires_at",
    ])
    .orderBy("sessions.last_seen_at", "desc");
  if (userId) query = query.where("sessions.user_id", "=", userId);
  return query.execute();
}

// --- First run ---

/**
 * No owner yet: the setup form is what the login page shows. An install that
 * joined a cluster has no owner of its own — the accounts come from the
 * directory — so membership counts as set up too.
 */
export async function isFirstRun(): Promise<boolean> {
  const db = await getDb();
  const owner = await db.selectFrom("users").select("id").where("is_owner", "=", 1).executeTakeFirst();
  if (owner !== undefined) return false;
  return (await getSetting("cluster_id")) === null;
}
