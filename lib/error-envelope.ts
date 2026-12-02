/**
 * What an SDK of Sentry sends, read without a server: the address it posts
 * to, the key it signs with, the envelope it carries, and the headers that
 * tell it to slow down. See `services/errors/` for where this is used.
 *
 * The panel speaks just enough of Sentry's protocol for the official SDKs
 * (Node, Python, the browser…) to send their errors here with nothing but a
 * DSN that names the panel:
 *
 *   https://<key>@<panel>/api/ingest/<dsnId>
 *
 * The SDK takes everything before the last segment as a path and appends
 * `/api/<dsnId>/envelope/` to it, so the request lands on
 * `/api/ingest/api/<dsnId>/envelope/`. The trailing slash is part of what
 * every SDK sends, which is why `proxy.ts` leaves that prefix alone.
 *
 * Pure and with zero imports: the unit suite loads it directly.
 */

/** Where the SDKs post, before `/api/<dsnId>/…`. */
export const INGEST_BASE = "/api/ingest";

/** What nginx forwards a project's tunnel to (second phase). */
export const TUNNEL_PATH = "/api/ingest/tunnel";

/** The path the SDK in the browser posts to on the app's own name, with `tunnel` set. */
export const APP_TUNNEL_PATH = "/_runpanel/errors";

/** A request body over this, compressed, is refused before it is decoded. */
export const BODY_MAX_BYTES = 1024 * 1024;
/** Decoded, the envelope never grows past this: a gzip bomb stops here. */
export const DECODED_MAX_BYTES = 4 * 1024 * 1024;
/**
 * What is decoded of a body that names its key only in the envelope's first
 * line, before that key has matched: the line fits many times over, and the
 * rest waits. A first line longer than this names no key.
 */
export const ENVELOPE_HEAD_MAX_BYTES = 16 * 1024;
/** One event, as JSON. Sentry's own limit. */
export const EVENT_MAX_BYTES = 1024 * 1024;
/** More items than this in one envelope is not something an SDK sends. */
export const ENVELOPE_MAX_ITEMS = 100;

// --- The DSN -------------------------------------------------------------------------------

/** A six-digit number: the SDKs refuse a project id that is not only digits. */
export function isDsnId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{5}$/.test(value);
}

/** 32 lowercase hex characters, the shape of a Sentry public key. */
export function isPublicKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** The DSN an app is given: `<origin>` is `https://panel.example.com` or `http://127.0.0.1:3000`. */
export function buildDsn(origin: string, key: string, dsnId: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${key}@${url.host}${INGEST_BASE}/${dsnId}`;
}

export interface ParsedDsn {
  protocol: string;
  key: string;
  host: string;
  /** What the SDK puts before `/api/<id>/`: `/api/ingest` for the panel's own. */
  path: string;
  projectId: string;
}

/** A DSN read the way the SDKs read it; null when one of them would refuse it. */
export function parseDsn(raw: unknown): ParsedDsn | null {
  if (typeof raw !== "string" || raw.length > 500) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.username) return null;
  const segments = url.pathname.split("/");
  const projectId = segments.pop() ?? "";
  if (!/^\d+$/.test(projectId)) return null;
  return {
    protocol: url.protocol.slice(0, -1),
    key: decodeURIComponent(url.username),
    host: url.host,
    path: segments.join("/"),
    projectId,
  };
}

// --- The key --------------------------------------------------------------------------------

/**
 * The key out of `X-Sentry-Auth`:
 *
 *   Sentry sentry_key=<key>, sentry_version=7, sentry_client=sentry.python/2.18.0
 *
 * The older `Authorization: Sentry …` spelling is read the same way.
 */
export function keyFromAuthHeader(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^sentry\s/i.test(text)) return null;
  for (const part of text.slice(6).split(",")) {
    const [name, ...rest] = part.split("=");
    if (name?.trim().toLowerCase() === "sentry_key") {
      const key = rest.join("=").trim();
      return key || null;
    }
  }
  return null;
}

/** The SDK's name and version out of `X-Sentry-Auth` or `sentry_client`, for the expert view. */
export function clientFromAuthHeader(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /sentry_client\s*=\s*([^,\s]+)/i.exec(value);
  return match ? match[1].slice(0, 100) : null;
}

/** The key the envelope's own header names, in its `dsn`: what a request through the tunnel carries. */
export function keyFromEnvelopeHeader(header: Record<string, unknown> | null): { key: string; projectId: string } | null {
  const dsn = header ? parseDsn(header.dsn) : null;
  return dsn ? { key: dsn.key, projectId: dsn.projectId } : null;
}

// --- The envelope --------------------------------------------------------------------------

export interface EnvelopeItem {
  type: string;
  headers: Record<string, unknown>;
  payload: Uint8Array;
}

export interface Envelope {
  headers: Record<string, unknown>;
  items: EnvelopeItem[];
}

const NEWLINE = 0x0a;
const decoder = new TextDecoder("utf-8", { fatal: false });

function objectOf(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A line from `start`, without its `\n` (and a `\r` before it), and where the next one begins. */
function lineAt(body: Uint8Array, start: number): { text: string; next: number } {
  let end = body.indexOf(NEWLINE, start);
  const next = end === -1 ? body.length : end + 1;
  if (end === -1) end = body.length;
  let stop = end;
  if (stop > start && body[stop - 1] === 0x0d) stop--;
  return { text: decoder.decode(body.subarray(start, stop)), next };
}

/**
 * Just the envelope's first line: enough to find its key without reading the
 * items. Null when it is not a JSON object.
 */
export function envelopeHeader(body: Uint8Array): Record<string, unknown> | null {
  if (body.length === 0) return null;
  return objectOf(lineAt(body, 0).text);
}

/**
 * An envelope: a header line, then items, each a header line and a payload.
 * The payload is `length` bytes when the item says so — bytes, not
 * characters, which is why this reads bytes — and otherwise runs to the end
 * of its line. Lines end in `\n`, or `\r\n` from a client that writes them
 * that way; the last one may have no newline at all.
 */
export function parseEnvelope(body: Uint8Array): Envelope | { error: string } {
  if (body.length === 0) return { error: "empty" };
  const first = lineAt(body, 0);
  const headers = objectOf(first.text);
  if (!headers) return { error: "header" };
  const items: EnvelopeItem[] = [];
  let pos = first.next;
  while (pos < body.length) {
    const line = lineAt(body, pos);
    // A blank line between items, or the trailing newline of the last one.
    if (line.text.trim() === "") {
      pos = line.next;
      continue;
    }
    const itemHeaders = objectOf(line.text);
    if (!itemHeaders || typeof itemHeaders.type !== "string") return { error: "item" };
    pos = line.next;
    let payload: Uint8Array;
    const length = itemHeaders.length;
    if (typeof length === "number" && Number.isInteger(length) && length >= 0) {
      if (pos + length > body.length) return { error: "length" };
      payload = body.subarray(pos, pos + length);
      pos += length;
      // The newline after a payload with a length is optional.
      if (body[pos] === 0x0d && body[pos + 1] === NEWLINE) pos += 2;
      else if (body[pos] === NEWLINE) pos += 1;
    } else if (length !== undefined && length !== null) {
      return { error: "length" };
    } else {
      const rest = lineAt(body, pos);
      payload = body.subarray(pos, rest.next - (rest.next > pos && body[rest.next - 1] === NEWLINE ? 1 : 0));
      if (payload.length > 0 && payload[payload.length - 1] === 0x0d) payload = payload.subarray(0, payload.length - 1);
      pos = rest.next;
    }
    items.push({ type: itemHeaders.type, headers: itemHeaders, payload });
    if (items.length > ENVELOPE_MAX_ITEMS) return { error: "items" };
  }
  return { headers, items };
}

/** An item's payload as a JSON object, or null. */
export function itemJson(item: EnvelopeItem): Record<string, unknown> | null {
  return objectOf(decoder.decode(item.payload));
}

// --- What is kept, what the SDK is told to stop sending ---------------------------------------

/**
 * The data category of an item type, as the SDKs name them in a rate limit
 * (`ITEM_TYPE_TO_DATA_CATEGORY_MAP` in the JavaScript SDK).
 */
const CATEGORY: Record<string, string> = {
  event: "error",
  transaction: "transaction",
  session: "session",
  sessions: "session",
  attachment: "attachment",
  replay_event: "replay",
  replay_recording: "replay",
  replay_video: "replay",
  profile: "profile",
  profile_chunk: "profile_chunk",
  check_in: "monitor",
  log: "log_item",
  otel_log: "log_item",
  span: "span",
  statsd: "metric_bucket",
  metric_meta: "metric_bucket",
};

export function itemCategory(type: string): string | null {
  return CATEGORY[type] ?? null;
}

/**
 * What the panel keeps: errors. What it drops quietly: the reports the SDK
 * makes about itself and a user's feedback. Everything else — performance,
 * sessions, replays, profiles, cron monitors, logs — is dropped and the SDK is
 * told, in `X-Sentry-Rate-Limits`, to stop sending it for an hour: the
 * protocol honours that header on a 200 too.
 */
export type ItemFate = "keep" | "ignore" | "refuse";

export function itemFate(type: string): ItemFate {
  if (type === "event") return "keep";
  if (type === "client_report" || type === "user_report" || type === "feedback") return "ignore";
  return "refuse";
}

/** How long the SDK stops sending what the panel does not keep. */
export const REFUSED_FOR_SECONDS = 3600;

/**
 * One quota of `X-Sentry-Rate-Limits`: `<seconds>:<categories>:<scope>`.
 * No categories means every one of them.
 */
export function rateLimitQuota(seconds: number, categories: readonly string[] = [], scope = "key"): string {
  const unique = [...new Set(categories)].sort();
  return `${Math.max(1, Math.ceil(seconds))}:${unique.join(";")}:${scope}`;
}

/** The categories of the items an envelope carried that the panel does not keep. */
export function refusedCategories(items: readonly { type: string }[]): string[] {
  const out = new Set<string>();
  for (const item of items) {
    if (itemFate(item.type) !== "refuse") continue;
    const category = itemCategory(item.type);
    if (category) out.add(category);
  }
  return [...out].sort();
}

// --- Bodies --------------------------------------------------------------------------------

export type BodyEncoding = "identity" | "gzip" | "deflate" | "br" | "zstd";

/** The `Content-Encoding` of a body, or null for one the panel does not decode. */
export function bodyEncoding(header: string | null | undefined): BodyEncoding | null {
  const value = (header ?? "").trim().toLowerCase();
  if (value === "" || value === "identity") return "identity";
  if (value === "gzip" || value === "x-gzip") return "gzip";
  if (value === "deflate") return "deflate";
  if (value === "br") return "br";
  if (value === "zstd") return "zstd";
  return null;
}

// --- The browser ---------------------------------------------------------------------------

/**
 * An origin as the settings keep it: `scheme://host[:port]`, lower case, no
 * path. Null for anything else.
 */
export function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 300) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
  return url.origin.toLowerCase();
}

/**
 * Whether a browser's `Origin` may send: one of the project's own names,
 * whatever the scheme, or an origin added by hand, exactly.
 */
export function originAllowed(origin: string, hostnames: readonly string[], extra: readonly string[]): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (extra.some((allowed) => normalizeOrigin(allowed) === normalized)) return true;
  const host = new URL(normalized).hostname;
  return hostnames.some((name) => name.toLowerCase() === host);
}

/** The headers a preflight may ask for. */
export const CORS_ALLOWED_HEADERS = "content-type, x-sentry-auth, content-encoding";
/** What the SDK in the browser reads of an answer. */
export const CORS_EXPOSED_HEADERS = "X-Sentry-Rate-Limits, Retry-After";

// --- One event's fields ----------------------------------------------------------------------

export const LEVELS = ["fatal", "error", "warning", "info", "debug"] as const;
export type EventLevel = (typeof LEVELS)[number];

/** The level of an event; `error` when it says nothing the panel knows. */
export function eventLevel(raw: unknown): EventLevel {
  if (typeof raw !== "string") return "error";
  const value = raw.trim().toLowerCase();
  if (value === "warn") return "warning";
  if (value === "critical") return "fatal";
  if (value === "log") return "info";
  return (LEVELS as readonly string[]).includes(value) ? (value as EventLevel) : "error";
}

/** The environment of an event: the SDKs say `production` when nobody told them otherwise. */
export function eventEnvironment(raw: unknown): string {
  if (typeof raw !== "string") return "production";
  const value = raw.trim().replace(/[\u0000-\u001f\u007f/]/g, "");
  return value ? value.slice(0, 64) : "production";
}

/** A release name, or null: one line, 200 characters at most. */
export function eventRelease(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return value ? value.slice(0, 200) : null;
}

/** An SDK's event id: 32 hex characters, dashes of a UUID taken out. Null when it is not one. */
export function eventId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/-/g, "");
  return /^[0-9a-f]{32}$/.test(value) ? value : null;
}

/**
 * When the event happened, in milliseconds: the SDKs send seconds (a float)
 * or an ISO date. Anything unreadable, or more than a day ahead of the
 * panel's clock or 30 days behind it, is when it arrived.
 */
export function eventTime(raw: unknown, receivedAt: number): number {
  let ms: number | null = null;
  if (typeof raw === "number" && Number.isFinite(raw)) ms = raw > 1e12 ? raw : raw * 1000;
  else if (typeof raw === "string" && raw.trim()) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) ms = numeric > 1e12 ? numeric : numeric * 1000;
    else {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) ms = parsed;
    }
  }
  if (ms === null || ms > receivedAt + 86_400_000 || ms < receivedAt - 30 * 86_400_000) return receivedAt;
  return Math.round(ms);
}
