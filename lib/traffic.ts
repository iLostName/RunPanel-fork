/**
 * Traffic from nginx's logs, as arithmetic: what one line of a name's access
 * log says, what it counts as, and how the counts are kept — buckets, response
 * times and unique visitors.
 *
 * Where the lines come from: every name served while the statistics are on
 * writes a log of its own, in the JSON format `services/proxy/render.ts`
 * declares. `services/traffic/collector.ts` reads it and hands every line
 * through here. An address, a query string or a whole referrer never get
 * further than `classify`: what is stored is counts, normalised paths and the
 * names of other sites.
 *
 * Zero imports: the unit suite loads this file directly, and the collector,
 * the API and the browser use the same functions. The clock is always passed
 * in.
 */

// --- One line ----------------------------------------------------------------------

/** A line longer than this is not one nginx wrote for a visitor: it is dropped. */
export const MAX_LINE_BYTES = 32 * 1024;

export interface TrafficLine {
  /** When nginx finished the answer, epoch milliseconds. */
  at: number;
  method: string;
  /** `$request_uri`, query included: classified, never stored. */
  uri: string;
  status: number;
  /** Bytes sent to the client, headers included. */
  bytes: number;
  /** What the app took, in milliseconds; null when nginx answered by itself. */
  upstreamMs: number | null;
  contentType: string;
  /** The answer carried `X-RunPanel-Maintenance`: the panel's page, not the app. */
  pageServed: boolean;
  /** Whole, as the browser sent it: only its site's name is kept (`referrerHost`). */
  referrer: string;
  agent: string;
  /** Only ever hashed with the day's salt, in memory (`services/traffic/collector.ts`). */
  ip: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** nginx's "nothing": an empty string with `escape=json`, a dash in the classic formats. */
function blank(value: string): boolean {
  return value === "" || value === "-";
}

/**
 * `$upstream_response_time` in milliseconds. It lists one time per upstream
 * tried, comma-separated, and per internal redirect, colon-separated: the
 * app's whole share is their sum. Null when no upstream was asked.
 */
export function upstreamMs(raw: string): number | null {
  let total = 0;
  let seen = false;
  for (const part of raw.split(/[,:]/)) {
    const value = Number.parseFloat(part.trim());
    if (!Number.isFinite(value) || value < 0) continue;
    total += value;
    seen = true;
  }
  return seen ? Math.round(total * 1000) : null;
}

/**
 * One line of the log, or null when it is not one: cut short, too long, not
 * JSON, or missing what every line nginx writes has.
 *
 * nginx escapes quotes, backslashes and control characters (`escape=json`)
 * but passes other bytes through, so a line can carry invalid UTF-8: the
 * reader decodes it with replacement characters (`splitLines`) and it still
 * parses here.
 */
export function parseLine(line: string): TrafficLine | null {
  if (line.length === 0 || line.length > MAX_LINE_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const seconds = typeof r.t === "number" ? r.t : Number.NaN;
  const status = r.s;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 999) return null;
  const bytes = typeof r.b === "number" && Number.isFinite(r.b) && r.b >= 0 ? r.b : 0;
  const upstream = text(r.ut);
  const maintenance = text(r.mt);
  return {
    at: Math.round(seconds * 1000),
    method: text(r.m).slice(0, 16),
    uri: text(r.u),
    status,
    bytes,
    upstreamMs: blank(upstream) ? null : upstreamMs(upstream),
    contentType: text(r.ct).toLowerCase(),
    pageServed: !blank(maintenance),
    referrer: text(r.r),
    agent: text(r.a),
    ip: text(r.ip),
  };
}

/**
 * The whole lines in a chunk of the file, and how many bytes they took.
 *
 * A line still being written has no newline yet: it stays for the next read,
 * so `consumed` ends at the last `\n`. Decoded line by line with replacement
 * characters, so a byte that is not UTF-8 spoils one value, not the chunk.
 */
export function splitLines(chunk: Uint8Array): { lines: string[]; consumed: number } {
  const decoder = new TextDecoder("utf-8");
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] !== 0x0a) continue;
    let end = i;
    if (end > start && chunk[end - 1] === 0x0d) end--;
    if (end > start) lines.push(decoder.decode(chunk.subarray(start, end)));
    start = i + 1;
  }
  return { lines, consumed: start };
}

// --- What a line counts as -----------------------------------------------------------

/**
 * Paths that are never a visit, matched on the path before the query. A
 * trailing slash also covers the bare directory.
 *
 * The one list later features add to, rather than a check of their own each:
 * whatever the panel itself serves on an app's name is not the app's traffic.
 */
export const EXCLUDED_PATHS: readonly string[] = [
  // Let's Encrypt fetching a challenge, on port 80 while the name has no certificate.
  "/.well-known/acme-challenge/",
  // The panel's own answers on a name: the routing check, the maintenance
  // page's secret link, the wake-up page of an app that sleeps.
  "/.well-known/runpanel-",
  // The panel's tunnel on an app's name (the apps' error reports).
  "/_runpanel/",
];

/** The path of a request URI, without query or fragment. */
export function pathOf(uri: string): string {
  const end = uri.search(/[?#]/);
  return end === -1 ? uri : uri.slice(0, end);
}

export function isExcludedPath(path: string): boolean {
  return EXCLUDED_PATHS.some((prefix) => path.startsWith(prefix) || (prefix.endsWith("/") && path === prefix.slice(0, -1)));
}

/**
 * Crawlers, link previews, SEO tools and the scanners that knock on every
 * server of the internet. Matched as words, case-insensitively, against the
 * user agent.
 */
const BOT_AGENT =
  /bot\b|bot\/|crawl|spider|slurp|scrap|facebookexternalhit|embedly|preview|headlesschrome|phantomjs|lighthouse|pingdom|uptime|statuscake|monitor|zgrab|masscan|nmap|nikto|sqlmap|nuclei|wpscan|censys|shodan|expanse|internet-measurement|l9explore|l9tcpid|httpx|fuzz|dirbuster|gobuster|ffuf|feroxbuster|python-httpx\/0|netcraft|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|amazonbot|perplexity|yandex|baidu|seznam|qwant|sogou|exabot|ia_archiver|archive\.org/i;

/**
 * `bot` or `person`. Clients of an API — curl, python-requests, axios, Go,
 * an app's own SDK — are people here: they are how an API is used, and an
 * API counted as nobody would look idle. A request with no user agent at all
 * is a scanner's.
 */
export function classifyAgent(agent: string): "bot" | "person" {
  const value = agent.trim();
  if (blank(value)) return "bot";
  return BOT_AGENT.test(value) ? "bot" : "person";
}

const ASSET = /\.(?:css|js|mjs|map|json|xml|txt|ico|png|jpe?g|gif|svg|webp|avif|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm)$/i;

/** A file a page loads, by its extension: never a page view, even when served as HTML by mistake. */
export function isAsset(path: string): boolean {
  return ASSET.test(path);
}

/** A page someone opened: a GET answered by the app with HTML. */
export function isPageView(line: TrafficLine, path = pathOf(line.uri)): boolean {
  return (
    line.method === "GET" &&
    line.status >= 200 &&
    line.status < 300 &&
    !line.pageServed &&
    line.contentType.startsWith("text/html") &&
    !isAsset(path)
  );
}

/** At most this long once normalised: a path is a label in a list, not a record. */
export const PATH_MAX = 128;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{16,}$/i;
const NUMBER = /^\d+$/;
const EMAIL = /^[^@/]+(?:@|%40)[^@/]+\.[^@/]+$/i;
/** Letters and digits run together, as a generated id or a key is. */
const RUN_TOKEN = /^(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{12,}$/;
/** base64url with both cases and a digit: a session, a signature, a reset link. */
const B64_TOKEN = /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9_-]{20,}$/;
/** A JWT. */
const JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

function normalizeSegment(segment: string): string {
  if (segment === "") return segment;
  if (EMAIL.test(segment)) return ":email";
  if (NUMBER.test(segment) || UUID.test(segment) || HEX_ID.test(segment)) return ":id";
  if (segment.length > 64 || RUN_TOKEN.test(segment) || B64_TOKEN.test(segment) || JWT.test(segment)) return ":token";
  return segment;
}

/**
 * A path as the lists show it: no query, and every segment that looks like an
 * id, a token, a uuid or an email replaced by `:id`, `:token` or `:email`, so
 * `/orders/1234` and `/orders/1235` are one line and a reset link's secret is
 * never written down. An absolute URI keeps only its path.
 */
export function normalizePath(uri: string): string {
  let path = pathOf(uri);
  if (!path.startsWith("/")) {
    const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(path);
    path = scheme?.[1] ?? "/";
  }
  const normalized = path.replace(/\/{2,}/g, "/").split("/").map(normalizeSegment).join("/") || "/";
  return normalized.length > PATH_MAX ? normalized.slice(0, PATH_MAX) : normalized;
}

/**
 * The site a visitor came from, by name only — `google.com`, never the search
 * that brought them — or null: no referrer, not a web address, or one of the
 * project's own names (moving from page to page is not arriving).
 */
export function referrerHost(referrer: string, own: ReadonlySet<string>): string | null {
  const value = referrer.trim();
  if (blank(value) || value.length > 2048) return null;
  let host: string;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    host = url.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  if (!host || own.has(host)) return null;
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  if (own.has(bare) || own.has(`www.${bare}`)) return null;
  return bare.slice(0, 253);
}

export interface LineClass {
  bot: boolean;
  pageView: boolean;
  /** The normalised path, for a page view of a person. */
  page: string | null;
  /** The other site, for a page view of a person that came from one. */
  from: string | null;
}

/** What one line counts as, or null when it is not traffic of the app at all (`EXCLUDED_PATHS`). */
export function classify(line: TrafficLine, own: ReadonlySet<string>): LineClass | null {
  const path = pathOf(line.uri);
  if (isExcludedPath(path)) return null;
  const bot = classifyAgent(line.agent) === "bot";
  const pageView = !bot && isPageView(line, path);
  return {
    bot,
    pageView,
    page: pageView ? normalizePath(line.uri) : null,
    from: pageView ? referrerHost(line.referrer, own) : null,
  };
}

/**
 * Whether a line keeps the app "visited" (`project_traffic.last_request_at`,
 * which an app that sleeps reads): a person's request the app answered. A bot
 * passing by, or a visitor shown the panel's page, does not.
 */
export function countsAsVisit(line: TrafficLine, cls: LineClass): boolean {
  return !cls.bot && !line.pageServed;
}

// --- Response times --------------------------------------------------------------------

/**
 * Upper bounds of the histogram's bins, in milliseconds. A bin a row: p50 and
 * p95 are read from the counts, so rows of any period add up exactly, which a
 * stored percentile never would.
 */
export const LATENCY_BINS: readonly number[] = [
  5, 10, 25, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, 30000, Number.POSITIVE_INFINITY,
];

export function emptyHistogram(): number[] {
  return LATENCY_BINS.map(() => 0);
}

export function latencyBin(ms: number): number {
  const index = LATENCY_BINS.findIndex((bound) => ms <= bound);
  return index === -1 ? LATENCY_BINS.length - 1 : index;
}

/** A stored histogram, forgiving: anything that is not one is an empty one. */
export function parseHistogram(raw: string | null | undefined): number[] {
  const out = emptyHistogram();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    parsed.slice(0, out.length).forEach((value, i) => {
      out[i] = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    });
  } catch {
    /* an empty one */
  }
  return out;
}

export function addHistograms(into: number[], from: readonly number[]): number[] {
  for (let i = 0; i < into.length && i < from.length; i++) into[i] += from[i];
  return into;
}

/**
 * The response time `q` (0–1) of the answers are within, in milliseconds,
 * interpolated inside its bin. Null with nothing measured. The open last bin
 * answers its lower bound: past 30 s, more precision would be invented.
 */
export function percentile(hist: readonly number[], q: number): number | null {
  const total = hist.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return null;
  const target = Math.min(1, Math.max(0, q)) * total;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    if (hist[i] <= 0) continue;
    if (seen + hist[i] >= target) {
      const lower = i === 0 ? 0 : LATENCY_BINS[i - 1];
      const upper = LATENCY_BINS[i];
      if (!Number.isFinite(upper)) return lower;
      const share = (target - seen) / hist[i];
      return Math.round(lower + (upper - lower) * share);
    }
    seen += hist[i];
  }
  return LATENCY_BINS[LATENCY_BINS.length - 2];
}

// --- Buckets -------------------------------------------------------------------------------

export const TIER_5M = 300_000;
export const TIER_HOUR = 3_600_000;
export const TIER_DAY = 86_400_000;
export const TRAFFIC_TIERS = [TIER_5M, TIER_HOUR, TIER_DAY] as const;
export type TrafficTier = (typeof TRAFFIC_TIERS)[number];

/**
 * How long each tier is kept, and the daily lists of pages and referrers.
 * Five minutes only for the project as a whole: the per-name rows start at
 * the hour.
 */
export const KEEP_MS: Record<TrafficTier, number> = {
  [TIER_5M]: 48 * TIER_HOUR,
  [TIER_HOUR]: 35 * TIER_DAY,
  [TIER_DAY]: 400 * TIER_DAY,
};
export const KEEP_TOP_MS = 35 * TIER_DAY;

/** Minutes east of UTC at an instant: a fixed number, or the panel's zone (`zoneOffsetMinutes`). */
export type OffsetAt = number | ((instant: number) => number);

function offsetMs(offset: OffsetAt, instant: number): number {
  const minutes = typeof offset === "number" ? offset : offset(instant);
  return (Number.isFinite(minutes) ? minutes : 0) * 60_000;
}

/**
 * The first instant of the local day `ts` falls in.
 *
 * The offset is read at that midnight, not at `ts`: on the day the clocks
 * change it differs by an hour between morning and evening, and a day cut at
 * the offset of each request would split into two buckets. Where the clocks
 * jump at midnight and 00:00 never happens, the day starts at the jump.
 */
export function dayStart(ts: number, offset: OffsetAt = 0): number {
  const localDay = Math.floor((ts + offsetMs(offset, ts)) / TIER_DAY) * TIER_DAY;
  return localDay - offsetMs(offset, localDay - offsetMs(offset, ts));
}

/** The start of the bucket `ts` falls in: on the epoch below a day, at local midnight for a day. */
export function bucketStart(ts: number, tier: number, offset: OffsetAt = 0): number {
  if (tier >= TIER_DAY) return dayStart(ts, offset);
  if (tier <= 0) return ts;
  return Math.floor(ts / tier) * tier;
}

/** Below which instant each tier, and the daily lists, may go. */
export function purgeCutoffs(now: number): { tiers: Record<TrafficTier, number>; top: number } {
  return {
    tiers: {
      [TIER_5M]: now - KEEP_MS[TIER_5M],
      [TIER_HOUR]: now - KEEP_MS[TIER_HOUR],
      [TIER_DAY]: now - KEEP_MS[TIER_DAY],
    },
    top: now - KEEP_TOP_MS,
  };
}

// --- Counts ------------------------------------------------------------------------------------

/** One row of `traffic_samples`, without its key. */
export interface TrafficCounts {
  requests: number;
  pageviews: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  /** Answered with the panel's page (maintenance, or the app waking up): in no class, no time, no page view. */
  pageServed: number;
  bots: number;
  bytes: number;
  latency: number[];
}

export function emptyCounts(): TrafficCounts {
  return { requests: 0, pageviews: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, pageServed: 0, bots: 0, bytes: 0, latency: emptyHistogram() };
}

export function addLine(counts: TrafficCounts, line: TrafficLine, cls: LineClass): TrafficCounts {
  counts.requests++;
  counts.bytes += line.bytes;
  if (cls.bot) counts.bots++;
  if (line.pageServed) {
    counts.pageServed++;
    return counts;
  }
  if (line.status >= 500) counts.s5xx++;
  else if (line.status >= 400) counts.s4xx++;
  else if (line.status >= 300) counts.s3xx++;
  else if (line.status >= 200) counts.s2xx++;
  if (cls.pageView) counts.pageviews++;
  if (line.upstreamMs !== null) counts.latency[latencyBin(line.upstreamMs)]++;
  return counts;
}

export function mergeCounts(into: TrafficCounts, from: TrafficCounts): TrafficCounts {
  into.requests += from.requests;
  into.pageviews += from.pageviews;
  into.s2xx += from.s2xx;
  into.s3xx += from.s3xx;
  into.s4xx += from.s4xx;
  into.s5xx += from.s5xx;
  into.pageServed += from.pageServed;
  into.bots += from.bots;
  into.bytes += from.bytes;
  addHistograms(into.latency, from.latency);
  return into;
}

/** The requests people made: what a day's visitors are shared out by (`visitorsInWindow`). */
export function humanRequests(counts: Pick<TrafficCounts, "requests" | "bots">): number {
  return Math.max(0, counts.requests - counts.bots);
}

/** Server errors among the answers the app gave: the panel's own page is not one of them. */
export function errorRate(counts: Pick<TrafficCounts, "requests" | "pageServed" | "s5xx">): number | null {
  const answered = counts.requests - counts.pageServed;
  return answered > 0 ? counts.s5xx / answered : null;
}

// --- Unique visitors: HyperLogLog ----------------------------------------------------------------

/** 2^12 registers of one byte: 4 KB a sketch, about 1.6% standard error. */
export const HLL_P = 12;
export const HLL_M = 1 << HLL_P;

export function hllNew(): Uint8Array {
  return new Uint8Array(HLL_M);
}

/**
 * Add a 64-bit hash, given as its two 32-bit halves (`hi` first). The top
 * twelve bits pick the register, which keeps the longest run of leading zeros
 * seen in the other 52, plus one. True when the register changed.
 */
export function hllAdd(registers: Uint8Array, hi: number, lo: number): boolean {
  const index = hi >>> (32 - HLL_P);
  const head = hi & ((1 << (32 - HLL_P)) - 1);
  let rank: number;
  if (head !== 0) rank = Math.clz32(head) - HLL_P + 1;
  else if (lo !== 0) rank = 32 - HLL_P + Math.clz32(lo) + 1;
  else rank = 64 - HLL_P + 1;
  if (rank <= registers[index]) return false;
  registers[index] = rank;
  return true;
}

/** The union of two sketches, into the first. */
export function hllMerge(into: Uint8Array, from: Uint8Array): Uint8Array {
  for (let i = 0; i < into.length && i < from.length; i++) {
    if (from[i] > into[i]) into[i] = from[i];
  }
  return into;
}

/**
 * The estimate: the harmonic mean of the registers, and linear counting while
 * many are still empty, where it is the better of the two. The hash is 64
 * bits wide, so the large-range correction of the original paper is not
 * needed.
 */
export function hllCount(registers: Uint8Array): number {
  const m = registers.length;
  let sum = 0;
  let zeros = 0;
  for (let i = 0; i < m; i++) {
    sum += 2 ** -registers[i];
    if (registers[i] === 0) zeros++;
  }
  const alpha = 0.7213 / (1 + 1.079 / m);
  const estimate = (alpha * m * m) / sum;
  if (estimate <= 2.5 * m && zeros > 0) return Math.round(m * Math.log(m / zeros));
  return Math.round(estimate);
}

/** A sketch as the store keeps it: base64 text, the same on both drivers. */
export function hllEncode(registers: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < registers.length; i++) binary += String.fromCharCode(registers[i]);
  return btoa(binary);
}

/** A stored sketch, or a new one when it is not one: a few visitors lost beats a day that cannot be read. */
export function hllDecode(raw: string | null | undefined): Uint8Array {
  if (!raw) return hllNew();
  try {
    const binary = atob(raw);
    if (binary.length !== HLL_M) return hllNew();
    const out = new Uint8Array(HLL_M);
    for (let i = 0; i < HLL_M; i++) out[i] = Math.min(64, binary.charCodeAt(i));
    return out;
  } catch {
    return hllNew();
  }
}

// --- The setting ------------------------------------------------------------------------------------

export const TRAFFIC_SETTING = "traffic";
export const TRAFFIC_SALT_SETTING = "traffic_salt";

export interface TrafficSettings {
  /** The names' blocks write their logs and the panel reads them. Off when there is no setting. */
  enabled: boolean;
  /** Write the classic log too, for fail2ban and the like: a block's own `access_log` replaces the inherited one. */
  copyToNginxLog: boolean;
  /** Why the panel turned it off by itself: nginx refused to write the logs. */
  problem: string | null;
}

export function parseTrafficSettings(raw: string | null | undefined): TrafficSettings {
  const off: TrafficSettings = { enabled: false, copyToNginxLog: false, problem: null };
  if (!raw) return off;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return off;
    return {
      enabled: parsed.enabled === true,
      copyToNginxLog: parsed.copyToNginxLog === true,
      problem: typeof parsed.problem === "string" && parsed.problem ? parsed.problem.slice(0, 500) : null,
    };
  } catch {
    return off;
  }
}

/** Where the traffic suite drops logs for the reader to read, in place of nginx. */
export const TEST_TRAFFIC_DIR_ENV = "RUNPANEL_TEST_TRAFFIC_DIR";

/**
 * The directory read instead of nginx's logs, for the traffic suite only. A
 * production build — every real panel — ignores it unless
 * `RUNPANEL_ALLOW_TEST_OVERRIDES=1` says so as well, the fence
 * `lib/github-oauth.ts` puts around its own stand-in; and it must be an
 * absolute path. Not documented: an operator has no reason to set it.
 */
export function testTrafficDir(env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = env[TEST_TRAFFIC_DIR_ENV]?.trim();
  if (!raw) return null;
  if (env.NODE_ENV === "production" && env.RUNPANEL_ALLOW_TEST_OVERRIDES !== "1") return null;
  return /^(?:\/|[A-Za-z]:[\\/])/.test(raw) ? raw : null;
}

/** The day's salt of the visitors' hashes: changed at midnight, the old one forgotten. */
export interface TrafficSalt {
  day: number;
  salt: string;
}

export function parseTrafficSalt(raw: string | null | undefined): TrafficSalt | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed?.day !== "number" || !Number.isFinite(parsed.day)) return null;
    if (typeof parsed.salt !== "string" || !/^[0-9a-f]{32,128}$/.test(parsed.salt)) return null;
    return { day: parsed.day, salt: parsed.salt };
  } catch {
    return null;
  }
}

// --- Daily lists ------------------------------------------------------------------------------------

/** What one project remembers of a day's pages or referrers while it counts. */
export const TOP_MEMORY = 1000;
/** What is written down of it. */
export const TOP_KEEP = 50;

/**
 * Count one more for `value`, keeping the list bounded. Past `TOP_MEMORY`
 * entries the rarest half goes: a scanner trying ten thousand random paths
 * costs a sort now and then, not the memory of ten thousand.
 */
export function bumpTop(counts: Map<string, number>, value: string, by = 1, limit = TOP_MEMORY): void {
  counts.set(value, (counts.get(value) ?? 0) + by);
  if (counts.size <= limit) return;
  const kept = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, Math.floor(limit / 2));
  counts.clear();
  for (const [key, hits] of kept) counts.set(key, hits);
}

/** The most frequent first, ties by name, so a list never reshuffles between two polls. */
export function topEntries(counts: ReadonlyMap<string, number>, keep = TOP_KEEP): { value: string; hits: number }[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, keep)
    .map(([value, hits]) => ({ value, hits }));
}

// --- Reading it back ------------------------------------------------------------------------------------

export const TRAFFIC_RANGES = ["24h", "7d", "30d"] as const;
export type TrafficRange = (typeof TRAFFIC_RANGES)[number];

export function isTrafficRange(value: unknown): value is TrafficRange {
  return TRAFFIC_RANGES.includes(value as TrafficRange);
}

/**
 * What each period reads: the last day in five minutes, the week by the hour,
 * the month by the reader's days, made of hours.
 */
export const TRAFFIC_RANGE_SPECS: Record<TrafficRange, { span: number; tier: TrafficTier; step: number }> = {
  "24h": { span: TIER_DAY, tier: TIER_5M, step: TIER_5M },
  "7d": { span: 7 * TIER_DAY, tier: TIER_HOUR, step: TIER_HOUR },
  "30d": { span: 30 * TIER_DAY, tier: TIER_HOUR, step: TIER_DAY },
};

/** A stored row as the reader needs it: when, and its counts. */
export interface CountsAt {
  ts: number;
  counts: TrafficCounts;
}

/** The counts of every row, added up. */
export function sumCounts(rows: readonly CountsAt[]): TrafficCounts {
  const total = emptyCounts();
  for (const row of rows) mergeCounts(total, row.counts);
  return total;
}

/**
 * Rows regrouped into points `step` apart, from `from` to `to`, with every
 * point in between: no row means nobody came, a zero and not a gap — except
 * before `since`, the first instant anything was counted, where nobody was
 * counting.
 *
 * `offsetMinutes` shifts the grid for a step of a day, so the month's points
 * are the reader's days (`getTimezoneOffset()` terms: Rome in winter is -60).
 */
export function seriesPoints(
  rows: readonly CountsAt[],
  opts: { from: number; to: number; step: number; since: number | null; offsetMinutes?: number }
): { t: number[]; points: (TrafficCounts | null)[] } {
  const shift = opts.step >= TIER_DAY ? -(opts.offsetMinutes ?? 0) * 60_000 : 0;
  const align = (ts: number) => Math.floor((ts + shift) / opts.step) * opts.step - shift;
  const grouped = new Map<number, TrafficCounts>();
  for (const row of rows) {
    if (row.ts < align(opts.from) || row.ts > opts.to) continue;
    const key = align(row.ts);
    let point = grouped.get(key);
    if (!point) {
      point = emptyCounts();
      grouped.set(key, point);
    }
    mergeCounts(point, row.counts);
  }
  const t: number[] = [];
  const points: (TrafficCounts | null)[] = [];
  const since = opts.since === null ? null : align(opts.since);
  for (let ts = align(opts.from); ts <= opts.to; ts += opts.step) {
    t.push(ts);
    const point = grouped.get(ts);
    points.push(point ?? (since !== null && ts >= since ? emptyCounts() : null));
  }
  return { t, points };
}

export interface DayVisitors {
  /** The local day's first instant (`dayStart`). */
  day: number;
  /** Its estimate: the closed day's number, or today's sketch counted now. */
  visitors: number;
  /** People's requests over the whole day. */
  humans: number;
}

/**
 * Visitors over a window, from per-day counts.
 *
 * A person is counted once a day (the sketch is the day's), so a window is the
 * sum of its days — and a day the window only partly covers adds the share of
 * its visitors that its people's requests inside the window are of the whole
 * day's. The yesterday of a "last 24 hours" adds its evening, not all of it.
 * `humansInWindow` maps each day to its people's requests inside the window.
 */
export function visitorsInWindow(days: readonly DayVisitors[], humansInWindow: ReadonlyMap<number, number>): number {
  let total = 0;
  for (const day of days) {
    const inside = humansInWindow.get(day.day) ?? 0;
    if (day.visitors <= 0 || day.humans <= 0 || inside <= 0) continue;
    total += day.visitors * Math.min(1, inside / day.humans);
  }
  return Math.round(total);
}
