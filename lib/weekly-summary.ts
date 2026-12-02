/**
 * The weekly summary of a notification channel: once a week, on the day and
 * at the time its owner chose, one message with how the week went.
 *
 * What is decided here, as pure functions of what they are given — the clock
 * and the cron arithmetic included:
 *
 *  - when a summary is due (`nextWeeklyAt`), and what a tick does with one
 *    that is due, late, or planned on another clock (`planWeeklyTick`): sent
 *    up to 12 hours late, skipped to the next week beyond. A panel off for two
 *    hours at nine sends it when it is back; one off for two days does not
 *    send Monday's summary on Wednesday;
 *  - the week's numbers, from the rows each source keeps (`tallyDeploys`,
 *    `tallyBackups`, `countAlarms`, `countCronOutages`, `outagesIn`);
 *  - the message: its title, its colour, its sections, and the single line of
 *    a quiet week, with the traffic's under it (`weeklyMessage`).
 *
 * `next` is `nextAfter` of lib/cron.ts bound to the schedule and the panel's
 * zone. The scheduler binds it, and so does the channel's dialog to say
 * «Prossimo invio»: the two cannot disagree.
 *
 * The text is the catalogue's HTML dialect, written through the markup
 * helpers the caller hands in (`Markup`). The panel hands in `escapeHtml`,
 * `bold` and `html` of services/notify/messages.ts, so every name that
 * reaches the message is escaped by the functions that escape every other
 * notification, and the body comes out as their `Html` with no cast.
 *
 * Named «weekly» and never «digest»: that word is already the message a burst
 * of notifications is joined into (services/notify/deliver.ts).
 *
 * Zero imports: the unit suite loads this file directly, and the browser uses
 * it as is.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

export const WEEK_MS = 7 * DAY;

/** The `event` of the delivery, and the webhook's `X-RunPanel-Event`. */
export const WEEKLY_EVENT = "weekly.summary";

/** Late by this much at most, it is still sent: the panel was off for a while at the time. */
export const WEEKLY_CATCH_UP_MS = 12 * HOUR;

/**
 * A summary is never planned closer than this to the last one sent: moving the
 * day or the hour right after Monday's summary waits for next week rather than
 * sending a second one in the same week.
 */
export const WEEKLY_MIN_GAP_MS = 6 * DAY;

/** The whole message stays under this, so it arrives whole on Slack (2,900) and everywhere else. */
export const WEEKLY_MAX_CHARS = 2_500;

/** Entries of a list before «e altri N». */
export const WEEKLY_LIST_MAX = 5;

/** A name longer than this is cut in the message, so no list can push it past the limit. */
const NAME_MAX = 40;

/** A disk that fills within this many weeks at the week's pace is worth saying even in a quiet week. */
const DISK_SOON_WEEKS = 8;

/** Beyond this the projection is noise, and is left out. */
const DISK_HORIZON_WEEKS = 104;

/** An app down longer than this over the week makes the summary red. */
const LONG_OUTAGE_MS = HOUR;

// --- The schedule ------------------------------------------------------------------

/** One day a week, at an hour and a minute of the panel's zone. 0 is Sunday, as in cron. */
export interface WeeklySchedule {
  weekday: number;
  hour: number;
  minute: number;
}

/** Monday at nine: what the switch proposes when it is turned on. */
export const WEEKLY_DEFAULT: WeeklySchedule = { weekday: 1, hour: 9, minute: 0 };

export const WEEKDAY_NAMES = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"] as const;

/** Monday first, as an Italian calendar reads. */
export const WEEKDAY_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

function intIn(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function isWeeklySchedule(value: unknown): value is WeeklySchedule {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return intIn(v.weekday, 0, 6) && intIn(v.hour, 0, 23) && intIn(v.minute, 0, 59);
}

/** What the store keeps: a cron line of one day a week, `0 9 * * 1`. */
export function weeklyCron(schedule: WeeklySchedule): string {
  return `${schedule.minute} ${schedule.hour} * * ${schedule.weekday}`;
}

const CRON_SHAPE = /^(\d{1,2}) (\d{1,2}) \* \* (\d)$/;

/** The schedule a stored line says, or null for anything that is not one day a week. */
export function parseWeeklyCron(cron: string | null | undefined): WeeklySchedule | null {
  const match = typeof cron === "string" ? CRON_SHAPE.exec(cron.trim()) : null;
  if (!match) return null;
  const schedule = { weekday: Number(match[3]), hour: Number(match[2]), minute: Number(match[1]) };
  return isWeeklySchedule(schedule) ? schedule : null;
}

/** The first instant strictly after `from` that the schedule names, in the panel's zone; null if none. */
export type NextOccurrence = (from: number) => number | null;

/**
 * When the next summary is due: the first occurrence after now, and never
 * within `WEEKLY_MIN_GAP_MS` of the last one sent.
 */
export function nextWeeklyAt(now: number, lastSentAt: number | null, next: NextOccurrence): number | null {
  const floor = lastSentAt !== null && Number.isFinite(lastSentAt) ? Math.max(now, lastSentAt + WEEKLY_MIN_GAP_MS) : now;
  return next(floor);
}

export type WeeklyStep =
  /** Not due yet. */
  | { kind: "wait" }
  /** Never planned, or planned on a clock that is not the panel's any more: plan it, send nothing. */
  | { kind: "plan"; next: number | null }
  /** Due, on time or late within the catch-up: send, and plan the next. */
  | { kind: "send"; next: number | null; lateMs: number }
  /** Due too long ago: the next one instead. */
  | { kind: "skip"; next: number | null; lateMs: number };

/**
 * What a tick does with one channel.
 *
 * The stored instant must be one the schedule names on the panel's clock as
 * it is now: a zone changed in Impostazioni since it was planned would
 * otherwise send it at the old zone's nine. Checked without storing the
 * zone, by asking the schedule for its first occurrence just before it.
 */
export function planWeeklyTick(state: { dueAt: number | null; lastSentAt: number | null }, now: number, next: NextOccurrence): WeeklyStep {
  const { dueAt, lastSentAt } = state;
  if (dueAt === null || !Number.isFinite(dueAt) || next(dueAt - 1) !== dueAt) {
    return { kind: "plan", next: nextWeeklyAt(now, lastSentAt, next) };
  }
  if (dueAt > now) return { kind: "wait" };
  const lateMs = now - dueAt;
  if (lateMs > WEEKLY_CATCH_UP_MS) return { kind: "skip", next: nextWeeklyAt(now, lastSentAt, next), lateMs };
  return { kind: "send", next: nextWeeklyAt(now, now, next), lateMs };
}

// --- The week's numbers ----------------------------------------------------------------

export interface DeployTally {
  /** Deploys that ran and worked. */
  ok: number;
  failed: number;
  /** The projects of the failed ones, the most failures first. */
  failedProjects: string[];
  /** Still building when the week ended. */
  running: number;
  /** Not deploys: a push waiting for its CI, and one not deployed (expert mode only). */
  waiting: number;
  skipped: number;
}

/**
 * The week's deploys from their rows. Only those that ran count, the statuses
 * `deployOutcome` of lib/chart-marks.ts draws: `running` and `superseded`
 * worked (the table has no "success": a deploy that worked is `running` while
 * it is live, `superseded` once replaced), `failed` did not. `waiting` and
 * `skipped` (migration 066) are not deploys; they are counted for expert mode
 * and nowhere else.
 */
export function tallyDeploys(rows: readonly { status: string; project: string }[]): DeployTally {
  const tally: DeployTally = { ok: 0, failed: 0, failedProjects: [], running: 0, waiting: 0, skipped: 0 };
  const failures = new Map<string, number>();
  for (const row of rows) {
    switch (row.status) {
      case "running":
      case "superseded":
        tally.ok++;
        break;
      case "failed":
        tally.failed++;
        failures.set(row.project, (failures.get(row.project) ?? 0) + 1);
        break;
      case "pending":
      case "building":
        tally.running++;
        break;
      case "waiting":
        tally.waiting++;
        break;
      case "skipped":
        tally.skipped++;
        break;
    }
  }
  tally.failedProjects = [...failures].sort((a, b) => b[1] - a[1] || compareNames(a[0], b[0])).map(([name]) => name);
  return tally;
}

export interface BackupTally {
  ok: number;
  partial: number;
  failed: number;
  /** What the week's archives weigh, the partial ones included. */
  bytes: number;
  /** The plans of the failed runs; «manuale» for one started by hand. */
  failedPolicies: string[];
}

/** The week's finished backup runs. A run still going is the next week's. */
export function tallyBackups(rows: readonly { status: string; policy: string | null; bytes: number | null }[]): BackupTally {
  const tally: BackupTally = { ok: 0, partial: 0, failed: 0, bytes: 0, failedPolicies: [] };
  const failures = new Map<string, number>();
  for (const row of rows) {
    const bytes = typeof row.bytes === "number" && Number.isFinite(row.bytes) && row.bytes > 0 ? row.bytes : 0;
    if (row.status === "success") {
      tally.ok++;
      tally.bytes += bytes;
    } else if (row.status === "partial") {
      tally.partial++;
      tally.bytes += bytes;
    } else if (row.status === "failed") {
      tally.failed++;
      const name = row.policy?.trim() || "manuale";
      failures.set(name, (failures.get(name) ?? 0) + 1);
    }
  }
  tally.failedPolicies = [...failures].sort((a, b) => b[1] - a[1] || compareNames(a[0], b[0])).map(([name]) => name);
  return tally;
}

/** How many incidents of an app touched the week, and for how long it was down inside it. */
export function outagesIn(
  incidents: readonly { startedAt: number; endedAt: number | null }[],
  from: number,
  to: number
): { outages: number; downMs: number } {
  let outages = 0;
  let downMs = 0;
  for (const incident of incidents) {
    if (!Number.isFinite(incident.startedAt)) continue;
    const start = Math.max(incident.startedAt, from);
    const end = Math.min(incident.endedAt !== null && Number.isFinite(incident.endedAt) ? incident.endedAt : to, to);
    if (end <= start) continue;
    outages++;
    downMs += end - start;
  }
  return { outages, downMs };
}

/**
 * The alarms of the week, as the notification centre filed them. Not the
 * events with a section of their own: deploys, backups, the uptime check
 * (Disponibilità says it with its minutes), the crons and the security check.
 */
export const ALARM_EVENTS = [
  "metrics.high",
  "project.crashed",
  "service.crashed",
  "docker.down",
  "disk.low",
  "task.failed",
  "project.wake_failed",
  "restart.scheduled",
] as const;

export type AlarmKind = "cpu" | "memory" | "resources" | "crash" | "service" | "docker" | "disk" | "task" | "wake" | "restart";

/** Each said with «N volte» after it. */
export const ALARM_WORDS: Record<AlarmKind, string> = {
  cpu: "CPU alta",
  memory: "memoria alta",
  resources: "risorse alte",
  crash: "app ferma da sola",
  service: "database fermo da solo",
  docker: "Docker non raggiungibile",
  disk: "spazio su disco basso",
  task: "attività non riuscita",
  wake: "app dormiente non svegliata",
  restart: "riavvio programmato fallito",
};

const ALARM_ORDER: readonly AlarmKind[] = ["crash", "service", "docker", "disk", "cpu", "memory", "resources", "task", "wake", "restart"];

/**
 * Which alarm a notification of the centre is, or null for one that is not
 * an alarm (an all-clear, an announcement). A high CPU and a high memory are
 * one event; the catalogue's title ends with which (`… CPU al 95%`,
 * `… memoria al 93%`), and the end is read rather than any word in it, so a
 * project named «cpu-burner» does not decide.
 */
export function alarmKind(row: { event: string; level: string; title: string }): AlarmKind | null {
  if (row.level !== "warn" && row.level !== "danger") return null;
  switch (row.event) {
    case "metrics.high":
      if (/CPU(?: del server)? al \d+%$/.test(row.title)) return "cpu";
      if (/memoria(?: del server)? al \d+%$/i.test(row.title)) return "memory";
      return "resources";
    case "project.crashed":
      return "crash";
    case "service.crashed":
      return "service";
    case "docker.down":
      return "docker";
    case "disk.low":
      return "disk";
    case "task.failed":
      return "task";
    case "project.wake_failed":
      return "wake";
    case "restart.scheduled":
      return "restart";
    default:
      return null;
  }
}

export interface AlarmCount {
  kind: AlarmKind;
  count: number;
}

/** The alarms by kind, each counted with the times it repeated while held back; the most first. */
export function countAlarms(rows: readonly { event: string; level: string; title: string; repeats: number | null }[]): AlarmCount[] {
  const counts = new Map<AlarmKind, number>();
  for (const row of rows) {
    const kind = alarmKind(row);
    if (!kind) continue;
    const repeats = typeof row.repeats === "number" && Number.isFinite(row.repeats) && row.repeats > 0 ? Math.floor(row.repeats) : 0;
    counts.set(kind, (counts.get(kind) ?? 0) + 1 + repeats);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || ALARM_ORDER.indexOf(a[0]) - ALARM_ORDER.indexOf(b[0]))
    .map(([kind, count]) => ({ kind, count }));
}

/** The check's (or the task's) name in a «giù» of `heartbeat.down`: «Cron fermo — backup notte». */
export function cronOutageName(title: string): string {
  const at = title.indexOf(" — ");
  return (at >= 0 ? title.slice(at + 3) : title).trim();
}

export interface CronOutage {
  name: string;
  count: number;
}

/** The crons that went down in the week, from their «giù»: one per outage (lib/heartbeat-rules.ts). */
export function countCronOutages(rows: readonly { event: string; level: string; title: string }[]): CronOutage[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.event !== "heartbeat.down" || row.level !== "danger") continue;
    const name = cronOutageName(row.title);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || compareNames(a[0], b[0])).map(([name, count]) => ({ name, count }));
}

/** An app the uptime check asked during the week. */
export interface UptimeFact {
  name: string;
  /** Share of the week's checks that got an answer, 0–1. */
  ratio: number;
  checks: number;
  /** Incidents that touched the week, and the minutes of them inside it. */
  outages: number;
  downMs: number;
}

/** The disk of the panel's data, from the first and the last reading of the week. */
export interface DiskFact {
  usedBytes: number;
  totalBytes: number;
  /**
   * What the panel can still write, as `df` says it («available»: root's
   * reserve left out), read when the summary is written; null when it could
   * not be read, and then the total less the used stands in for it.
   */
  freeBytes: number | null;
  /** Used now less used at the first reading; negative when space was freed. */
  growthBytes: number;
  /** Between the two readings. */
  spanMs: number;
}

/** «liberi»: what `df` calls available when it was read, the total less the used otherwise. */
export function diskFree(disk: DiskFact): number {
  if (typeof disk.freeBytes === "number" && Number.isFinite(disk.freeBytes) && disk.freeBytes >= 0) return disk.freeBytes;
  return Math.max(0, disk.totalBytes - disk.usedBytes);
}

export interface TrafficFact {
  requests: number;
  /** The week before; null when it was not counted whole. */
  previousRequests: number | null;
  visitors: number;
  /** The project with the most requests, when there are two or more. */
  top: string | null;
}

export interface SecurityFact {
  /** Problems of the last check not fixed and not accepted. */
  toFix: number;
}

/**
 * Everything a summary says, as numbers and names: the preview's raw counts,
 * and the webhook's `data`. Never a secret: names of projects, plans and
 * checks, which every other notification carries too.
 */
export interface WeekFacts {
  /** The week, ISO: the seven days before the summary. */
  from: string;
  to: string;
  deploys: DeployTally;
  /** Empty when no app has a health check. */
  uptime: UptimeFact[];
  backups: BackupTally;
  /** Null without the Monitor's readings of the disk. */
  disk: DiskFact | null;
  alarms: AlarmCount[];
  cron: CronOutage[];
  /** Null when nothing was counted: the statistics are off, or nobody came. */
  traffic: TrafficFact | null;
  /** Null before the first check, or where it does not apply. */
  security: SecurityFact | null;
}

/** At the week's pace, weeks until the disk is full; null when it is not filling or the readings are too close. */
export function weeksToFull(disk: DiskFact): number | null {
  const free = diskFree(disk);
  if (!(disk.growthBytes > 0) || !(disk.spanMs >= DAY) || !(free > 0)) return null;
  const perWeek = (disk.growthBytes / disk.spanMs) * WEEK_MS;
  return free / perWeek;
}

export type WeeklyLevel = "ok" | "warn" | "danger";

/**
 * Red when a backup failed or an app was down for more than an hour; amber
 * when a deploy failed or something raised an alarm — an outage, a partial
 * backup, a cron that went quiet, a point of the security check still to fix
 * (an accepted one is not) included; green otherwise.
 */
export function weeklyLevel(facts: WeekFacts): WeeklyLevel {
  if (facts.backups.failed > 0 || facts.uptime.some((app) => app.downMs > LONG_OUTAGE_MS)) return "danger";
  if (
    facts.deploys.failed > 0 ||
    facts.alarms.length > 0 ||
    facts.uptime.some((app) => app.outages > 0) ||
    facts.backups.partial > 0 ||
    facts.cron.length > 0 ||
    (facts.security !== null && facts.security.toFix > 0)
  ) {
    return "warn";
  }
  return "ok";
}

/**
 * Nothing worth a line: no failure, no outage, no alarm, no cron gone quiet,
 * nothing to fix, no disk filling soon. Such a week is one line, and the
 * traffic's under it when there was any.
 */
export function isQuietWeek(facts: WeekFacts): boolean {
  if (weeklyLevel(facts) !== "ok") return false;
  const weeks = facts.disk ? weeksToFull(facts.disk) : null;
  return weeks === null || weeks > DISK_SOON_WEEKS;
}

// --- Words and numbers, the Italian way --------------------------------------------------------

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, "it");
}

/** «120.000»: the thousands always grouped, also in four digits, unlike Intl's Italian. */
export function itInteger(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const digits = String(Math.round(Math.abs(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return value < 0 && Math.round(Math.abs(value)) > 0 ? `-${digits}` : digits;
}

/** «3,2 GB», «41 GB», «2 GB», «512 MB»: in steps of 1024, like the rest of the panel. */
export function itBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  const tenth = Math.round(size * 10) / 10;
  const shown = unit === 0 || tenth >= 10 ? String(Math.round(size)) : tenth.toFixed(1).replace(".", ",").replace(/,0$/, "");
  return `${shown} ${units[unit]}`;
}

/**
 * «99,2%», «99,98%», «100%»: truncated rather than rounded, like the uptime
 * card, so four minutes down in a week never read as 100%.
 */
export function itPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "—";
  if (ratio >= 1) return "100%";
  const hundredths = Math.floor(Math.max(0, ratio) * 10_000 + 1e-6);
  const whole = Math.floor(hundredths / 100);
  const fraction = hundredths % 100;
  if (fraction === 0) return `${whole}%`;
  return `${whole},${String(fraction).padStart(2, "0").replace(/0$/, "")}%`;
}

/** «+8%», «-12%»; null with nothing to compare with, or no change worth a digit. */
export function itChange(current: number, previous: number | null): string | null {
  if (previous === null || !(previous > 0) || !Number.isFinite(current)) return null;
  const percent = Math.round(((current - previous) / previous) * 100);
  if (percent === 0) return null;
  return percent > 0 ? `+${itInteger(percent)}%` : `-${itInteger(-percent)}%`;
}

/** «48 min», «1 h 12 min», «2 g 3 h»: two units at most. */
export function itDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 1) return "meno di 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} g ${hours % 24} h` : `${days} g`;
}

function parts(at: number, timeZone: string, options: Intl.DateTimeFormatOptions): Record<string, string> {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("it-IT", { ...options, timeZone });
  } catch {
    format = new Intl.DateTimeFormat("it-IT", { ...options, timeZone: "UTC" });
  }
  const out: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(at))) if (part.type !== "literal") out[part.type] = part.value;
  return out;
}

/** «24 nov – 1 dic», or «1 – 8 dic» inside one month: the week of the title. */
export function weekRange(from: number, to: number, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };
  const a = parts(from, timeZone, options);
  const b = parts(to, timeZone, options);
  if (a.month === b.month && a.year === b.year) return `${a.day} – ${b.day} ${b.month}`;
  return `${a.day} ${a.month} – ${b.day} ${b.month}`;
}

/** «lunedì 8 dicembre alle 09:00», in the panel's zone: «Prossimo invio» under the switch. */
export function sendWords(at: number, timeZone: string): string {
  const p = parts(at, timeZone, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${p.weekday} ${p.day} ${p.month} alle ${p.hour}:${p.minute}`;
}

/** A name as the message shows it: cut, never escaped here — the markup does that. */
function shortName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim() || "—";
  if (clean.length <= NAME_MAX) return clean;
  let cut = clean.slice(0, NAME_MAX - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

function times(count: number): string {
  return count === 1 ? "1 volta" : `${itInteger(count)} volte`;
}

// --- The message ------------------------------------------------------------------------------

/**
 * How the message is written: plain text escaped, a bold label, and pieces
 * already safe put one after the other. See the head of the file for why the
 * caller hands these in.
 */
export interface Markup<H extends string> {
  text(value: string): H;
  bold(value: string): H;
  concat(pieces: readonly H[]): H;
}

export interface WeeklyMessage<H extends string> {
  level: WeeklyLevel;
  /** Plain text: «Riepilogo della settimana · 24 nov – 1 dic». */
  title: string;
  body: H;
  /** One line: «Settimana tranquilla: …». */
  quiet: boolean;
}

function joinWith<H extends string>(m: Markup<H>, pieces: readonly H[], separator: string): H {
  const out: H[] = [];
  pieces.forEach((piece, index) => {
    if (index > 0) out.push(m.text(separator));
    out.push(piece);
  });
  return m.concat(out);
}

/** «a, b, c e altri 2»: at most `max` entries, the rest counted. */
function list<H extends string>(m: Markup<H>, entries: readonly H[], max: number, feminine: boolean): H {
  if (entries.length <= max) return joinWith(m, entries, ", ");
  const rest = entries.length - max;
  return m.concat([joinWith(m, entries.slice(0, max), ", "), m.text(` e ${feminine ? "altre" : "altri"} ${itInteger(rest)}`)]);
}

function line<H extends string>(m: Markup<H>, label: string, content: H): H {
  return m.concat([m.bold(label), m.text(": "), content]);
}

function deployLine<H extends string>(facts: WeekFacts, m: Markup<H>, max: number): H | null {
  const deploys = facts.deploys;
  const total = deploys.ok + deploys.failed;
  if (total === 0) return null;
  if (deploys.failed === 0) return line(m, "Deploy", m.text(total === 1 ? "1 riuscito" : `${itInteger(total)}, tutti riusciti`));
  const failed = deploys.failed === 1 ? "1 fallito" : `${itInteger(deploys.failed)} falliti`;
  const head = total === deploys.failed ? failed : `${itInteger(total)}, ${failed}`;
  if (deploys.failedProjects.length === 0) return line(m, "Deploy", m.text(head));
  const names = list(m, deploys.failedProjects.map((name) => m.text(shortName(name))), max, false);
  return line(m, "Deploy", m.concat([m.text(`${head} (`), names, m.text(")")]));
}

/** The worst first: the lowest share, then the longest down, then by name. */
function uptimeLine<H extends string>(facts: WeekFacts, m: Markup<H>, max: number): H | null {
  const apps = facts.uptime;
  if (apps.length === 0) return null;
  const below = apps
    .filter((app) => app.ratio < 1 || app.outages > 0)
    .sort((a, b) => a.ratio - b.ratio || b.downMs - a.downMs || compareNames(a.name, b.name));
  if (below.length === 0) {
    return line(m, "Disponibilità", m.text(apps.length === 1 ? `${shortName(apps[0].name)} al 100%` : `tutte al 100% (${apps.length} app)`));
  }
  const entries = below.map((app) => {
    const outages = app.outages === 1 ? "1 interruzione" : `${itInteger(app.outages)} interruzioni`;
    return m.text(`${shortName(app.name)} ${itPercent(app.ratio)}${app.outages > 0 ? ` (${outages}, ${itDuration(app.downMs)})` : ""}`);
  });
  const prefix = below.length < apps.length ? "tutte al 100% tranne " : "";
  return line(m, "Disponibilità", m.concat([m.text(prefix), list(m, entries, max, true)]));
}

function backupLine<H extends string>(facts: WeekFacts, m: Markup<H>, max: number): H | null {
  const backups = facts.backups;
  if (backups.ok + backups.partial + backups.failed === 0) return null;
  const pieces: H[] = [];
  if (backups.ok > 0) pieces.push(m.text(backups.ok === 1 ? "1 riuscito" : `${itInteger(backups.ok)} riusciti`));
  if (backups.partial > 0) pieces.push(m.text(backups.partial === 1 ? "1 parziale" : `${itInteger(backups.partial)} parziali`));
  if (backups.failed > 0) {
    const words = backups.failed === 1 ? "1 fallito" : `${itInteger(backups.failed)} falliti`;
    pieces.push(
      backups.failedPolicies.length > 0
        ? m.concat([m.text(`${words} (`), list(m, backups.failedPolicies.map((name) => m.text(shortName(name))), max, true), m.text(")")])
        : m.text(words)
    );
  }
  const content = joinWith(m, pieces, ", ");
  return line(m, "Backup", backups.bytes > 0 ? m.concat([content, m.text(` · ${itBytes(backups.bytes)}`)]) : content);
}

function diskLine<H extends string>(facts: WeekFacts, m: Markup<H>): H | null {
  const disk = facts.disk;
  if (!disk || !(disk.totalBytes > 0)) return null;
  let text = `${itBytes(disk.usedBytes)} occupati`;
  if (Math.abs(disk.growthBytes) >= MIB) text += ` (${disk.growthBytes > 0 ? "+" : "-"}${itBytes(Math.abs(disk.growthBytes))})`;
  text += ` · ${itBytes(diskFree(disk))} liberi`;
  const weeks = weeksToFull(disk);
  if (weeks !== null && weeks <= DISK_HORIZON_WEEKS) {
    text += weeks < 1 ? " · a questo ritmo pieno in meno di una settimana" : ` · a questo ritmo pieno in circa ${Math.round(weeks) === 1 ? "una settimana" : `${Math.round(weeks)} settimane`}`;
  }
  return line(m, "Disco", m.text(text));
}

function alarmLine<H extends string>(facts: WeekFacts, m: Markup<H>, max: number): H | null {
  if (facts.alarms.length === 0) return null;
  const entries = facts.alarms.map((alarm) => m.text(`${ALARM_WORDS[alarm.kind] ?? alarm.kind} ${times(alarm.count)}`));
  return line(m, "Allarmi", list(m, entries, max, false));
}

function cronLine<H extends string>(facts: WeekFacts, m: Markup<H>, max: number): H | null {
  if (facts.cron.length === 0) return null;
  const entries = facts.cron.map((outage) => m.text(`«${shortName(outage.name)}» giù ${times(outage.count)}`));
  return line(m, "Cron", list(m, entries, max, false));
}

function trafficLine<H extends string>(facts: WeekFacts, m: Markup<H>): H | null {
  const traffic = facts.traffic;
  if (!traffic || !(traffic.requests > 0)) return null;
  let text = `${itInteger(traffic.requests)} ${traffic.requests === 1 ? "richiesta" : "richieste"}`;
  const change = itChange(traffic.requests, traffic.previousRequests);
  if (change) text += ` (${change})`;
  if (traffic.visitors > 0) text += `, ${itInteger(traffic.visitors)} ${traffic.visitors === 1 ? "visitatore" : "visitatori"}`;
  if (traffic.top) text += `, di più su ${shortName(traffic.top)}`;
  return line(m, "Traffico", m.text(text));
}

function securityLine<H extends string>(facts: WeekFacts, m: Markup<H>): H | null {
  const security = facts.security;
  if (!security || !(security.toFix > 0)) return null;
  return line(m, "Sicurezza", m.text(security.toFix === 1 ? "1 punto da sistemare" : `${itInteger(security.toFix)} punti da sistemare`));
}

function quietLine<H extends string>(facts: WeekFacts, m: Markup<H>): H {
  const said: string[] = [];
  if (facts.deploys.ok + facts.deploys.failed > 0) said.push("nessun deploy fallito");
  if (facts.uptime.length > 0) said.push("nessuna interruzione");
  if (facts.backups.ok > 0) said.push("backup tutti riusciti");
  return m.concat([m.bold("Settimana tranquilla"), m.text(`: ${said.length > 0 ? said.join(", ") : "niente da segnalare"}.`)]);
}

/**
 * The summary of a week. A section with nothing to say is left out; a quiet
 * week is one line, with the traffic's under it. Lists hold five entries, then
 * three, then one, until the whole body fits `maxChars` — a cut name keeps the
 * last try under it.
 */
export function weeklyMessage<H extends string>(
  facts: WeekFacts,
  m: Markup<H>,
  options: { timeZone: string; maxChars?: number }
): WeeklyMessage<H> {
  const from = Date.parse(facts.from);
  const to = Date.parse(facts.to);
  const title = `Riepilogo della settimana · ${weekRange(from, to, options.timeZone)}`;
  const level = weeklyLevel(facts);
  if (isQuietWeek(facts)) {
    const traffic = trafficLine(facts, m);
    return { level, title, body: traffic ? joinWith(m, [quietLine(facts, m), traffic], "\n") : quietLine(facts, m), quiet: true };
  }

  const limit = options.maxChars ?? WEEKLY_MAX_CHARS;
  let body = m.text("");
  for (const max of [WEEKLY_LIST_MAX, 3, 1]) {
    const lines = [
      deployLine(facts, m, max),
      uptimeLine(facts, m, max),
      backupLine(facts, m, max),
      diskLine(facts, m),
      alarmLine(facts, m, max),
      cronLine(facts, m, max),
      trafficLine(facts, m),
      securityLine(facts, m),
    ].filter((entry): entry is H => entry !== null);
    body = joinWith(m, lines, "\n");
    if (body.length <= limit) break;
  }
  return { level, title, body, quiet: false };
}
