import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";
import type { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { trustedClientIp } from "@/lib/client-ip";
import { MemoryRateLimit, retryAfterSeconds } from "@/lib/memory-rate-limit";
import { readBodyCapped } from "@/lib/read-body";
import { redactValues } from "@/lib/redact";
import { decodeBody, decodeHead } from "@/lib/error-body";
import {
  BODY_MAX_BYTES,
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
  DECODED_MAX_BYTES,
  ENVELOPE_HEAD_MAX_BYTES,
  EVENT_MAX_BYTES,
  REFUSED_FOR_SECONDS,
  bodyEncoding,
  envelopeHeader,
  eventEnvironment,
  eventId,
  eventLevel,
  eventRelease,
  eventTime,
  isDsnId,
  isPublicKey,
  itemFate,
  itemJson,
  keyFromAuthHeader,
  keyFromEnvelopeHeader,
  originAllowed,
  parseEnvelope,
  rateLimitQuota,
  refusedCategories,
} from "@/lib/error-envelope";
import { scrubEvent, storedSize } from "@/lib/error-scrub";
import { groupEvent } from "@/lib/error-grouping";
import { INGEST_IN_FLIGHT_MAX, INGEST_RATE, hourOf } from "@/lib/error-rules";
import type { ErrorSourcesTable } from "@/lib/db/schema";
import { knownValues } from "@/services/project-env";
import { notify } from "@/services/notify";
import { keyMatches, parseOrigins, projectOfEnvironment, pruneErrorsSoon, recordEvent, sourceForDsn, type RecordResult } from "./store";
import { errorValuesCache } from "./values-cache";

/**
 * The door the SDKs of Sentry post to: `/api/ingest/api/<dsnId>/envelope/`,
 * the older `…/store/`, and the tunnel nginx forwards from an app's own
 * names. Public: no session and no cookie, outside `proxy.ts`, and no check of
 * the origin the way the panel's own routes have it — an SDK in a browser is
 * cross-origin by nature. Nothing here reads a cookie, so there is nothing to
 * forge.
 *
 * Checked in the order that costs least, the body last:
 *
 *  1. the key — `X-Sentry-Auth`, `sentry_key` in the query, or for a request
 *     that carries neither (the tunnel) the DSN in the envelope's own header
 *     — compared in constant time; a wrong one is a 403 that tells the SDK to
 *     stop for an hour, the same as a collection switched off. A request
 *     that names no key counts against the callers with a key nobody holds
 *     before a byte of its body is read, and only the start of its body is
 *     decoded, as far as the first line (16 KB at most); a key that matches
 *     gives its turn back;
 *  2. the collection on;
 *  3. the origin, when the request has one: a name of the project, or one
 *     added by hand;
 *  4. the limits, in memory (`lib/memory-rate-limit.ts`): per project, per
 *     address when there is a trusted one, for the panel, and how many are
 *     read at once. Past them, 429 with `Retry-After` and
 *     `X-Sentry-Rate-Limits`;
 *  5. the body: 1 MB as it arrives, 4 MB decoded (gzip, deflate, br, and
 *     zstd where this Node has it, lib/error-body.ts) only now that the key
 *     matched, one event at most 1 MB.
 *
 * Then each event is cleaned (lib/error-scrub.ts, the project's own values
 * out with `redactValues`), grouped (lib/error-grouping.ts) and written
 * (`recordEvent`), and a new error or one that came back is announced.
 * Nothing about a refusal is written to the store: they are counted here, in
 * memory, for the tab to show.
 */

type Kind = "envelope" | "store" | "tunnel";

interface Stats {
  /** hour → refused for the limits, refused for the origin. */
  hours: Map<number, { dropped: number; refusedOrigin: number }>;
  lastRefusedOrigin: string | null;
}

const globalRef = globalThis as typeof globalThis & {
  __runpanelIngestLimits?: Record<keyof typeof INGEST_RATE, MemoryRateLimit>;
  __runpanelIngestInFlight?: { n: number };
  __runpanelIngestStats?: Map<string, Stats>;
};

const limits = () =>
  (globalRef.__runpanelIngestLimits ??= {
    project: new MemoryRateLimit({ ...INGEST_RATE.project, maxKeys: 5000 }),
    address: new MemoryRateLimit({ ...INGEST_RATE.address, maxKeys: 10_000 }),
    panel: new MemoryRateLimit({ ...INGEST_RATE.panel, maxKeys: 10 }),
    unknown: new MemoryRateLimit({ ...INGEST_RATE.unknown, maxKeys: 10_000 }),
  });
const inFlight = () => (globalRef.__runpanelIngestInFlight ??= { n: 0 });
const statsMap = () => (globalRef.__runpanelIngestStats ??= new Map());
const valuesCache = errorValuesCache;

/** The project's own values are read at most once a minute. */
const VALUES_TTL_MS = 60_000;

function statsOf(projectId: string): Stats {
  const map = statsMap();
  let stats = map.get(projectId);
  if (!stats) {
    stats = { hours: new Map(), lastRefusedOrigin: null };
    map.set(projectId, stats);
    if (map.size > 5000) map.delete(map.keys().next().value as string);
  }
  return stats;
}

function count(projectId: string, what: "dropped" | "refusedOrigin", now: number): void {
  const stats = statsOf(projectId);
  const hour = hourOf(now);
  const bucket = stats.hours.get(hour) ?? { dropped: 0, refusedOrigin: 0 };
  bucket[what]++;
  stats.hours.set(hour, bucket);
  for (const key of stats.hours.keys()) if (key < hour - 23 * 3_600_000) stats.hours.delete(key);
}

/** What the tab says of the refusals of the last 24 hours. Lost with a restart, like the limits themselves. */
export function ingestStats(projectId: string, now = Date.now()): { dropped: number; refusedOrigin: number; lastRefusedOrigin: string | null } {
  const stats = statsMap().get(projectId);
  if (!stats) return { dropped: 0, refusedOrigin: 0, lastRefusedOrigin: null };
  let dropped = 0;
  let refusedOrigin = 0;
  const from = hourOf(now) - 23 * 3_600_000;
  for (const [hour, bucket] of stats.hours) {
    if (hour < from) continue;
    dropped += bucket.dropped;
    refusedOrigin += bucket.refusedOrigin;
  }
  return { dropped, refusedOrigin, lastRefusedOrigin: refusedOrigin > 0 ? stats.lastRefusedOrigin : null };
}

/** Forget a project's refusals: its errors were emptied, or an origin it refused is now allowed. */
export function forgetIngestStats(projectId: string): void {
  statsMap().delete(projectId);
}

// --- Answers -------------------------------------------------------------------------------

const BASE_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" } as const;

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

/** A key nobody holds, or a collection switched off: the same answer, and the SDK stops for an hour. */
function refused(cors: Record<string, string> = {}): Response {
  return answer(403, { detail: "forbidden" }, { ...cors, "X-Sentry-Rate-Limits": rateLimitQuota(REFUSED_FOR_SECONDS) });
}

function tooMany(retryMs: number, cors: Record<string, string> = {}): Response {
  const seconds = retryAfterSeconds(retryMs);
  return answer(429, { detail: "too many requests" }, { ...cors, "Retry-After": String(seconds), "X-Sentry-Rate-Limits": rateLimitQuota(seconds) });
}

function corsHeaders(origin: string): Record<string, string> {
  return { "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Expose-Headers": CORS_EXPOSED_HEADERS };
}

// --- Origins -------------------------------------------------------------------------------

/** The names of the project and of its environments, read as the request arrives. */
async function familyHostnames(productionId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .selectFrom("project_hosts")
    .innerJoin("projects", "projects.id", "project_hosts.project_id")
    .select("project_hosts.hostname")
    .where((eb) => eb.or([eb("projects.id", "=", productionId), eb("projects.environment_of", "=", productionId)]))
    .execute();
  return rows.map((row) => row.hostname);
}

async function originIsAllowed(source: ErrorSourcesTable, origin: string): Promise<boolean> {
  return originAllowed(origin, await familyHostnames(source.project_id), parseOrigins(source.origins));
}

// --- Bodies --------------------------------------------------------------------------------

const inflate = promisify(zlib.inflate);

/** The legacy `store` body: JSON, or the base64 of a zlib stream an old SDK sends. */
async function storeEvent(body: Buffer): Promise<Record<string, unknown> | null> {
  const parse = (text: string) => {
    try {
      const value = JSON.parse(text) as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const text = body.toString("utf8").trim();
  if (text.startsWith("{")) return parse(text);
  try {
    const inflated = await inflate(Buffer.from(text, "base64"), { maxOutputLength: DECODED_MAX_BYTES });
    return parse(inflated.toString("utf8"));
  } catch {
    return null;
  }
}

// --- The project's own values ------------------------------------------------------------------

/**
 * The values to take out of the event: the variables of the project the
 * environment names, and production's. Kept at most a minute, and forgotten
 * as soon as a variable is written (services/errors/values-cache.ts).
 */
async function projectValues(productionId: string, environment: string, now: number): Promise<string[]> {
  const target = await projectOfEnvironment(productionId, environment);
  const cache = valuesCache();
  const hit = cache.get(target);
  if (hit && now - hit.at < VALUES_TTL_MS) return hit.values;
  const values = new Set(await knownValues(productionId));
  if (target !== productionId) for (const value of await knownValues(target)) values.add(value);
  const out = [...values];
  cache.delete(target);
  cache.set(target, { values: out, at: now });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return out;
}

// --- One event -------------------------------------------------------------------------------

export interface Received {
  eventId: string;
  result: RecordResult;
}

/** Clean, group and write one event of a source; announce what is news. */
export async function receiveEvent(source: ErrorSourcesTable, raw: Record<string, unknown>, now: number): Promise<Received> {
  const environment = eventEnvironment(raw.environment);
  const release = eventRelease(raw.release);
  const level = eventLevel(raw.level);
  const id = eventId(raw.event_id) ?? crypto.randomUUID().replace(/-/g, "");
  const values = await projectValues(source.project_id, environment, now);
  const event = scrubEvent(raw, values.length > 0 ? { filterText: (text) => redactValues(text, values) } : {});
  event.event_id = id;
  event.environment = environment;
  if (release) event.release = release;
  event.level = level;
  const grouping = groupEvent(event);
  const fingerprint = crypto.createHash("sha256").update(grouping.key).digest("hex").slice(0, 32);
  const payload = JSON.stringify(event);

  const result = await recordEvent(source, {
    eventId: id,
    receivedAt: now,
    occurredAt: eventTime(raw.timestamp, now),
    release,
    environment,
    level,
    payload,
    bytes: storedSize(event),
    fingerprint,
    title: grouping.title,
    culprit: grouping.culprit,
    platform: typeof event.platform === "string" ? event.platform.slice(0, 64) : null,
  });
  if (result.outcome === "dropped") count(source.project_id, "dropped", now);
  if (result.notify && result.issue) await announce(source, result, release);
  void pruneErrorsSoon(now);
  return { eventId: id, result };
}

/** `error.new` or `error.regressed`, to whoever sees the project whose tab shows it. */
async function announce(source: ErrorSourcesTable, result: RecordResult, release: string | null): Promise<void> {
  const issue = result.issue;
  if (!issue || !result.notify) return;
  try {
    const db = await getDb();
    const target = await projectOfEnvironment(source.project_id, issue.environment);
    const project = await db.selectFrom("projects").select(["id", "name"]).where("id", "=", target).executeTakeFirst();
    if (!project) return;
    void notify({
      key: result.notify === "new" ? "error.new" : "error.regressed",
      project: project.name,
      projectId: project.id,
      issueId: issue.id,
      title: issue.title,
      culprit: issue.culprit,
      environment: issue.environment,
      release,
      level: issue.level,
      projectPage: `?tab=errors&issue=${encodeURIComponent(issue.id)}`,
    });
  } catch (err) {
    console.error("[errors] Notifica non inviata:", err instanceof Error ? err.message : err);
  }
}

// --- The request -------------------------------------------------------------------------------

/** The answer to an SDK's post. Never throws: a problem of the panel is a 503 the SDK retries. */
export async function receive(request: NextRequest, route: { dsnId: string | null; kind: Kind }): Promise<Response> {
  const flight = inFlight();
  if (flight.n >= INGEST_IN_FLIGHT_MAX) return tooMany(5_000);
  flight.n++;
  try {
    return await receiveInner(request, route, Date.now());
  } catch (err) {
    console.error("[errors] Evento non ricevuto:", err instanceof Error ? err.message : err);
    return answer(503, { detail: "unavailable" }, { "Retry-After": "60" });
  } finally {
    flight.n--;
  }
}

async function receiveInner(request: NextRequest, route: { dsnId: string | null; kind: Kind }, now: number): Promise<Response> {
  const ip = trustedClientIp(request);
  const origin = request.headers.get("origin");
  const encoding = bodyEncoding(request.headers.get("content-encoding"));

  // 1. The key: a header, the query, or — only for a request that carries
  // neither — the DSN the envelope names in its first line.
  let key =
    keyFromAuthHeader(request.headers.get("x-sentry-auth")) ??
    keyFromAuthHeader(request.headers.get("authorization")) ??
    request.nextUrl.searchParams.get("sentry_key");
  let dsnId = route.dsnId;
  let body: Buffer | null = null;
  // Who sends a request that names no key is known only from its body, and
  // reading and decoding it is the cost: so it counts as a caller with a key
  // nobody holds before a byte is read, and only the first line is decoded.
  let counted = false;
  if (!key || !dsnId) {
    if (route.kind === "store") return unknownKey(ip, now);
    const verdict = limits().unknown.hit(unknownBucket(ip), now);
    if (!verdict.allowed) return tooMany(verdict.retryAfterMs);
    counted = true;
    if (!encoding) return decodeProblem("unsupported");
    body = await readBodyCapped(request, BODY_MAX_BYTES);
    if (!body) return answer(413, { detail: "too large" });
    const head = await decodeHead(body, encoding, ENVELOPE_HEAD_MAX_BYTES);
    if (typeof head === "string") return decodeProblem(head);
    const named = keyFromEnvelopeHeader(envelopeHeader(head));
    if (!named || (dsnId && named.projectId !== dsnId)) return refused();
    key = key ?? named.key;
    dsnId = dsnId ?? named.projectId;
  }
  // Already counted, a request with no key of its own is not counted twice.
  const stranger = () => (counted ? refused() : unknownKey(ip, now));
  if (!isDsnId(dsnId) || !isPublicKey(key)) return stranger();
  const source = await sourceForDsn(Number(dsnId), now);
  if (!source || !keyMatches(source, key)) return stranger();
  // The key matched: not a stranger after all, and its turn goes back.
  if (counted) limits().unknown.refund(unknownBucket(ip), now);

  // 2. On. A browser of one of the project's names is let read the answer,
  // so its SDK stops too.
  if (source.enabled !== 1) {
    return refused(origin && (await originIsAllowed(source, origin)) ? corsHeaders(origin) : {});
  }

  // 3. From where, when a browser says.
  let cors: Record<string, string> = {};
  if (origin) {
    if (!(await originIsAllowed(source, origin))) {
      count(source.project_id, "refusedOrigin", now);
      statsOf(source.project_id).lastRefusedOrigin = origin.slice(0, 200);
      return answer(403, { detail: "origin not allowed" });
    }
    cors = corsHeaders(origin);
  }

  // 4. The limits, all asked before any is counted.
  const l = limits();
  const buckets: [MemoryRateLimit, string][] = [[l.panel, "panel"], [l.project, source.project_id], ...(ip ? [[l.address, ip] as [MemoryRateLimit, string]] : [])];
  for (const [limit, bucket] of buckets) {
    if (!limit.wouldAllow(bucket, now)) {
      count(source.project_id, "dropped", now);
      return tooMany(limit.hit(bucket, now).retryAfterMs, cors);
    }
  }
  for (const [limit, bucket] of buckets) limit.hit(bucket, now);

  // 5. The body, decoded whole only now.
  if (!encoding) return decodeProblem("unsupported", cors);
  const encoded = body ?? (await readBodyCapped(request, BODY_MAX_BYTES));
  if (!encoded) return answer(413, { detail: "too large" }, cors);
  const raw = await decodeBody(encoded, encoding, DECODED_MAX_BYTES);
  if (typeof raw === "string") return decodeProblem(raw, cors);

  const events: Record<string, unknown>[] = [];
  let refusedItems: string[] = [];
  if (route.kind === "store") {
    if (raw.length > EVENT_MAX_BYTES) return answer(413, { detail: "event too large" }, cors);
    const event = await storeEvent(raw);
    if (!event) return answer(400, { detail: "invalid event" }, cors);
    events.push(event);
  } else {
    const envelope = parseEnvelope(raw);
    if ("error" in envelope) return answer(400, { detail: "invalid envelope" }, cors);
    for (const item of envelope.items) {
      if (itemFate(item.type) !== "keep") continue;
      if (item.payload.length > EVENT_MAX_BYTES) return answer(413, { detail: "event too large" }, cors);
      const event = itemJson(item);
      if (!event) return answer(400, { detail: "invalid event" }, cors);
      events.push(event);
    }
    refusedItems = refusedCategories(envelope.items);
  }

  let lastId: string | null = null;
  for (const event of events.slice(0, 10)) lastId = (await receiveEvent(source, event, now)).eventId;

  const headers = { ...cors, ...(refusedItems.length > 0 ? { "X-Sentry-Rate-Limits": rateLimitQuota(REFUSED_FOR_SECONDS, refusedItems) } : {}) };
  return answer(200, lastId ? { id: lastId } : {}, headers);
}

/**
 * Callers with a key nobody holds, or none yet, per address. Without a
 * trusted proxy there is no address to tell them apart: they share one
 * window, which only ever slows down those guessing.
 */
function unknownBucket(ip: string | null): string {
  return ip ?? "?";
}

/** A key nobody holds: counted per address, since each costs a lookup, then the same 403 as off. */
function unknownKey(ip: string | null, now: number): Response {
  const verdict = limits().unknown.hit(unknownBucket(ip), now);
  if (!verdict.allowed) return tooMany(verdict.retryAfterMs);
  return refused();
}

function decodeProblem(problem: "unsupported" | "too-big" | "corrupt", cors: Record<string, string> = {}): Response {
  if (problem === "unsupported") return answer(415, { detail: "unsupported content encoding" }, cors);
  if (problem === "too-big") return answer(413, { detail: "too large" }, cors);
  return answer(400, { detail: "invalid body" }, cors);
}

/**
 * A browser's preflight: allowed for the project's names and the origins
 * added by hand, with the headers an SDK sends. Anything else is a 403 the
 * browser stops at.
 */
export async function preflight(request: NextRequest, dsnId: string | null): Promise<Response> {
  const origin = request.headers.get("origin");
  const now = Date.now();
  if (!origin || !isDsnId(dsnId)) return new Response(null, { status: 403 });
  const source = await sourceForDsn(Number(dsnId), now);
  if (!source || source.enabled !== 1) return new Response(null, { status: 403 });
  if (!(await originIsAllowed(source, origin))) {
    count(source.project_id, "refusedOrigin", now);
    statsOf(source.project_id).lastRefusedOrigin = origin.slice(0, 200);
    return new Response(null, { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(origin),
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": CORS_ALLOWED_HEADERS,
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
    },
  });
}
