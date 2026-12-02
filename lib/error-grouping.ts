/**
 * Which errors are the same error: ten events of one bug are one row with
 * ten events, and a bug that moves three lines down in the next commit is
 * still the same row.
 *
 * The rule, in order:
 *
 *  1. the SDK's own `fingerprint`, when the app set one; `{{ default }}` in it
 *     stands for the rule below;
 *  2. the exception's type and the app's own frames — the module, or the
 *     file without its folders of deploy and the hashes of a bundle, and the
 *     function — never a line number. A frame is the app's when the SDK
 *     says `in_app`; when it says nothing, when it is not under
 *     `node_modules`, `site-packages` or `dist-packages`, nor Node's own;
 *  3. no stack: the type and the message, with numbers, UUIDs and hex
 *     replaced, so «Order 1234 not found» and «Order 99 not found» are one;
 *  4. no exception: the message's template (`logentry.message`), or the
 *     message the same way.
 *
 * The result is a key: the caller hashes it (sha256, 32 characters) into the
 * stored fingerprint. Title and «dove» come from the app's frame nearest the
 * error, the last one.
 *
 * Pure and with zero imports: the unit suite loads it directly.
 */

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function valuesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isObj(value) && Array.isArray(value.values)) return value.values;
  return [];
}

export interface Frame {
  filename?: string;
  abs_path?: string;
  module?: string;
  function?: string;
  lineno?: number;
  in_app?: boolean;
}

function framesOf(stacktrace: unknown): Frame[] {
  if (!isObj(stacktrace)) return [];
  return valuesOf(stacktrace.frames).filter(isObj) as Frame[];
}

// --- Files, functions, messages ---------------------------------------------------------------

/** Whether a path belongs to a library or to Node itself. */
function isLibraryPath(path: string): boolean {
  return (
    /(^|[/\\])(node_modules|site-packages|dist-packages|\.pnpm|bower_components|vendor\/bundle)([/\\]|$)/.test(path) ||
    /^(node:|internal[/\\]|<anonymous>|native\b|\[native code\])/.test(path) ||
    path === "<anonymous>"
  );
}

/** Whether a frame is the app's: what the SDK says, else what the path says. */
export function isAppFrame(frame: Frame): boolean {
  if (typeof frame.in_app === "boolean") return frame.in_app;
  const path = frame.abs_path ?? frame.filename ?? "";
  if (!path) return Boolean(frame.module) && !/^(node:|internal\b)/.test(frame.module ?? "");
  return !isLibraryPath(path);
}

/** A segment of a path that is a build's: a long mix of letters and digits. */
function isHashSegment(segment: string): boolean {
  return segment.length >= 16 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment);
}

/** A hash inside a file name, before its extension: `main.3f2a1b9c.js`, `index-DiwrgTda.js`. */
function stripNameHash(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  let base = dot > 0 ? name.slice(0, dot) : name;
  for (;;) {
    const m = /^(.*?)[.-]([A-Za-z0-9_]{6,})$/.exec(base);
    if (!m) break;
    const tail = m[2];
    const hashy = /\d/.test(tail) || (/[a-z]/.test(tail) && /[A-Z]/.test(tail));
    if (!hashy || !m[1]) break;
    base = m[1];
  }
  if (/^\d+$/.test(base)) base = "<n>";
  return base + ext;
}

/**
 * A file as the grouping sees it: no scheme or host, no query, no folder of
 * a deploy, no hash of a bundle, and only its last three parts — the folder
 * the panel deploys into changes, the app's own layout does not.
 */
export function normalizeFile(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/");
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  path = path.replace(/^(webpack-internal:|webpack:|app:|file:)\/*/i, "/");
  path = path.replace(/[?#].*$/, "");
  const segments = path
    .split("/")
    .filter((s) => s && s !== "." && s !== "~")
    .map((s) => (isHashSegment(s) ? "*" : /^\d+$/.test(s) ? "<n>" : s));
  if (segments.length === 0) return "";
  segments[segments.length - 1] = stripNameHash(segments[segments.length - 1]);
  const releases = segments.lastIndexOf("releases");
  const kept = releases >= 0 ? segments.slice(releases + 3) : segments;
  return (kept.length > 0 ? kept : segments).slice(-3).join("/");
}

/** A function's name without what changes between runs of the same code. */
function normalizeFunction(raw: string | undefined): string {
  if (!raw) return "";
  const name = raw
    .trim()
    .replace(/^async\s+/, "")
    .replace(/\s*\[as [^\]]+\]$/, "")
    .replace(/\s*\(index \d+\)$/, "");
  // The SDK of Node writes an anonymous function as `?`, or `Server.?` for one
  // its caller called as a method: no name either way.
  return name === "<anonymous>" || name.includes("?") ? "" : name;
}

/** What varies inside one error's message: numbers, UUIDs, hex. */
export function normalizeMessage(raw: string): string {
  return raw
    .slice(0, 1000)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

// --- One event --------------------------------------------------------------------------------

export interface Grouping {
  /** What the caller hashes into the fingerprint. */
  key: string;
  /** «TypeError: Cannot read…», or the message. */
  title: string;
  /** «checkout() · src/cart.ts», or the transaction, or null. */
  culprit: string | null;
  /** The main exception's type, or null. */
  type: string | null;
}

function firstLine(text: string, max = 200): string {
  const line = (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function frameKey(frame: Frame): string {
  const where = frame.module ? frame.module : normalizeFile(frame.abs_path ?? frame.filename ?? "");
  return `${where}:${normalizeFunction(frame.function)}`;
}

/** The text of a message event: its template first, else what it says. */
function messageOf(event: Obj): { template: string | null; text: string | null } {
  const entry = isObj(event.logentry) ? event.logentry : isObj(event.message) ? event.message : null;
  const template = entry ? str(entry.message) : null;
  const formatted = entry ? (str(entry.formatted) ?? template) : str(event.logentry) ?? str(event.message);
  return { template: template && template.trim() ? template : null, text: formatted && formatted.trim() ? formatted : null };
}

/** «fn() · dir/file.ts», from the frame nearest the error that is the app's. */
function culpritOf(frames: Frame[]): string | null {
  const app = [...frames].reverse().find(isAppFrame) ?? frames[frames.length - 1];
  if (!app) return null;
  const file = normalizeFile(app.filename ?? app.abs_path ?? "") || app.module || "";
  const fn = normalizeFunction(app.function);
  if (fn && file) return `${fn}() · ${file}`;
  return fn ? `${fn}()` : file || null;
}

/** The default rule, rule 2 to 4. */
function defaultKey(event: Obj): { key: string; title: string; culprit: string | null; type: string | null } {
  const exceptions = valuesOf(event.exception).filter(isObj);
  const message = messageOf(event);
  const transaction = str(event.transaction);

  if (exceptions.length > 0) {
    const main = exceptions[exceptions.length - 1];
    const type = str(main.type)?.trim() || null;
    const value = str(main.value)?.trim() || null;
    const title = type && value ? `${type}: ${firstLine(value)}` : type ?? (value ? firstLine(value) : message.text ? firstLine(message.text) : "Errore senza messaggio");
    const allFrames = exceptions.flatMap((e) => framesOf(e.stacktrace));
    const culprit = culpritOf(framesOf(main.stacktrace)) ?? culpritOf(allFrames) ?? (transaction ? firstLine(transaction) : null);

    const parts: string[] = [];
    let anyFrames = false;
    for (const e of exceptions) {
      const frames = framesOf(e.stacktrace);
      const app = frames.filter(isAppFrame);
      const used = app.length > 0 ? app : frames;
      if (used.length > 0) anyFrames = true;
      parts.push(`${str(e.type)?.trim() ?? ""}|${used.map(frameKey).join(">")}`);
    }
    if (anyFrames) return { key: `exception:${parts.join("\n")}`, title, culprit, type };
    return { key: `exception-message:${type ?? ""}|${normalizeMessage(value ?? message.text ?? "")}`, title, culprit, type };
  }

  // A message, perhaps with a stack the SDK attached to it.
  const title = message.text ? firstLine(message.text) : transaction ? firstLine(transaction) : "Errore senza messaggio";
  const threadFrames = valuesOf(event.threads)
    .filter(isObj)
    .flatMap((t) => framesOf(t.stacktrace));
  const frames = framesOf(event.stacktrace).length > 0 ? framesOf(event.stacktrace) : threadFrames;
  const culprit = culpritOf(frames) ?? (transaction ? firstLine(transaction) : null);
  const template = message.template ?? normalizeMessage(message.text ?? "");
  return { key: `message:${template}`, title, culprit, type: null };
}

/** The grouping of an event already cleaned (lib/error-scrub.ts). */
export function groupEvent(event: Obj): Grouping {
  const fallback = defaultKey(event);
  const fingerprint = Array.isArray(event.fingerprint)
    ? event.fingerprint.filter((p): p is string | number => typeof p === "string" || typeof p === "number").map(String)
    : [];
  if (fingerprint.length === 0) return fallback;
  const isDefault = (part: string) => /^\{\{\s*default\s*\}\}$/i.test(part.trim());
  if (fingerprint.length === 1 && isDefault(fingerprint[0])) return fallback;
  const parts = fingerprint.map((part) => (isDefault(part) ? fallback.key : part));
  return { ...fallback, key: `fingerprint:${parts.join("\u0000")}` };
}
