/**
 * The rules of «Errori»: what state an error is in after an event, when the
 * panel says so, what gives way when the store is full, how fast an app may
 * send, which address the app is given, and the words the tab uses.
 *
 * See `lib/error-envelope.ts` (what an SDK sends), `lib/error-scrub.ts` (what
 * is kept of it), `lib/error-grouping.ts` (which events are one error) and
 * `services/errors/` for the store and the routes.
 *
 * Pure and with zero imports: the unit suite loads it directly.
 */

// --- States --------------------------------------------------------------------------------

export const ISSUE_STATUSES = ["open", "resolved", "ignored", "regressed"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export function isIssueStatus(value: unknown): value is IssueStatus {
  return typeof value === "string" && (ISSUE_STATUSES as readonly string[]).includes(value);
}

export const STATUS_LABEL: Record<IssueStatus, string> = {
  open: "Aperto",
  resolved: "Risolto",
  ignored: "Ignorato",
  regressed: "Regressione",
};

/** What «Da guardare» counts: the open ones and the ones that came back. */
export const TO_WATCH: readonly IssueStatus[] = ["open", "regressed"];

export interface IssueState {
  status: IssueStatus;
  /** When it was resolved, ms; null when it is not. */
  resolvedAt: number | null;
  /** «Risolvi al prossimo deploy»: resolved only once a deploy that worked finished after it. */
  resolveOnDeploy: boolean;
}

export type ErrorNotice = "new" | "regressed";

export interface EventVerdict {
  status: IssueStatus;
  notify: ErrorNotice | null;
  /** The resolution is over: clear it on the row. */
  reopened: boolean;
}

/**
 * Whether an environment is production for the notifications: what the
 * panel gives a production app, or anything that is not what it gives a
 * staging copy or a preview, nor a developer's machine.
 */
export function isProductionEnvironment(environment: string): boolean {
  const env = environment.trim().toLowerCase();
  if (!env) return true;
  return !/^(staging|stage|preview|preview-.*|development|dev|test|testing|local|localhost|ci)$/.test(env);
}

/** Whether an event of this level, in this environment, is worth a notification. */
export function isNotifiable(level: string, environment: string, notifyAllEnvs: boolean): boolean {
  return (level === "error" || level === "fatal") && (notifyAllEnvs || isProductionEnvironment(environment));
}

/**
 * What one more event does to an error.
 *
 *  - a fingerprint never seen: «Aperto», and a notification;
 *  - one that was «Risolto»: «Regressione», and a notification — but with
 *    «Risolvi al prossimo deploy», only once a deploy that worked finished
 *    after the resolution: before it, the fix is not online yet;
 *  - «Ignorato» counts and says nothing; «Aperto» and «Regressione» count.
 *
 * Only `error` and `fatal` notify, and only production unless every
 * environment is asked for.
 */
export function onEvent(
  state: IssueState | null,
  ctx: { level: string; environment: string; notifyAllEnvs: boolean; deployedSinceResolved: boolean }
): EventVerdict {
  const notifiable = isNotifiable(ctx.level, ctx.environment, ctx.notifyAllEnvs);
  if (!state) return { status: "open", notify: notifiable ? "new" : null, reopened: false };
  if (state.status !== "resolved") return { status: state.status, notify: null, reopened: false };
  if (state.resolveOnDeploy && !ctx.deployedSinceResolved) return { status: "resolved", notify: null, reopened: false };
  return { status: "regressed", notify: notifiable ? "regressed" : null, reopened: true };
}

export const TRIAGE_ACTIONS = ["resolve", "resolve-next-deploy", "ignore", "reopen"] as const;
export type TriageAction = (typeof TRIAGE_ACTIONS)[number];

export interface TriageChange {
  status: IssueStatus;
  resolvedAt: number | null;
  resolvedBy: string | null;
  resolveOnDeploy: boolean;
}

/** What a button of the tab does to an error. */
export function applyTriage(action: TriageAction, by: string | null, now: number): TriageChange {
  switch (action) {
    case "resolve":
      return { status: "resolved", resolvedAt: now, resolvedBy: by, resolveOnDeploy: false };
    case "resolve-next-deploy":
      return { status: "resolved", resolvedAt: now, resolvedBy: by, resolveOnDeploy: true };
    case "ignore":
      return { status: "ignored", resolvedAt: null, resolvedBy: by, resolveOnDeploy: false };
    case "reopen":
      return { status: "open", resolvedAt: null, resolvedBy: null, resolveOnDeploy: false };
  }
}

// --- Limits ----------------------------------------------------------------------------------

/** In memory, per minute (`lib/memory-rate-limit.ts`): per project, per address, for the panel. */
export const INGEST_RATE = {
  project: { max: 100, windowMs: 60_000 },
  address: { max: 30, windowMs: 60_000 },
  panel: { max: 600, windowMs: 60_000 },
  /** Requests with a key nobody holds, per address: they cost a lookup each. */
  unknown: { max: 30, windowMs: 60_000 },
} as const;
/** Requests read at the same time, for the whole panel. */
export const INGEST_IN_FLIGHT_MAX = 20;

/** Events kept per error, besides its first. */
export const EVENTS_PER_ISSUE = 50;
/** Events kept per project, as JSON. */
export const PROJECT_EVENT_BYTES = 50 * 1024 * 1024;
/** Errors per environment, and per project in all. */
export const ISSUES_PER_ENVIRONMENT = 500;
export const ISSUES_PER_PROJECT = 2000;

export const RETENTION_DAYS = [7, 30, 90] as const;
export type RetentionDays = (typeof RETENTION_DAYS)[number];
export const DEFAULT_RETENTION_DAYS: RetentionDays = 30;

export function isRetentionDays(value: unknown): value is RetentionDays {
  return typeof value === "number" && (RETENTION_DAYS as readonly number[]).includes(value);
}

export function retentionCutoff(now: number, days: number): number {
  return now - (isRetentionDays(days) ? days : DEFAULT_RETENTION_DAYS) * 86_400_000;
}

/**
 * Which errors give way when an environment is full: the resolved and the
 * ignored ones, the least recently seen first. Never one still to watch:
 * when only those are left, the new error is dropped and counted instead.
 */
export function issuesToEvict(issues: readonly { id: string; status: string; lastSeen: number }[], room: number): string[] {
  if (room <= 0) return [];
  return issues
    .filter((issue) => issue.status === "resolved" || issue.status === "ignored")
    .sort((a, b) => a.lastSeen - b.lastSeen)
    .slice(0, room)
    .map((issue) => issue.id);
}

/**
 * Which stored events of one error go: all but its first and its newest
 * `keep`. `events` in any order, with when each arrived.
 */
export function eventsToTrim(events: readonly { id: string; receivedAt: number }[], keep = EVENTS_PER_ISSUE): string[] {
  if (events.length <= keep + 1) return [];
  const sorted = [...events].sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
  return sorted.slice(1, sorted.length - keep).map((event) => event.id);
}

// --- Hours ---------------------------------------------------------------------------------

export const HOUR_MS = 3_600_000;

export function hourOf(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** The last 24 hours, oldest first, this one included: one count per bar. */
export function hourBars(rows: readonly { hour: number; count: number }[], now: number): number[] {
  const current = hourOf(now);
  const bars = new Array<number>(24).fill(0);
  for (const row of rows) {
    const index = 23 - Math.round((current - row.hour) / HOUR_MS);
    if (index >= 0 && index < 24) bars[index] += row.count;
  }
  return bars;
}

/** The first hour «nelle ultime 24 ore» counts. */
export function last24hStart(now: number): number {
  return hourOf(now) - 23 * HOUR_MS;
}

// --- The address the app is given ------------------------------------------------------------

export const DSN_ADDRESSES = ["auto", "internal", "public"] as const;
export type DsnAddress = (typeof DSN_ADDRESSES)[number];

export function isDsnAddress(value: unknown): value is DsnAddress {
  return typeof value === "string" && (DSN_ADDRESSES as readonly string[]).includes(value);
}

/**
 * Which origin an app posts its errors to.
 *
 * `public` is the panel's public address; `internal` the panel's own port —
 * `127.0.0.1` for an app on the host (a native one, or a container on the
 * host's network), `host.docker.internal` for any other container. `auto`
 * prefers the public address when it is HTTPS, which also gets through a
 * firewall that drops what containers send the host; otherwise the internal
 * one. Null when the chosen address does not exist.
 */
export function appOrigin(
  choice: DsnAddress,
  addresses: { public: string | null; port: number },
  origin: "host" | "container"
): string | null {
  const internal = `http://${origin === "container" ? "host.docker.internal" : "127.0.0.1"}:${addresses.port}`;
  if (choice === "internal") return internal;
  if (choice === "public") return addresses.public;
  return addresses.public && addresses.public.startsWith("https://") ? addresses.public : internal;
}

/**
 * The browser's: always a public HTTPS address — a page served over HTTPS
 * may not post to plain HTTP. With the tunnel the SDK posts to the app's own
 * name and the address in the DSN is only read for its key, so then any one
 * will do.
 */
export function browserOrigin(addresses: { public: string | null; port: number }, tunnel: boolean): string | null {
  if (addresses.public && addresses.public.startsWith("https://")) return addresses.public;
  if (tunnel) return addresses.public ?? `http://127.0.0.1:${addresses.port}`;
  return null;
}

// --- The settings --------------------------------------------------------------------------

export interface ErrorSettings {
  enabled: boolean;
  injectEnv: boolean;
  browserKey: BrowserKey | null;
  dsnAddress: DsnAddress;
  tunnel: boolean;
  /** Origins a browser may send from besides the project's own names. */
  origins: string[];
  notifyAllEnvs: boolean;
  retentionDays: RetentionDays;
}

/** No row: everything off, kept 30 days. */
export const DEFAULT_ERROR_SETTINGS: ErrorSettings = {
  enabled: false,
  injectEnv: false,
  browserKey: null,
  dsnAddress: "auto",
  tunnel: false,
  origins: [],
  notifyAllEnvs: false,
  retentionDays: DEFAULT_RETENTION_DAYS,
};

/**
 * A configuration backup's settings, rebuilt field by field; null for
 * anything that is not them. The archive never carries the key or the
 * number: a restore that has no row makes a fresh pair.
 */
export function readErrorSettings(raw: unknown, normalizeOrigin: (value: unknown) => string | null): ErrorSettings | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const bool = (x: unknown) => typeof x === "boolean";
  if (!bool(v.enabled) || !bool(v.injectEnv) || !bool(v.tunnel) || !bool(v.notifyAllEnvs)) return null;
  if (!isDsnAddress(v.dsnAddress) || !isRetentionDays(v.retentionDays)) return null;
  if (v.browserKey !== null && !isBrowserKey(v.browserKey)) return null;
  const origins = Array.isArray(v.origins) ? v.origins.map(normalizeOrigin).filter((o): o is string => o !== null).slice(0, 50) : [];
  return {
    enabled: v.enabled as boolean,
    injectEnv: v.injectEnv as boolean,
    browserKey: v.browserKey as BrowserKey | null,
    dsnAddress: v.dsnAddress,
    tunnel: v.tunnel as boolean,
    origins: [...new Set(origins)],
    notifyAllEnvs: v.notifyAllEnvs as boolean,
    retentionDays: v.retentionDays,
  };
}

// --- The variables -------------------------------------------------------------------------

/** The names a browser build reads, by the framework that reads it. */
export const BROWSER_KEYS = ["NEXT_PUBLIC_SENTRY_DSN", "VITE_SENTRY_DSN", "PUBLIC_SENTRY_DSN", "REACT_APP_SENTRY_DSN"] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];

export function isBrowserKey(value: unknown): value is BrowserKey {
  return typeof value === "string" && (BROWSER_KEYS as readonly string[]).includes(value);
}

/** The name the framework of a `package.json` would read in the browser, or null. */
export function browserKeyFor(dependencies: Readonly<Record<string, unknown>>): BrowserKey | null {
  if ("next" in dependencies) return "NEXT_PUBLIC_SENTRY_DSN";
  if ("@sveltejs/kit" in dependencies || "astro" in dependencies) return "PUBLIC_SENTRY_DSN";
  if ("vite" in dependencies || "nuxt" in dependencies) return "VITE_SENTRY_DSN";
  if ("react-scripts" in dependencies) return "REACT_APP_SENTRY_DSN";
  return null;
}

/** The environment the panel names: production, staging, or the preview of a pull request. */
export function environmentName(kind: "production" | "staging" | "preview", prNumber: number | null): string {
  if (kind === "preview") return prNumber ? `preview-${prNumber}` : "preview";
  return kind;
}

/** Whether an environment belongs to a project's tab: production's all, an environment's its own. */
export function environmentFilterOf(kind: "production" | "staging" | "preview", prNumber: number | null): string | null {
  return kind === "production" ? null : environmentName(kind, prNumber);
}

// --- Words ---------------------------------------------------------------------------------

export type SnippetPlatform = "node" | "python" | "browser";

/**
 * What to paste into the app, for one platform. `injected`: the panel hands
 * the app `SENTRY_DSN` itself, so the SDKs of Node and Python need nothing
 * but `init()`. Otherwise the DSN is written out.
 */
export function snippet(platform: SnippetPlatform, opts: { dsn: string | null; injected: boolean; browserKey: string | null; tunnel: boolean }): string {
  const dsn = opts.dsn ?? "<DSN>";
  if (platform === "node") {
    return opts.injected
      ? `// npm install @sentry/node\nconst Sentry = require("@sentry/node");\n\n// SENTRY_DSN, SENTRY_RELEASE e SENTRY_ENVIRONMENT arrivano dal pannello.\nSentry.init();`
      : `// npm install @sentry/node\nconst Sentry = require("@sentry/node");\n\nSentry.init({ dsn: "${dsn}" });`;
  }
  if (platform === "python") {
    return opts.injected
      ? `# pip install sentry-sdk\nimport sentry_sdk\n\n# SENTRY_DSN, SENTRY_RELEASE e SENTRY_ENVIRONMENT arrivano dal pannello.\nsentry_sdk.init()`
      : `# pip install sentry-sdk\nimport sentry_sdk\n\nsentry_sdk.init(dsn="${dsn}")`;
  }
  const source = opts.injected && opts.browserKey ? `process.env.${opts.browserKey}` : `"${dsn}"`;
  const tunnel = opts.tunnel ? `,\n  tunnel: "/_runpanel/errors"` : "";
  const read = opts.browserKey?.startsWith("VITE_") || opts.browserKey?.startsWith("PUBLIC_")
    ? source.replace("process.env.", "import.meta.env.")
    : source;
  return `// npm install @sentry/browser\nimport * as Sentry from "@sentry/browser";\n\nSentry.init({\n  dsn: ${read}${tunnel}\n});`;
}

/** «1.204» the Italian way, for the warnings of the tab. */
export function countWords(n: number): string {
  return Math.round(n).toLocaleString("it-IT");
}
