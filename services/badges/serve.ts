import crypto from "crypto";
import { getDb } from "@/lib/db";
import {
  BADGE_MEMBERS_TTL_MS,
  BADGE_MEMBER_IN_FLIGHT_MAX,
  BADGE_MISS_RATE,
  NOT_A_DEPLOY,
  UNAVAILABLE_TEXT,
  badgeText,
  deployBadgeState,
  isBadgeFile,
  isBadgeTokenShape,
  isMemberIdShape,
  readBadgeValue,
  renderBadge,
  type BadgeFile,
  type BadgeValue,
} from "@/lib/badge";
import type { ProjectBadgesTable } from "@/lib/db/schema";
import { InFlightLimit, MemoryRateLimit } from "@/lib/memory-rate-limit";
import { signedFetch } from "../cluster/client";
import { clusterState, listMembers } from "../cluster/state";
import { uptimeSummary } from "../uptime/summary";
import { badgeSettingsOf, badgesByToken, hashBadgeToken } from "./store";

/**
 * What a badge's address answers: the picture, from the store or from the
 * server of the cluster that holds the project.
 *
 * Anyone can ask, as often as they like, so a request costs at most one look
 * at memory: the answer for each (server, secret, file) is kept for a minute
 * in a map of at most `MAX_ENTRIES`, misses included, and computed once
 * however many requests arrive while it is. A miss of the cache costs one
 * indexed read, plus the uptime summary for that badge — or, for a project of
 * another server, a signed call to it: at most `BADGE_MEMBER_IN_FLIGHT_MAX`
 * at once per server, past them the grey badge, and a server that does not
 * answer is an answer kept the minute like any other. A server that is not in
 * the cluster costs a look at the list of them, read every half minute. One
 * address may cost `BADGE_MISS_RATE` misses a minute; past them it gets the
 * grey badge until the minute turns. Nothing is written, and of who asked only
 * a count is kept, in memory, for that minute — `consumeRateLimit`, which
 * writes a row per call, is exactly what a public picture must not use.
 *
 * Every address that has no badge to show — an unknown secret, a badge off, a
 * deleted project, a file that is not one, a server that does not answer —
 * gets the same 404, byte for byte: a grey «non disponibile», cached a minute.
 */

const TTL_MS = 60_000;
const MAX_ENTRIES = 500;

/** Time for another server's headers, then its body. */
const HEADERS_TIMEOUT_MS = 4_000;
const BODY_TIMEOUT_MS = 3_000;

interface Entry {
  at: number;
  value: Promise<BadgeValue | null>;
}

/** The servers of the cluster as the badges need them: who this one is, and where the others are. */
interface Members {
  selfId: string;
  byId: Map<string, { id: string; url: string }>;
}

// On globalThis: the public routes and the settings route that empties it are bundled apart.
const globalRef = globalThis as typeof globalThis & {
  __runpanelBadges?: Map<string, Entry>;
  __runpanelBadgeMembers?: { at: number; value: Promise<Members | null> };
  __runpanelBadgeCalls?: InFlightLimit;
  __runpanelBadgeMisses?: MemoryRateLimit;
};

function cache(): Map<string, Entry> {
  return (globalRef.__runpanelBadges ??= new Map<string, Entry>());
}

const calls = () => (globalRef.__runpanelBadgeCalls ??= new InFlightLimit(BADGE_MEMBER_IN_FLIGHT_MAX));
const misses = () => (globalRef.__runpanelBadgeMisses ??= new MemoryRateLimit({ ...BADGE_MISS_RATE, maxKeys: 10_000 }));

/** After a change in the settings or a new secret: the next request reads the store again. */
export function invalidateBadges(): void {
  cache().clear();
  globalRef.__runpanelBadgeMembers = undefined;
}

/**
 * Whether one more answer the cache does not have may be computed for this
 * address this minute. Without a trusted proxy there is no address to tell
 * readers apart: they share one window, which a flood of made-up addresses
 * fills for everyone — a minute of grey badges, never a flood of reads and
 * calls.
 */
export function admitMiss(ip: string | null, now: number): boolean {
  return misses().hit(ip ?? "?", now).allowed;
}

/** Every call to that server taken: the grey badge now, kept nowhere, so the next request asks again. */
class MemberBusy extends Error {}

function remember(key: string, compute: () => Promise<BadgeValue | null>, now: number, admit?: () => boolean): Promise<BadgeValue | null> {
  const map = cache();
  const hit = map.get(key);
  if (hit && now - hit.at < TTL_MS && now >= hit.at) return hit.value;
  // A miss is a read of the store or a call to another server: past what the
  // address may cost this minute, the grey badge, and nothing kept.
  if (admit && !admit()) return Promise.resolve(null);

  const value = compute().catch(() => {
    // A store that hiccuped, or a server with every call taken, is not an
    // answer worth keeping for a minute.
    if (map.get(key)?.value === value) map.delete(key);
    return null;
  });
  map.delete(key);
  map.set(key, { at: now, value });
  // Insertion order is age order: past the cap the oldest go.
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return value;
}

/** The value of one badge of a project of this server, from its row. */
export async function badgeValueOf(row: ProjectBadgesTable, file: BadgeFile, now = Date.now()): Promise<BadgeValue | null> {
  const settings = badgeSettingsOf(row);
  if (file === "deploy.svg") {
    if (!settings.deploy) return null;
    const db = await getDb();
    // The newest row that is a deploy: a push waiting for its CI, or one
    // skipped, is neither the last deploy nor stands in for it.
    const last = await db
      .selectFrom("deployments")
      .select("status")
      .where("project_id", "=", row.project_id)
      .where("status", "not in", [...NOT_A_DEPLOY])
      .orderBy("started_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return { file, state: deployBadgeState(last?.status), lang: settings.lang };
  }
  if (!settings.uptime) return null;
  // The figures of the project's uptime card. An app asleep is not asked
  // while it sleeps, so its sleep does not lower them.
  const summary = await uptimeSummary(row.project_id, now, 0);
  return {
    file,
    ratio: settings.uptimePeriod === "24h" ? summary.up24h : summary.up30d,
    period: settings.uptimePeriod,
    lang: settings.lang,
  };
}

/**
 * A badge of a project of this server, by its address's secret. `admit` is
 * asked only when the cache does not have the answer: the public route counts
 * those per address; another panel asking for its reader does not.
 */
export function localBadge(token: string, file: string, now = Date.now(), admit?: () => boolean): Promise<BadgeValue | null> {
  if (!isBadgeTokenShape(token) || !isBadgeFile(file)) return Promise.resolve(null);
  return remember(`:${hashBadgeToken(token)}:${file}`, async () => {
    const row = await badgesByToken(token);
    return row ? badgeValueOf(row, file, now) : null;
  }, now, admit);
}

async function readJson(res: Response): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), BODY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([res.json(), late]);
  } catch (err) {
    void res.body?.cancel().catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The servers of the cluster, read at most every half minute, so an address
 * that names one which is not there costs a look at memory: no read of the
 * store, and no place in the cache. Null when this panel is in no cluster.
 */
function knownMembers(now: number): Promise<Members | null> {
  const held = globalRef.__runpanelBadgeMembers;
  if (held && now - held.at < BADGE_MEMBERS_TTL_MS && now >= held.at) return held.value;
  const read = async (): Promise<Members | null> => {
    const state = await clusterState();
    if (!state) return null;
    const rows = await listMembers();
    return { selfId: state.selfId, byId: new Map(rows.map((row) => [row.id, { id: row.id, url: row.url }])) };
  };
  const entry = {
    at: now,
    value: read().catch(() => {
      // A store that hiccuped: read again by the next request, not in half a minute.
      if (globalRef.__runpanelBadgeMembers === entry) globalRef.__runpanelBadgeMembers = undefined;
      return null;
    }),
  };
  globalRef.__runpanelBadgeMembers = entry;
  return entry.value;
}

/**
 * A badge of a project of another server of the cluster, asked of that
 * server with a signed request (`/api/cluster/badge`) and rebuilt field by
 * field before it is drawn. A server that is not a member, does not answer,
 * or runs a release without the route: no badge, the grey 404.
 */
export async function remoteBadge(memberId: string, token: string, file: string, now = Date.now(), admit?: () => boolean): Promise<BadgeValue | null> {
  if (!isMemberIdShape(memberId) || !isBadgeTokenShape(token) || !isBadgeFile(file)) return null;
  const members = await knownMembers(now);
  if (!members) return null;
  const key = `${memberId}:${hashBadgeToken(token)}:${file}`;
  // An address made by another panel for a project of this one.
  if (memberId === members.selfId) {
    return remember(key, async () => {
      const row = await badgesByToken(token);
      return row ? badgeValueOf(row, file, now) : null;
    }, now, admit);
  }
  const member = members.byId.get(memberId);
  if (!member) return null;
  return remember(key, () => askMember(member, token, file), now, admit);
}

/**
 * One badge, asked of the server that holds it. A few calls to one server at
 * once at most, so made-up secrets never become a flood of signed calls: past
 * them the grey badge, kept nowhere. A server that does not answer in time is
 * an answer like a 404, kept the minute: asked again only then.
 */
async function askMember(member: { id: string; url: string }, token: string, file: BadgeFile): Promise<BadgeValue | null> {
  const limit = calls();
  if (!limit.enter(member.id)) throw new MemberBusy();
  try {
    // Unique per call, like every fan-out: two requests in the same
    // millisecond would otherwise carry the same signature.
    const nonce = crypto.randomBytes(6).toString("hex");
    const res = await signedFetch(member, `/api/cluster/badge?token=${token}&file=${file}&_n=${nonce}`, {
      headersTimeoutMs: HEADERS_TIMEOUT_MS,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = (await readJson(res)) as { badge?: unknown } | null;
    return readBadgeValue(body?.badge, file);
  } catch {
    return null;
  } finally {
    limit.leave(member.id);
  }
}

// --- The answer ------------------------------------------------------------------------------

/**
 * Sent with every picture, found or not. A badge is an image, never a page:
 * no script, no frame, and what the browser sniffs is what it is told.
 */
const SVG_HEADERS = {
  "Content-Type": "image/svg+xml; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
} as const;

/** One picture for every address with nothing to show. */
export const UNAVAILABLE_SVG = renderBadge(UNAVAILABLE_TEXT);

export function missResponse(): Response {
  return new Response(UNAVAILABLE_SVG, { status: 404, headers: { ...SVG_HEADERS, "Cache-Control": "public, max-age=60" } });
}

function etagOf(svg: string): string {
  return `"${crypto.createHash("sha256").update(svg, "utf8").digest("base64url").slice(0, 27)}"`;
}

/** Whether an `If-None-Match` names this ETag (or is `*`), weak or not. */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const tag = part.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

/**
 * The picture: 200 with an ETag, and five minutes for GitHub's cache to keep
 * it; 304 when the browser already has it; the grey 404 when there is none.
 * Never a cookie.
 */
export function badgeResponse(value: BadgeValue | null, ifNoneMatch: string | null): Response {
  if (!value) return missResponse();
  const svg = renderBadge(badgeText(value));
  const etag = etagOf(svg);
  const headers = { ...SVG_HEADERS, "Cache-Control": "public, max-age=300", ETag: etag };
  if (etagMatches(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
  return new Response(svg, { status: 200, headers });
}
