/**
 * An app's error, cleaned before anything of it is written.
 *
 * What an SDK sends can carry anything the app had in hand: the request's
 * cookies and its `Authorization`, a form's password, a user's email and IP,
 * a token pasted into a log line, the local variables of every frame. None
 * of that is needed to fix the error, and all of it would sit in the store,
 * in a note an assistant reads, in an export. So the event is rebuilt here
 * from what is worth keeping, field by field, and every string in it passes
 * the rules below:
 *
 *  - removed: the request's cookies, body and environment, the headers that
 *    authenticate or name the visitor's address, the frames' variables, the
 *    user's email and IP (only id and name stay), the module list and the
 *    debug files;
 *  - «[Filtrato]» for the value of any key that reads like a secret —
 *    password, secret, token, api key, auth, session, csrf, card — in
 *    headers, query strings, tags, `extra`, contexts and breadcrumbs, and in
 *    `key=value` text;
 *  - «[Filtrato]» for what looks like a credential wherever it is: one inside
 *    a URL, a `Bearer` or `Basic` value, a RunPanel token, a GitHub token, an
 *    AWS key id, a JWT, a private key block, an email address, and a card
 *    number that passes the Luhn check;
 *  - then `filterText`, the caller's: the project's own variable values out
 *    (`redactValues` in lib/redact.ts, which this file cannot import).
 *
 * Long strings, long lists and deep objects are cut, and an event that is
 * still too big loses its least useful parts until it fits.
 *
 * Pure and with zero imports: the unit suite holds it against envelopes the
 * real SDKs recorded (tests/fixtures/sentry/).
 */

export const FILTERED = "[Filtrato]";

/** An event is stored at most this big, as JSON. */
export const STORED_EVENT_MAX_BYTES = 200 * 1024;
/** The last breadcrumbs kept. */
export const BREADCRUMBS_MAX = 50;
/** Frames kept per stack, the ones nearest the error first among them. */
export const FRAMES_MAX = 100;

// --- Keys ------------------------------------------------------------------------------------

const SENSITIVE_TOKENS = new Set([
  "password",
  "passwd",
  "pwd",
  "pass",
  "passphrase",
  "secret",
  "secrets",
  "token",
  "auth",
  "authorization",
  "authentication",
  "session",
  "sessionid",
  "sessid",
  "sid",
  "csrf",
  "xsrf",
  "card",
  "cardnumber",
  "cc",
  "cvv",
  "cvc",
  "cookie",
  "cookies",
  "jwt",
  "apikey",
  "signature",
  "otp",
  "credential",
  "credentials",
  "privatekey",
  "bearer",
  "pin",
  "iban",
]);

const SENSITIVE_JOINED =
  /(password|passwd|secret|apikey|accesskey|privatekey|authtoken|accesstoken|refreshtoken|idtoken|clientsecret|sessionid|sessionkey|sessid|creditcard|cardnumber|csrftoken|xsrftoken)/;

/**
 * Whether a key names a secret. Read by its words, so `authorName` is not
 * `auth` and `discard` is not `card`, while `x-api-key`, `sessionId`,
 * `PHPSESSID` and `connect.sid` all are.
 */
export function isSensitiveKey(key: string): boolean {
  if (typeof key !== "string" || !key) return false;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => SENSITIVE_TOKENS.has(token))) return true;
  return SENSITIVE_JOINED.test(tokens.join(""));
}

/** Headers never kept: what authenticates, and what names the visitor's address. */
const DROPPED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-sentry-auth",
  "x-forwarded-for",
  "x-real-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "fastly-client-ip",
  "forwarded",
]);

// --- Text ------------------------------------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Visa, Mastercard, Amex, Diners, Discover, JCB, Maestro and UnionPay start like this; a timestamp in ms does not. */
const CARD_PREFIX = /^(4|5[0-9]|2[2-7]|3[047689]|6)/;

/** Whether a run of digits is a card number: 13 to 19 of them, a known prefix and the Luhn check. */
export function isCardNumber(raw: string): boolean {
  const digits = raw.replace(/[ -]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  return CARD_PREFIX.test(digits) && luhn(digits);
}

/** A credential-looking value after `Bearer` or `Basic`: not a word of a sentence. */
function looksLikeCredential(value: string): boolean {
  return /\d/.test(value) || /=$/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)) || /[._~+/-]/.test(value);
}

const KEY_STEMS =
  "password|passwd|pwd|pass|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|session|sessid|sid|csrf|xsrf|cookie|credential|card|cvv|cvc|jwt|signature|otp|pin|iban";

/*
  Every pattern is bounded where it repeats, and starts at a word boundary
  or a fixed prefix: these run over every string of an event, a 4 KB blob of
  base64 included, and an unbounded `[a-z]*` before a literal would make
  that quadratic.
*/
const TEXT_RULES: Array<[RegExp, (match: string, ...groups: string[]) => string]> = [
  // A private key, even one cut off by the end of the text.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => FILTERED],
  // Credentials inside a URL, any scheme: the host stays, it says where.
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s@]{1,256})@/gi, (_m, scheme) => `${scheme}${FILTERED}@`],
  // `Bearer …`, `Basic …`: an Authorization value that reached a message.
  [/\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi, (m, word, space, value) => (looksLikeCredential(value) ? `${word}${space}${FILTERED}` : m)],
  // Token shapes: RunPanel's, GitHub's, AWS key ids, JWTs, Stripe, Slack, Google.
  [/\brpk_[A-Za-z0-9_-]{16,}/g, () => FILTERED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, () => FILTERED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, () => FILTERED],
  [/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, () => FILTERED],
  [/\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, () => FILTERED],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, () => FILTERED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, () => FILTERED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, () => FILTERED],
  // A query string's secrets: `?token=…&page=2` keeps the page.
  [/([?&;])([^=&#\s?]{1,100})=([^&#\s]*)/g, (m, sep, key, value) => (value && isSensitiveKey(safeDecode(key)) ? `${sep}${key}=${FILTERED}` : m)],
  // `password=…`, `"token": "…"`, `api_key: …` in a log line or a message.
  [
    new RegExp(`\\b([\\w.-]{0,40}?(?:${KEY_STEMS})[\\w.-]{0,40})(["']?[ \\t]{0,4}[:=][ \\t]{0,4}["']?)([^\\s"'&,;<>\\]})]{1,500})`, "gi"),
    // A value a rule above already filtered stays as it is: `[Filtrato` would
    // otherwise match up to its bracket and leave one behind.
    (m, key, sep, value) => (isSensitiveKey(key) && !value.startsWith("[Filtrato") ? `${key}${sep}${FILTERED}` : m),
  ],
  // An email address.
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g, () => FILTERED],
  // A card number.
  [/\b(?:\d[ -]?){12,18}\d\b/g, (m) => (isCardNumber(m) ? FILTERED : m)],
];

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** The panel's own rules over one string. */
export function scrubText(text: string): string {
  let out = text;
  for (const [pattern, replace] of TEXT_RULES) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replace as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

// --- Shapes -----------------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

interface Ctx {
  text(value: string, max?: number): string;
  /** The same rules, without the caller's filter: fields whose value is the panel's own words. */
  plain(value: string, max?: number): string;
}

function makeCtx(filterText?: (text: string) => string): Ctx {
  return {
    text(value, max = 4096) {
      const scrubbed = scrubText(cut(value, max * 2));
      return cut(filterText ? filterText(scrubbed) : scrubbed, max);
    },
    plain(value, max = 200) {
      return cut(scrubText(value), max);
    },
  };
}

/** Anything, cleaned: strings through the rules, secret keys filtered, sizes cut. */
function scrubAny(value: unknown, ctx: Ctx, depth = 0): Json | undefined {
  if (value === null) return null;
  if (typeof value === "string") return ctx.text(value, 2000);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= 6) return "[…]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => scrubAny(item, ctx, depth + 1) ?? null);
  }
  if (isObj(value)) {
    const out: { [key: string]: Json } = {};
    let count = 0;
    for (const [key, inner] of Object.entries(value)) {
      if (count++ >= 100) break;
      const name = cut(key, 100);
      if (inner !== null && inner !== undefined && isSensitiveKey(key)) {
        out[name] = FILTERED;
        continue;
      }
      const cleaned = scrubAny(inner, ctx, depth + 1);
      if (cleaned !== undefined) out[name] = cleaned;
    }
    return out;
  }
  return undefined;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A URL with its credentials and its secret query values filtered. */
function scrubUrl(value: unknown, ctx: Ctx): string | null {
  const text = str(value);
  return text === null ? null : ctx.text(text, 2000);
}

/** Headers as an object, from an object or a list of pairs, without the ones never kept. */
function scrubHeaders(value: unknown, ctx: Ctx): Obj | null {
  const pairs: [string, unknown][] = Array.isArray(value)
    ? value.filter((pair): pair is [string, unknown] => Array.isArray(pair) && typeof pair[0] === "string").map((pair) => [pair[0], pair[1]])
    : isObj(value)
      ? Object.entries(value)
      : [];
  if (pairs.length === 0) return null;
  const out: Obj = {};
  for (const [name, raw] of pairs.slice(0, 100)) {
    if (DROPPED_HEADERS.has(name.toLowerCase())) continue;
    const text = str(raw);
    if (text === null) continue;
    out[cut(name, 100)] = isSensitiveKey(name) ? FILTERED : ctx.text(text, 1000);
  }
  return out;
}

/** A query string as text, its secret values filtered, from a string, an object or a list of pairs. */
function scrubQuery(value: unknown, ctx: Ctx): string | null {
  let pairs: [string, string][];
  if (typeof value === "string") {
    const text = value.replace(/^\?/, "");
    if (!text) return null;
    return ctx.text(`?${text}`, 2000).slice(1);
  }
  if (Array.isArray(value)) {
    pairs = value
      .filter((pair): pair is [string, unknown] => Array.isArray(pair) && typeof pair[0] === "string")
      .map((pair) => [pair[0], str(pair[1]) ?? ""]);
  } else if (isObj(value)) {
    pairs = Object.entries(value).map(([key, inner]) => [key, str(inner) ?? ""]);
  } else return null;
  if (pairs.length === 0) return null;
  return pairs
    .slice(0, 100)
    .map(([key, inner]) => `${encodeURIComponent(key)}=${isSensitiveKey(key) ? FILTERED : encodeURIComponent(ctx.text(inner, 500))}`)
    .join("&");
}

function scrubFrame(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  for (const key of ["filename", "abs_path", "module", "function", "package", "platform"]) {
    const text = str(value[key]);
    if (text !== null) out[key] = ctx.text(text, 500);
  }
  for (const key of ["lineno", "colno"]) {
    const n = num(value[key]);
    if (n !== null) out[key] = n;
  }
  if (typeof value.in_app === "boolean") out.in_app = value.in_app;
  const line = str(value.context_line);
  if (line !== null) out.context_line = ctx.text(line, 300);
  for (const key of ["pre_context", "post_context"]) {
    const lines = value[key];
    if (Array.isArray(lines)) out[key] = lines.slice(-5).map((l) => ctx.text(str(l) ?? "", 300));
  }
  // `vars`, the frame's local variables, never.
  return out;
}

function scrubStacktrace(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value) || !Array.isArray(value.frames)) return null;
  let frames = value.frames;
  if (frames.length > FRAMES_MAX) frames = [...frames.slice(0, 10), ...frames.slice(-(FRAMES_MAX - 10))];
  const out: Obj = { frames: frames.map((f) => scrubFrame(f, ctx)).filter((f): f is Obj => f !== null) };
  if (value.frames.length > FRAMES_MAX) out.frames_omitted = value.frames.length - FRAMES_MAX;
  return out;
}

function scrubException(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  const type = str(value.type);
  if (type !== null) out.type = ctx.text(type, 200);
  const text = str(value.value);
  if (text !== null) out.value = ctx.text(text, 4096);
  const moduleName = str(value.module);
  if (moduleName !== null) out.module = ctx.text(moduleName, 200);
  if (isObj(value.mechanism)) {
    const mechanism: Obj = {};
    const mtype = str(value.mechanism.type);
    if (mtype !== null) mechanism.type = ctx.plain(mtype, 100);
    if (typeof value.mechanism.handled === "boolean") mechanism.handled = value.mechanism.handled;
    if (typeof value.mechanism.synthetic === "boolean") mechanism.synthetic = value.mechanism.synthetic;
    out.mechanism = mechanism;
  }
  const stacktrace = scrubStacktrace(value.stacktrace, ctx);
  if (stacktrace) out.stacktrace = stacktrace;
  return out;
}

/** `{ values: [...] }` or a bare list, as a list. */
function valuesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isObj(value) && Array.isArray(value.values)) return value.values;
  return [];
}

function scrubBreadcrumb(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  const timestamp = value.timestamp;
  if (typeof timestamp === "number" || typeof timestamp === "string") out.timestamp = timestamp;
  for (const key of ["type", "category", "level"]) {
    const text = str(value[key]);
    if (text !== null) out[key] = ctx.plain(text, 100);
  }
  const message = str(value.message);
  if (message !== null) out.message = ctx.text(message, 1024);
  if (isObj(value.data)) {
    const data = scrubAny(value.data, ctx, 3);
    if (data !== undefined) out.data = data;
  }
  return out;
}

function scrubRequest(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  const url = scrubUrl(value.url, ctx);
  if (url) out.url = url;
  const method = str(value.method);
  if (method) out.method = ctx.plain(method.toUpperCase(), 16);
  const query = scrubQuery(value.query_string, ctx);
  if (query) out.query_string = query;
  const headers = scrubHeaders(value.headers, ctx);
  if (headers && Object.keys(headers).length > 0) out.headers = headers;
  // The body, the cookies and the server's environment (REMOTE_ADDR…): never.
  return Object.keys(out).length > 0 ? out : null;
}

function scrubUser(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  for (const key of ["id", "username", "name"]) {
    const text = str(value[key]);
    if (text !== null && text !== "{{auto}}") out[key] = ctx.text(text, 200);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function scrubTags(value: unknown, ctx: Ctx): Obj | null {
  const pairs: [string, unknown][] = Array.isArray(value)
    ? value.filter((pair): pair is [string, unknown] => Array.isArray(pair) && typeof pair[0] === "string").map((pair) => [pair[0], pair[1]])
    : isObj(value)
      ? Object.entries(value)
      : [];
  if (pairs.length === 0) return null;
  const out: Obj = {};
  for (const [key, raw] of pairs.slice(0, 50)) {
    const text = str(raw) ?? (typeof raw === "boolean" ? String(raw) : null);
    if (text === null) continue;
    out[cut(key, 64)] = isSensitiveKey(key) ? FILTERED : ctx.text(text, 200);
  }
  return out;
}

function scrubSdk(value: unknown, ctx: Ctx): Obj | null {
  if (!isObj(value)) return null;
  const out: Obj = {};
  const name = str(value.name);
  if (name) out.name = ctx.plain(name, 100);
  const version = str(value.version);
  if (version) out.version = ctx.plain(version, 50);
  if (Array.isArray(value.integrations)) {
    out.integrations = value.integrations.filter((i): i is string => typeof i === "string").slice(0, 60).map((i) => ctx.plain(i, 80));
  }
  if (Array.isArray(value.packages)) {
    out.packages = value.packages
      .filter(isObj)
      .slice(0, 20)
      .map((p) => ({ name: ctx.plain(str(p.name) ?? "", 120), version: ctx.plain(str(p.version) ?? "", 50) }));
  }
  return out;
}

function scrubLogentry(value: unknown, ctx: Ctx): Obj | null {
  if (typeof value === "string") return { formatted: ctx.text(value, 8192) };
  if (!isObj(value)) return null;
  const out: Obj = {};
  const message = str(value.message);
  if (message !== null) out.message = ctx.text(message, 8192);
  const formatted = str(value.formatted);
  if (formatted !== null) out.formatted = ctx.text(formatted, 8192);
  // `params` are what the formatted text already says.
  return Object.keys(out).length > 0 ? out : null;
}

/** The top-level fields kept as they are, cleaned. Everything not named here is dropped. */
const PLAIN_FIELDS: [string, number][] = [
  ["platform", 64],
  ["logger", 200],
  ["server_name", 200],
  ["transaction", 500],
  ["culprit", 500],
  ["dist", 64],
];

/**
 * The event as it is stored: rebuilt from the fields worth keeping, every
 * string through the rules and `filterText`. `environment` and `release` are
 * the caller's to clean (lib/error-envelope.ts): they are what the event is
 * filed under, and the project's own values must not rewrite them.
 */
export function scrubEvent(raw: Obj, opts: { filterText?: (text: string) => string } = {}): Obj {
  const ctx = makeCtx(opts.filterText);
  const event: Obj = {};
  const id = str(raw.event_id);
  if (id) event.event_id = ctx.plain(id, 64);
  if (typeof raw.timestamp === "number" || typeof raw.timestamp === "string") event.timestamp = raw.timestamp;
  const level = str(raw.level);
  if (level) event.level = ctx.plain(level, 16);
  for (const [key, max] of PLAIN_FIELDS) {
    const text = str(raw[key]);
    if (text) event[key] = ctx.text(text, max);
  }

  const message = scrubLogentry(raw.logentry ?? raw.message, ctx);
  if (message) event.logentry = message;
  if (raw.logentry && typeof raw.message === "string") event.message = ctx.text(raw.message, 8192);

  const exceptions = valuesOf(raw.exception)
    .slice(-10)
    .map((e) => scrubException(e, ctx))
    .filter((e): e is Obj => e !== null);
  if (exceptions.length > 0) event.exception = { values: exceptions };

  const stacktrace = scrubStacktrace(raw.stacktrace, ctx);
  if (stacktrace) event.stacktrace = stacktrace;

  const threads = valuesOf(raw.threads)
    .filter(isObj)
    .filter((t) => t.crashed === true || t.current === true || valuesOf(raw.threads).length === 1)
    .slice(0, 3)
    .map((t) => {
      const out: Obj = {};
      const name = str(t.name);
      if (name) out.name = ctx.plain(name, 100);
      if (typeof t.crashed === "boolean") out.crashed = t.crashed;
      if (typeof t.current === "boolean") out.current = t.current;
      const st = scrubStacktrace(t.stacktrace, ctx);
      if (st) out.stacktrace = st;
      return out;
    });
  if (threads.length > 0) event.threads = { values: threads };

  const breadcrumbs = valuesOf(raw.breadcrumbs)
    .slice(-BREADCRUMBS_MAX)
    .map((b) => scrubBreadcrumb(b, ctx))
    .filter((b): b is Obj => b !== null);
  if (breadcrumbs.length > 0) event.breadcrumbs = { values: breadcrumbs };

  const request = scrubRequest(raw.request, ctx);
  if (request) event.request = request;
  const user = scrubUser(raw.user, ctx);
  if (user) event.user = user;
  const tags = scrubTags(raw.tags, ctx);
  if (tags && Object.keys(tags).length > 0) event.tags = tags;
  if (isObj(raw.extra)) {
    const extra = scrubAny(raw.extra, ctx, 1);
    if (extra && typeof extra === "object" && Object.keys(extra).length > 0) event.extra = extra;
  }
  if (isObj(raw.contexts)) {
    const contexts = scrubAny(raw.contexts, ctx, 1);
    if (contexts && typeof contexts === "object" && Object.keys(contexts).length > 0) event.contexts = contexts;
  }
  const sdk = scrubSdk(raw.sdk, ctx);
  if (sdk) event.sdk = sdk;
  if (Array.isArray(raw.fingerprint)) {
    event.fingerprint = raw.fingerprint.filter((p): p is string | number => typeof p === "string" || typeof p === "number").slice(0, 20).map((p) => ctx.plain(String(p), 200));
  }
  return fitEvent(event);
}

function byteLength(value: unknown): number {
  const text = JSON.stringify(value);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
  }
  return n;
}

function stacks(event: Obj): Obj[] {
  const out: Obj[] = [];
  for (const e of valuesOf(event.exception)) if (isObj(e) && isObj(e.stacktrace)) out.push(e.stacktrace);
  for (const t of valuesOf(event.threads)) if (isObj(t) && isObj(t.stacktrace)) out.push(t.stacktrace);
  if (isObj(event.stacktrace)) out.push(event.stacktrace);
  return out;
}

/**
 * Smaller and smaller until it fits `STORED_EVENT_MAX_BYTES`: first the code
 * around each line, then the older breadcrumbs, then `extra` and the
 * contexts, then frames far from the error. What stays is always the title,
 * the place and the nearest frames.
 */
export function fitEvent(event: Obj, max = STORED_EVENT_MAX_BYTES): Obj {
  if (byteLength(event) <= max) return event;
  for (const st of stacks(event)) {
    for (const frame of valuesOf(st.frames)) {
      if (isObj(frame)) {
        delete frame.pre_context;
        delete frame.post_context;
      }
    }
  }
  if (byteLength(event) <= max) return event;
  const crumbs = valuesOf(event.breadcrumbs);
  if (crumbs.length > 10) event.breadcrumbs = { values: crumbs.slice(-10) };
  if (byteLength(event) <= max) return event;
  delete event.extra;
  delete event.contexts;
  if (byteLength(event) <= max) return event;
  for (const st of stacks(event)) {
    const frames = valuesOf(st.frames);
    if (frames.length > 20) {
      st.frames = frames.slice(-20);
      st.frames_omitted = (num(st.frames_omitted) ?? 0) + frames.length - 20;
    }
  }
  if (byteLength(event) <= max) return event;
  delete event.breadcrumbs;
  delete event.request;
  delete event.threads;
  delete event.sdk;
  if (byteLength(event) <= max) return event;
  // Only a pathological event gets here: a message or a value of megabytes.
  const out: Obj = {};
  for (const key of ["event_id", "timestamp", "level", "platform", "transaction"]) if (event[key] !== undefined) out[key] = event[key];
  const tiny = makeCtx();
  if (isObj(event.logentry)) out.logentry = { formatted: tiny.plain(str(event.logentry.formatted) ?? str(event.logentry.message) ?? "", 2000) };
  const last = valuesOf(event.exception).filter(isObj).slice(-1)[0];
  if (last) {
    out.exception = {
      values: [
        {
          type: tiny.plain(str(last.type) ?? "", 200),
          value: tiny.plain(str(last.value) ?? "", 2000),
          ...(isObj(last.stacktrace) ? { stacktrace: { frames: valuesOf(last.stacktrace.frames).slice(-10) } } : {}),
        },
      ],
    };
  }
  return out;
}

/** The size of an event as stored. */
export function storedSize(event: Obj): number {
  return byteLength(event);
}
