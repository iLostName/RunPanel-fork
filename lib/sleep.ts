/**
 * Apps that sleep: the rules, decided once.
 *
 * A project can fall asleep after some minutes without visits: its app is
 * stopped and gives the server back its memory and CPU. The first request to
 * one of its names wakes it — nginx hands the request it could not deliver to
 * the panel (`services/proxy/render.ts`), the panel starts the app again from
 * its last deploy, and whoever was waiting sees the maintenance page saying
 * the app is waking up, or, for an API, is sent back to the same address once
 * it answers.
 *
 * Off by default, per project. A sleeping app is `status = 'stopped'` with
 * `asleep_since` set (migration 059): the API keeps saying `stopped`, so no
 * client breaks, and adds when it fell asleep.
 *
 * What is decided here, with the clock always passed in: whether the switch
 * can be turned on at all (`sleepBlockers`), whether an app that is on goes
 * to sleep now (`sleepDecision`), what a request does to one that sleeps
 * (`wakeDecision`), how long a wake that failed waits (`wakeBackoffMs`), how
 * many connections the app has open (`countUpstreamConnections`) and whether a
 * request wants a page or an answer (`wantsPage`).
 *
 * Zero imports: the unit suite loads this file directly, and the pages run it.
 */

// --- The setting ---------------------------------------------------------------------------

/** "dopo [5|15|30|60|120|240] minuti senza visite". */
export const SLEEP_MINUTES = [5, 15, 30, 60, 120, 240] as const;
export type SleepMinutes = (typeof SLEEP_MINUTES)[number];
export const DEFAULT_IDLE_MINUTES: SleepMinutes = 30;
/** What the previews propose the first time they are turned on. */
export const PREVIEW_SLEEP_MINUTES: SleepMinutes = 15;

export interface SleepSettings {
  enabled: boolean;
  idleMinutes: SleepMinutes;
}

export function isSleepMinutes(value: unknown): value is SleepMinutes {
  return typeof value === "number" && (SLEEP_MINUTES as readonly number[]).includes(value);
}

/** A stored row, read tolerantly: no row, or one this version cannot read, is off. */
export function parseSleepSettings(row: { enabled?: number | boolean | null; idle_minutes?: number | null } | null | undefined): SleepSettings {
  const minutes = row?.idle_minutes;
  return {
    enabled: row?.enabled === 1 || row?.enabled === true,
    idleMinutes: isSleepMinutes(minutes) ? minutes : DEFAULT_IDLE_MINUTES,
  };
}

/**
 * What a project sleeps by. A preview sleeps by its production's previews
 * (`preview_settings.sleepMinutes`, null for never); every other project by
 * its own row. A duplicate or a staging copy has a row of its own, empty.
 */
export function effectiveSleepSettings(own: SleepSettings, preview: { sleepMinutes: number | null } | null): SleepSettings {
  if (!preview) return own;
  return isSleepMinutes(preview.sleepMinutes)
    ? { enabled: true, idleMinutes: preview.sleepMinutes }
    : { enabled: false, idleMinutes: PREVIEW_SLEEP_MINUTES };
}

/** The secret nginx sends with every wake: 128 bits at least, nothing nginx would read as syntax. */
export const WAKE_TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

export function isWakeToken(value: unknown): value is string {
  return typeof value === "string" && WAKE_TOKEN.test(value);
}

/** A sleeping app: stopped by the sleep, not by somebody, not by a crash. */
export function isAsleep(project: { status: string; asleep_since?: string | null; asleepSince?: string | null }): boolean {
  return project.status === "stopped" && Boolean(project.asleep_since ?? project.asleepSince);
}

// --- Whether it can be turned on --------------------------------------------------------------

export type SleepBlockerCode = "static" | "preview" | "no-port" | "no-names" | "traffic-unsupported" | "traffic-off";

export interface SleepBlocker {
  code: SleepBlockerCode;
  message: string;
}

export interface BlockerFacts {
  runtime: string;
  hasPort: boolean;
  /** Names nginx serves the app on: not the www twins, which only redirect, nor names an apply left out. */
  servedNames: number;
  /** A preview: what it does is its production's choice, in Anteprime. */
  preview: boolean;
  /** Whether this server's nginx can write the logs the sleep reads, and why not. */
  trafficSupported: boolean;
  trafficReason: string | null;
  /** The traffic statistics are on, here. */
  trafficEnabled: boolean;
}

/**
 * Why the switch stays off, in the order a person fixes them; empty when it
 * can go on. Everything here is a reason the panel could never tell that
 * nobody is using the app, or could never wake it: no name to wake it from,
 * no nginx to hand the request over, no log to read the visits from.
 */
export function sleepBlockers(facts: BlockerFacts): SleepBlocker[] {
  const out: SleepBlocker[] = [];
  if (facts.preview) {
    out.push({ code: "preview", message: "Le anteprime dormono secondo le impostazioni del progetto di produzione, in Anteprime." });
    return out;
  }
  if (facts.runtime === "static") {
    out.push({ code: "static", message: "Un sito statico consuma pochissimo: non serve." });
    return out;
  }
  if (!facts.hasPort) {
    out.push({ code: "no-port", message: "L'app non ha una porta: nessun indirizzo può svegliarla." });
    return out;
  }
  if (!facts.trafficSupported) {
    const reason = facts.trafficReason?.trim();
    out.push({
      code: "traffic-unsupported",
      message: reason ? `Serve nginx, che qui non è pronto: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}` : "Serve nginx, che qui non è pronto.",
    });
  }
  if (facts.servedNames === 0) {
    out.push({ code: "no-names", message: "Serve un indirizzo servito da nginx: solo una visita a un indirizzo può svegliarla." });
  }
  if (facts.trafficSupported && !facts.trafficEnabled) {
    out.push({
      code: "traffic-off",
      message: "Le statistiche del traffico sono spente su questo server: senza, il pannello non sa quando nessuno usa l'app.",
    });
  }
  return out;
}

// --- Whether it goes to sleep now ---------------------------------------------------------------

/** How fresh the traffic reader has to be: a look older than this says nothing about now. */
export const TRAFFIC_FRESH_MS = 90_000;

export interface SleepFacts {
  now: number;
  settings: SleepSettings;
  /** `projects.status`. */
  status: string;
  /** What holds the project's lock (`services/project-lock.ts`), or null. */
  lockHolder: string | null;
  /** One of its scheduled tasks is running. */
  taskRunning: boolean;
  /** A planned maintenance is on: the visitors see its page, not the app. */
  plannedMaintenance: boolean;
  servedNames: number;
  /** The last apply wrote the wake into its names' blocks: without it nothing could wake the app. */
  wakeApplied: boolean;
  trafficEnabled: boolean;
  /** `trafficFreshness`: the last visit, the stalest look at its logs, what is still to read, how many logs. */
  lastRequestAt: number | null;
  lastReadAt: number | null;
  pendingBytes: number;
  logFiles: number;
  /** Connections open to the app's port right now; null when they could not be counted. */
  connections: number | null;
  /** The other moments that count as use: the last wake, the end of the last deploy, the last start. */
  activity: readonly (number | null | undefined)[];
}

export type SleepWait =
  | "off"
  | "not-running"
  | "busy"
  | "task"
  | "maintenance"
  | "no-names"
  | "not-applied"
  | "traffic-off"
  | "traffic-stale"
  | "recent"
  | "connections-unknown"
  | "connections";

export type SleepVerdict =
  | { sleep: true; idleSince: number }
  | {
      sleep: false;
      reason: SleepWait;
      /** When it would fall asleep if nothing else happens, while the only reason is a recent use. */
      sleepAt: number | null;
      idleSince: number | null;
    };

/** The freshest moment the app was used, or null when none is known. */
export function lastActivity(facts: Pick<SleepFacts, "lastRequestAt" | "activity">): number | null {
  let latest: number | null = null;
  for (const at of [facts.lastRequestAt, ...facts.activity]) {
    if (typeof at === "number" && Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/**
 * Whether the app goes to sleep now. Never without fresh data: a reader that
 * fell behind, a log not read yet or bytes still waiting mean "nobody came"
 * is not known, and an app put to sleep while someone uses it is the one
 * mistake this must not make. An open connection is someone using it — a
 * WebSocket, a stream, a long download: nginx closes its connections to the
 * app at the end of every request, so one still open is a request going on.
 */
export function sleepDecision(facts: SleepFacts): SleepVerdict {
  const idleSince = lastActivity(facts);
  const wait = (reason: SleepWait, sleepAt: number | null = null): SleepVerdict => ({ sleep: false, reason, sleepAt, idleSince });
  if (!facts.settings.enabled) return wait("off");
  if (facts.status !== "running") return wait("not-running");
  if (facts.lockHolder) return wait("busy");
  if (facts.taskRunning) return wait("task");
  if (facts.plannedMaintenance) return wait("maintenance");
  if (facts.servedNames === 0) return wait("no-names");
  if (!facts.wakeApplied) return wait("not-applied");
  if (!facts.trafficEnabled) return wait("traffic-off");
  if (
    facts.logFiles === 0 ||
    facts.lastReadAt === null ||
    facts.now - facts.lastReadAt > TRAFFIC_FRESH_MS ||
    facts.pendingBytes > 0
  ) {
    return wait("traffic-stale");
  }
  // Nothing known about its use at all: the caller always passes when it
  // first saw the app running, so this is only ever a caller's mistake.
  if (idleSince === null) return wait("recent");
  const sleepAt = idleSince + facts.settings.idleMinutes * 60_000;
  if (facts.now < sleepAt) return wait("recent", sleepAt);
  if (facts.connections === null) return wait("connections-unknown");
  if (facts.connections > 0) return wait("connections");
  return { sleep: true, idleSince };
}

/** Why it is awake, in words for the expert's line. */
export const SLEEP_WAIT_TEXT: Record<SleepWait, string> = {
  off: "il sonno è spento",
  "not-running": "l'app non è in esecuzione",
  busy: "è in corso un'altra operazione sul progetto",
  task: "sta girando un'attività pianificata",
  maintenance: "è in corso una manutenzione programmata",
  "no-names": "nessun indirizzo è servito da nginx",
  "not-applied": "nginx non ha ancora la configurazione per svegliarla",
  "traffic-off": "le statistiche del traffico sono spente",
  "traffic-stale": "il pannello non ha ancora letto le ultime visite",
  recent: "è stata usata da poco",
  "connections-unknown": "il pannello non riesce a contare le connessioni aperte",
  connections: "c'è una connessione aperta",
};

// --- What a request does to an app that sleeps ------------------------------------------------

/**
 * `start`: wake it, and wait. `waiting`: a wake is under way, wait for it.
 * `backoff`: the last wake failed and the next try is not due: the request
 * gets the maintenance page and nothing is started. `not-asleep`: stopped by
 * hand, crashed, deploying, or up already: the maintenance page, as without
 * the sleep, and nothing is started either.
 */
export type WakeVerdict = "start" | "waiting" | "backoff" | "not-asleep";

export function wakeDecision(facts: { asleep: boolean; waking: boolean; nextWakeAt: number | null; now: number }): WakeVerdict {
  if (facts.waking) return "waiting";
  if (!facts.asleep) return "not-asleep";
  if (facts.nextWakeAt !== null && facts.now < facts.nextWakeAt) return "backoff";
  return "start";
}

const BACKOFF_MINUTES = [1, 5, 15, 30];

/** How long after a failed wake the next request may try again: 1, 5, 15, then 30 minutes. */
export function wakeBackoffMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= 0) return 0;
  const index = Math.min(Math.floor(failures), BACKOFF_MINUTES.length) - 1;
  return BACKOFF_MINUTES[index] * 60_000;
}

/** At most this many wakes an hour from requests, whatever comes knocking (`consumeRateLimit`). */
export const WAKES_PER_HOUR = 12;
/** How long a request that wants an answer, not a page, waits for the app. */
export const WAKE_WAIT_MS = 25_000;
/** The longest a wake waits for the app to answer, whatever its health check allows. */
export const WAKE_READY_MAX_MS = 120_000;

/**
 * How long a wake waits for the app: its health check's start period and
 * budget, as a deploy would, but never more than two minutes and never less
 * than ten seconds.
 */
export function wakeReadyMs(healthcheck: { startPeriodSec?: number; timeoutSec?: number } | null | undefined): number {
  const start = Number(healthcheck?.startPeriodSec ?? 3);
  const budget = Number(healthcheck?.timeoutSec ?? 30);
  const total = (Number.isFinite(start) ? Math.max(0, start) : 3) + (Number.isFinite(budget) ? Math.max(0, budget) : 30);
  return Math.min(WAKE_READY_MAX_MS, Math.max(10_000, total * 1000));
}

/**
 * Whether a request wants a page: a browser opening the site (`Accept` with
 * `text/html`), or the page's own check, which asks with `HEAD`. A page is
 * answered at once with the waking page; anything else — an API, a webhook —
 * waits for the app and is sent back to the same address.
 */
export function wantsPage(method: string | null | undefined, accept: string | null | undefined): boolean {
  if ((method ?? "").toUpperCase() === "HEAD") return true;
  return /\btext\/html\b/i.test(accept ?? "");
}

/**
 * Where to send a request back once the app is up: the path and query it
 * asked for, as nginx passed it (`$request_uri`). Only a path of this site —
 * one that starts with `/` and not with `//` or `/\`, which a browser reads as
 * another site — and nothing that could break the header. Bytes past ASCII
 * (nginx passes them as they came) are percent-encoded. Null when it is none
 * of that: the request is then told to try again.
 */
export function wakeRedirectTarget(uri: string | null | undefined): string | null {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 8192) return null;
  if (!uri.startsWith("/") || uri.startsWith("//") || uri.startsWith("/\\")) return null;
  let out = "";
  for (const char of uri) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
    if (code > 0xff) return null;
    out += code === 0x20 || code > 0x7e ? `%${code.toString(16).toUpperCase().padStart(2, "0")}` : char;
  }
  return out;
}

// --- Connections ---------------------------------------------------------------------------------

/**
 * Connections open to the app's port, from the text of `/proc/net/tcp` and
 * `/proc/net/tcp6` (both may be passed, one after the other).
 *
 * Only established ones (state `01`): a socket in TIME_WAIT is a request
 * already over. On loopback every connection shows twice — nginx's end, to
 * the port, and the app's, from it — and a docker-proxy in between adds its
 * own pair: each one is counted once, by its two ends in either order.
 */
export function countUpstreamConnections(text: string, port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 0;
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    // `sl local rem st …`: the header line has no colon after its first field.
    if (fields.length < 4 || !/^\d+:$/.test(fields[0])) continue;
    const [, local, remote, state] = fields;
    if (state !== "01") continue;
    const localPort = Number.parseInt(local.split(":")[1] ?? "", 16);
    const remotePort = Number.parseInt(remote.split(":")[1] ?? "", 16);
    if (localPort !== port && remotePort !== port) continue;
    seen.add([local, remote].sort().join("|"));
  }
  return seen.size;
}

// --- Counting the wakes ------------------------------------------------------------------------------

/** A day as the counter keeps it, `YYYY-MM-DD`, in the zone `offsetMinutes` east of UTC. */
export function dayKey(now: number, offsetMinutes = 0): string {
  return new Date(now + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** "Svegliata 6 volte oggi": the count of the day stored, or none when it is another day. */
export function wakesToday(stored: { day: string | null; count: number | null }, today: string): number {
  return stored.day === today ? Math.max(0, Number(stored.count) || 0) : 0;
}

/** The counter after one more wake. */
export function bumpWakes(stored: { day: string | null; count: number | null }, today: string): { day: string; count: number } {
  return { day: today, count: wakesToday(stored, today) + 1 };
}

/** "2,4 s": how long the last wake took, the way the settings say it. */
export function formatWakeTime(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1).replace(".", ",")} s`;
  return `${Math.round(ms / 1000)} s`;
}
