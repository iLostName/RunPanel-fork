/**
 * Watching the cron jobs: the rules, and the words for them.
 *
 * A check is an address a periodic job calls every time it runs. When the
 * call does not come in time, the panel says so — once — and says so again
 * when the job is back. Everything that decides what a check is and what
 * happens to it lives here, free of imports like `lib/tasks-rules.ts`, so
 * `heartbeat-unit` can drive the whole matrix without a store, a server or a
 * clock, and the page says the same words the server writes:
 *
 *  - what a ping's path means (`parsePing`): `/` worked, `/start` began,
 *    `/fail` failed, `/<0-255>` is an exit code, `/log` only carries text;
 *  - when the next ping is expected (`nextDue`), for a period or a cron line
 *    in its zone — the cron arithmetic is passed in, as `planTick` takes it;
 *  - what a check is at an instant (`heartbeatState`) and what a ping does to
 *    it (`applyPing`);
 *  - what the watcher announces (`evaluate`): «giù» once per outage, «di
 *    nuovo regolare» at the first ping that worked after it;
 *  - what a panel that was off does to the deadlines (`afterOutage`): the
 *    pings it could not receive were not the job's fault;
 *  - the state of a scheduled task of a project, read from its runs.
 *
 * The stored status is what was last announced: `new` (never heard from),
 * `up`, `down`. «In corso», «In ritardo» and «In pausa» are read from the
 * times, never stored, so nothing has to keep them in step.
 */

export type HeartbeatScheduleKind = "period" | "cron";
export type HeartbeatPingKind = "success" | "start" | "fail" | "log";
export type HeartbeatStatus = "new" | "up" | "down";
/** Why a check went down: no ping, a start never followed by an end, a failure it reported, a task that did not start. */
export type HeartbeatCause = "missing" | "stuck" | "failed" | "skipped";
/** What the page shows. */
export type HeartbeatState = "new" | "up" | "running" | "late" | "down" | "paused";

// --- Limits -----------------------------------------------------------------------

export const HEARTBEAT_NAME_MAX = 80;
/** Pings kept per check: the oldest go as new ones arrive. */
export const PINGS_KEPT = 100;
/** What a POST may carry, kept as text: the tail of a log, an error. */
export const PING_BODY_MAX = 10 * 1024;
export const USER_AGENT_MAX = 200;
/** In memory, per check and per address: see `lib/memory-rate-limit.ts`. */
export const PING_RATE = { max: 60, windowMs: 60_000 } as const;
export const UNKNOWN_TOKEN_RATE = { max: 30, windowMs: 60_000 } as const;
/** 16 random bytes in base64url: 128 bits. */
export const TOKEN_LENGTH = 22;
export const MAX_CHECKS = 500;

export const GRACE_DEFAULT_SEC = 5 * 60;
export const GRACE_MIN_SEC = 60;
export const GRACE_MAX_SEC = 7 * 86_400;
export const PERIOD_MIN_SEC = 60;
export const PERIOD_MAX_SEC = 31 * 86_400;
export const PERIOD_DEFAULT_SEC = 86_400;

/** What the editor offers. */
export const PERIOD_CHOICES = [60, 300, 600, 900, 1800, 3600, 2 * 3600, 6 * 3600, 12 * 3600, 86_400, 7 * 86_400] as const;
export const GRACE_CHOICES = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400] as const;

/** A token as the address carries it: base64url, exactly as long as the panel makes them. */
export function isTokenShape(value: string): boolean {
  return value.length === TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(value);
}

// --- The ping's path --------------------------------------------------------------------

export interface PingRequest {
  kind: HeartbeatPingKind;
  exitCode: number | null;
}

/**
 * What the part of the address after the token means, or null for anything
 * else (answered like an unknown token). An exit code is what `$?` gives: 0
 * worked, 1–255 failed.
 */
export function parsePing(rest: readonly string[]): PingRequest | null {
  const parts = rest.filter((part) => part !== "");
  if (parts.length === 0) return { kind: "success", exitCode: null };
  if (parts.length > 1) return null;
  const [part] = parts;
  if (part === "start") return { kind: "start", exitCode: null };
  if (part === "fail") return { kind: "fail", exitCode: null };
  if (part === "log") return { kind: "log", exitCode: null };
  if (/^(0|[1-9][0-9]{0,2})$/.test(part)) {
    const code = Number(part);
    if (code > 255) return null;
    return { kind: code === 0 ? "success" : "fail", exitCode: code };
  }
  return null;
}

// --- When the next ping is due --------------------------------------------------------------

export interface HeartbeatSchedule {
  kind: HeartbeatScheduleKind;
  periodSec: number | null;
}

/**
 * When the next ping is expected after one at `from`: a period later, or the
 * first occurrence of the cron line after it. `next(from)` is that occurrence
 * (`nextAfter` of `lib/cron.ts` in the check's zone), passed in. Null when the
 * schedule can never fire.
 */
export function nextDue(schedule: HeartbeatSchedule, from: number, next: (fromMs: number) => number | null): number | null {
  if (schedule.kind === "period") {
    const period = schedule.periodSec ?? 0;
    return period > 0 ? from + period * 1000 : null;
  }
  return next(from);
}

// --- What a check is now ----------------------------------------------------------------------

export interface HeartbeatFacts {
  status: HeartbeatStatus;
  paused: boolean;
  /** When the next ping is expected; null before the first one. */
  dueAt: number | null;
  graceMs: number;
  lastPingAt: number | null;
  /** A `/start` not yet followed by the end of its run. */
  startedAt: number | null;
}

export function heartbeatState(facts: HeartbeatFacts, now: number): HeartbeatState {
  if (facts.paused) return "paused";
  if (facts.status === "down") return "down";
  if (facts.status === "new" && facts.startedAt === null) return "new";
  if (facts.startedAt !== null) return now - facts.startedAt > facts.graceMs ? "down" : "running";
  if (facts.dueAt === null || now <= facts.dueAt) return "up";
  return now - facts.dueAt <= facts.graceMs ? "late" : "down";
}

/** What the store keeps of a check, as `applyPing` and `evaluate` change it. */
export interface HeartbeatRecord extends HeartbeatFacts {
  statusSince: number;
  lastPingKind: HeartbeatPingKind | null;
  lastDurationMs: number | null;
  /** A «giù» went out and its «di nuovo regolare» has not. */
  notifiedDown: boolean;
  downCause: HeartbeatCause | null;
}

export type HeartbeatNotice = { up: false; cause: HeartbeatCause } | { up: true; downSince: number } | null;

/**
 * A ping arriving at `at`. Returns the check as it becomes and what to
 * announce: a failure goes down at once, the first ping that worked after an
 * outage brings it back. A paused check records its pings and announces
 * nothing. `/log` changes nothing but the history.
 */
export function applyPing(
  check: HeartbeatRecord,
  ping: PingRequest,
  at: number,
  due: (fromMs: number) => number | null
): { check: HeartbeatRecord; notice: HeartbeatNotice } {
  if (ping.kind === "log") return { check, notice: null };

  if (ping.kind === "start") {
    const next: HeartbeatRecord = { ...check, lastPingAt: at, lastPingKind: "start", startedAt: at };
    // A start is a sign of life: a check never heard from is now watched.
    if (!check.paused && check.status === "new") Object.assign(next, { status: "up", statusSince: at });
    return { check: next, notice: null };
  }

  const duration = check.startedAt !== null && at >= check.startedAt ? at - check.startedAt : null;
  const next: HeartbeatRecord = {
    ...check,
    lastPingAt: at,
    lastPingKind: ping.kind,
    lastDurationMs: duration,
    startedAt: null,
    dueAt: due(at),
  };
  if (check.paused) return { check: next, notice: null };

  if (ping.kind === "success") {
    if (check.status === "down") {
      next.status = "up";
      next.statusSince = at;
      next.downCause = null;
      next.notifiedDown = false;
      return { check: next, notice: check.notifiedDown ? { up: true, downSince: check.statusSince } : null };
    }
    if (check.status === "new") Object.assign(next, { status: "up", statusSince: at });
    return { check: next, notice: null };
  }

  // A failure it reported itself.
  if (check.status === "down") return { check: next, notice: null };
  next.status = "down";
  next.statusSince = at;
  next.downCause = "failed";
  next.notifiedDown = true;
  return { check: next, notice: { up: false, cause: "failed" } };
}

/**
 * What the watcher does with a check at `now`: down once, when the ping did
 * not come within the grace, or a start was never followed by its end. A
 * check never heard from waits for its first ping; a paused one waits for
 * someone to resume it.
 */
export function evaluate(check: HeartbeatRecord, now: number): { check: HeartbeatRecord; notice: HeartbeatNotice } {
  if (check.paused || check.status !== "up") return { check, notice: null };
  let cause: HeartbeatCause | null = null;
  if (check.startedAt !== null && now - check.startedAt > check.graceMs) cause = "stuck";
  else if (check.startedAt === null && check.dueAt !== null && now - check.dueAt > check.graceMs) cause = "missing";
  if (!cause) return { check, notice: null };
  return {
    check: { ...check, status: "down", statusSince: now, downCause: cause, notifiedDown: true },
    notice: { up: false, cause },
  };
}

/**
 * The deadlines a panel that was off could not watch.
 *
 * While it was off, a job's ping found nobody to answer it: not the job's
 * fault. A deadline still open when the panel went quiet (`lastTickAt`)
 * starts again with a whole grace from now, and a run that had started is
 * forgotten — its end may have been the ping that was lost. Null when
 * nothing changes. `lastTickAt` null means the panel never watched before
 * (the first start after an upgrade), read the same way.
 */
export function afterOutage(check: HeartbeatRecord, lastTickAt: number | null, now: number, tickMs: number): HeartbeatRecord | null {
  if (check.paused || check.status !== "up") return null;
  if (lastTickAt !== null && now - lastTickAt <= 2 * tickMs) return null;
  const quietSince = lastTickAt ?? Number.NEGATIVE_INFINITY;
  let changed = false;
  const next: HeartbeatRecord = { ...check };
  if (check.startedAt !== null && check.startedAt + check.graceMs > quietSince) {
    next.startedAt = null;
    next.dueAt = Math.max(check.dueAt ?? now, now);
    changed = true;
  }
  if (next.dueAt !== null && next.dueAt + next.graceMs > quietSince && next.dueAt < now) {
    next.dueAt = now;
    changed = true;
  }
  return changed ? next : null;
}

// --- A project that sleeps --------------------------------------------------------------------

/**
 * A check of a project that sleeps (lib/sleep.ts): its app is stopped, and a
 * job that runs inside it cannot ping. While it sleeps nothing goes down: the
 * deadline stays a couple of ticks ahead, and a run that had started is
 * forgotten. Once the app wakes, the check has its whole grace again, as after
 * the panel's own outage. Null when there is nothing to move.
 */
export function whileAsleep(check: HeartbeatRecord, now: number, tickMs: number): HeartbeatRecord | null {
  if (check.paused || check.status !== "up") return null;
  const next: HeartbeatRecord = { ...check };
  let changed = false;
  if (next.startedAt !== null) {
    next.startedAt = null;
    changed = true;
  }
  const floor = now + 2 * tickMs;
  if (next.dueAt !== null && next.dueAt < floor) {
    next.dueAt = floor;
    changed = true;
  }
  return changed ? next : null;
}

// --- Paused and resumed -------------------------------------------------------------------------

/**
 * Resuming starts the deadline again from now: a check left paused for a week
 * must not go down the instant it is resumed. One that was down stays down
 * until a ping says otherwise — resuming is not news about the job.
 */
export function resumeCheck(check: HeartbeatRecord, now: number, due: (fromMs: number) => number | null): HeartbeatRecord {
  const next: HeartbeatRecord = { ...check, paused: false, startedAt: null };
  if (check.status !== "down" && check.lastPingAt !== null) next.dueAt = due(now);
  return next;
}

// --- The scheduled tasks of the projects ------------------------------------------------------

export interface TaskRunFacts {
  status: string;
  trigger: string;
}

/**
 * A project's scheduled task, in the same states: read from its last run, so
 * a task needs no row of its own here. A task that is off is «In pausa».
 */
export function taskState(task: { enabled: boolean; lastRun: TaskRunFacts | null }): HeartbeatState {
  if (!task.enabled) return "paused";
  const run = task.lastRun;
  if (!run) return "new";
  switch (run.status) {
    case "running":
      return "running";
    case "succeeded":
      return "up";
    case "failed":
    case "timed_out":
    case "skipped":
      return "down";
    default:
      // Stopped by a person or by a deploy, cut by a restart: nothing about the command.
      return "up";
  }
}

/**
 * «Avvisami anche se non parte»: what to announce when a scheduled occurrence
 * of a task is skipped or missed, or starts. Down at the first one of a
 * series — `missedNotified` says one went out and its way back has not — and
 * up at the first run that starts after it, even if the switch was turned off
 * meanwhile: the channel heard the first half. Failures stay with
 * `task.failed`: a run that started and failed is not this notice's business.
 */
export function taskNotice(task: { watchMissed: boolean; missedNotified: boolean }, event: "skipped" | "started"): "down" | "up" | null {
  if (event === "skipped") return task.watchMissed && !task.missedNotified ? "down" : null;
  return task.missedNotified ? "up" : null;
}

// --- Words ---------------------------------------------------------------------------------------

export const STATE_LABEL: Record<HeartbeatState, string> = {
  new: "In attesa",
  up: "OK",
  running: "In corso",
  late: "In ritardo",
  down: "Giù",
  paused: "In pausa",
};

export const STATE_TONE: Record<HeartbeatState, "neutral" | "accent" | "success" | "warning" | "danger"> = {
  new: "neutral",
  up: "success",
  running: "accent",
  late: "warning",
  down: "danger",
  paused: "neutral",
};

export const CAUSE_TEXT: Record<HeartbeatCause, string> = {
  missing: "non si è fatto sentire",
  stuck: "è partito ma non ha mai finito",
  failed: "ha segnalato un errore",
  skipped: "non è partita",
};

/** "ogni 5 minuti", "ogni ora", "ogni giorno", "ogni 6 ore". */
export function periodWords(seconds: number): string {
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    if (days === 7) return "ogni settimana";
    return days === 1 ? "ogni giorno" : `ogni ${days} giorni`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return hours === 1 ? "ogni ora" : `ogni ${hours} ore`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? "ogni minuto" : `ogni ${minutes} minuti`;
  }
  return `ogni ${seconds} secondi`;
}

/** "5 min", "1 h", "2 h 30 min", "1 g": a tolerance, short. */
export function graceWords(seconds: number): string {
  if (seconds >= 86_400 && seconds % 86_400 === 0) return `${seconds / 86_400} g`;
  if (seconds >= 3600) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.round((seconds % 3600) / 60);
    return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  if (seconds >= 60) return `${Math.round(seconds / 60)} min`;
  return `${seconds} s`;
}

/**
 * The three commands the page offers after saving, for a check's address.
 * The start is followed by `;`, not `&&`: a panel that does not answer must
 * never keep the job itself from running.
 */
export function crontabExamples(url: string): { plain: string; startEnd: string; exitCode: string } {
  const curl = "curl -fsS -m 10 --retry 3 -o /dev/null";
  return {
    plain: `${curl} ${url}`,
    startEnd: `${curl} ${url}/start; il-tuo-comando && ${curl} ${url} || ${curl} ${url}/fail`,
    exitCode: `il-tuo-comando; ${curl} ${url}/$?`,
  };
}
