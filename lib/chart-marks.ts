/**
 * What happened to a project, drawn over its charts: every deploy, a crash, a
 * scheduled restart.
 *
 * A spike of CPU or memory is read next to the version that brought it. A
 * deploy is a thin vertical line at its end, in the colour of how it went,
 * with a light band over its build — the build is often the spike. A crash
 * and a scheduled restart are a dot at the top.
 *
 * Marks closer than a fiftieth of the chart's width are one mark, "3 deploy",
 * listed in full in its tooltip: a week's chart of a busy project would
 * otherwise be a grey wall. At most `MAX_CHART_MARKS` per answer, the newest;
 * the summary under the chart says how many more there were, and it says the
 * deploys of the period in words, so nothing is only in the picture.
 *
 * Only the deploy statuses listed in `deployOutcome` are drawn. A status
 * added later (a deploy waiting for something, one skipped) is not a deploy
 * that ran, and stays off the chart until someone decides how it looks.
 *
 * Zero imports: the unit suite loads this file directly, and the browser uses
 * it as is.
 */

export type ChartMarkKind = "deploy" | "crash" | "restart";

/**
 * How it went. A failed deploy that left the previous version online — put
 * back after a failed health check, or never stopped because it went without
 * downtime — is not the same news as one that left the app down.
 */
export type ChartMarkOutcome = "ok" | "failed" | "rolled-back" | "kept-online" | "running";

export type ChartMarkTrigger = "manual" | "webhook" | "poll";

export interface ChartMark {
  /** Where its line stands, epoch ms: a deploy's end (its start while it runs), the moment of a crash or a restart. */
  at: number;
  /** A deploy's start, where the band of its build begins; `at` for the others. */
  start: number;
  kind: ChartMarkKind;
  outcome: ChartMarkOutcome;
  projectId: string;
  projectName: string;
  deploymentId?: string;
  /** The commit, seven characters. */
  commit?: string;
  trigger?: ChartMarkTrigger;
  /** A crash or a restart that happened again while its notification was held back. */
  repeats?: number;
}

/** The newest this many per answer; the rest is counted, not drawn. */
export const MAX_CHART_MARKS = 200;

/** Marks closer than this share of the chart's width are drawn as one. */
export const MARK_GROUP_FRACTION = 0.02;

/** The notifications that are drawn, scoped to a project. */
export const MARK_EVENTS = ["project.crashed", "restart.scheduled"] as const;

/**
 * The outcome of a deployment row, or null for a status that is not drawn.
 *
 * The table has no "success": a deploy that worked is `running` while it is
 * the live version and `superseded` once a newer one replaced it.
 */
export function deployOutcome(
  status: string,
  notes: { rolledBack?: boolean; keptOnline?: boolean } = {}
): ChartMarkOutcome | null {
  switch (status) {
    case "running":
    case "superseded":
      return "ok";
    case "failed":
      return notes.rolledBack ? "rolled-back" : notes.keptOnline ? "kept-online" : "failed";
    case "pending":
    case "building":
      return "running";
    default:
      return null;
  }
}

const TRIGGERS: readonly string[] = ["manual", "webhook", "poll"];

/** A deployment as the store has it, plus whether its error says the previous version stayed online. */
export interface DeployMarkRow {
  id: string;
  projectId: string;
  projectName: string;
  status: string;
  triggerType: string | null;
  commitSha: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The error ends with "è tornata online la versione precedente" (lib/deploy-explain.ts). */
  rolledBack: boolean;
  /** The error ends with "la versione precedente è rimasta online". */
  keptOnline: boolean;
}

/** The mark of one deployment, or null when its status is not drawn or its dates do not parse. */
export function deployMark(row: DeployMarkRow): ChartMark | null {
  const outcome = deployOutcome(row.status, row);
  if (!outcome) return null;
  const start = Date.parse(row.startedAt);
  if (!Number.isFinite(start)) return null;
  const end = row.finishedAt ? Date.parse(row.finishedAt) : Number.NaN;
  // While it runs the line stands where it began; the band reaches the
  // chart's right edge, which is now.
  const at = outcome === "running" || !Number.isFinite(end) ? start : Math.max(start, end);
  const mark: ChartMark = {
    at,
    start,
    kind: "deploy",
    outcome,
    projectId: row.projectId,
    projectName: row.projectName,
    deploymentId: row.id,
  };
  if (row.commitSha) mark.commit = row.commitSha.slice(0, 7);
  if (row.triggerType && TRIGGERS.includes(row.triggerType)) mark.trigger = row.triggerType as ChartMarkTrigger;
  return mark;
}

/** A notification of the centre about a project. */
export interface EventMarkRow {
  event: string;
  /** `danger` for a scheduled restart that failed. */
  level: string;
  projectId: string;
  projectName: string;
  createdAt: string;
  repeats: number;
}

/** The mark of a crash or a scheduled restart, or null for any other notification. */
export function eventMark(row: EventMarkRow): ChartMark | null {
  const kind: ChartMarkKind | null =
    row.event === "project.crashed" ? "crash" : row.event === "restart.scheduled" ? "restart" : null;
  if (!kind) return null;
  const at = Date.parse(row.createdAt);
  if (!Number.isFinite(at)) return null;
  const mark: ChartMark = {
    at,
    start: at,
    kind,
    outcome: kind === "crash" || row.level === "danger" ? "failed" : "ok",
    projectId: row.projectId,
    projectName: row.projectName,
  };
  if (row.repeats > 0) mark.repeats = row.repeats;
  return mark;
}

/**
 * The marks of a period: those whose line falls inside it, the newest `max`
 * of them, oldest first. `omitted` is how many were left out.
 */
export function selectMarks(
  marks: readonly ChartMark[],
  from: number,
  to: number,
  max = MAX_CHART_MARKS
): { marks: ChartMark[]; omitted: number } {
  const inside = marks.filter((mark) => mark.at >= from && mark.at <= to);
  inside.sort((a, b) => b.at - a.at);
  const kept = inside.slice(0, Math.max(0, max)).sort((a, b) => a.at - b.at || a.start - b.start);
  return { marks: kept, omitted: inside.length - kept.length };
}

export interface ChartMarkGroup {
  /** Where the group is drawn: halfway between its first and its last mark. */
  at: number;
  /** Oldest first. */
  marks: ChartMark[];
}

/**
 * Marks within `fraction` of the chart's width from the first of their group
 * become one. Measured from the first rather than from the neighbour, so a
 * long run of deploys a few minutes apart is several groups, not one that
 * swallows the afternoon.
 */
export function groupMarks(
  marks: readonly ChartMark[],
  from: number,
  to: number,
  fraction = MARK_GROUP_FRACTION
): ChartMarkGroup[] {
  const span = to - from;
  const sorted = [...marks].sort((a, b) => a.at - b.at);
  const groups: ChartMarkGroup[] = [];
  let current: ChartMarkGroup | null = null;
  for (const mark of sorted) {
    if (current && span > 0 && (mark.at - current.marks[0].at) / span < fraction) {
      current.marks.push(mark);
    } else {
      current = { at: mark.at, marks: [mark] };
      groups.push(current);
    }
  }
  for (const group of groups) group.at = (group.marks[0].at + group.marks[group.marks.length - 1].at) / 2;
  return groups;
}

/**
 * What names a group across refreshes, so a list left open stays open when
 * the chart is redrawn: its first mark, by deployment when it is a deploy (a
 * running one keeps its id when it ends and its line moves).
 */
export function groupKey(group: ChartMarkGroup): string {
  const first = group.marks[0];
  return first.deploymentId ?? `${first.kind}@${first.at}:${first.projectId}`;
}

/**
 * The group a reading at `ts` is about: the nearest whose marks are within
 * `reach` of it. The tooltip of a point next to a deploy names the deploy.
 */
export function nearGroup(groups: readonly ChartMarkGroup[], ts: number, reach: number): number | null {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  groups.forEach((group, index) => {
    const first = group.marks[0].at;
    const last = group.marks[group.marks.length - 1].at;
    const distance = ts < first ? first - ts : ts > last ? ts - last : 0;
    if (distance <= reach && distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

export type ChartMarkTone = "success" | "danger" | "warning" | "muted";

/** The colour of an outcome: green, red, amber when the previous version stayed online, grey while it runs. */
export function outcomeTone(outcome: ChartMarkOutcome): ChartMarkTone {
  switch (outcome) {
    case "ok":
      return "success";
    case "failed":
      return "danger";
    case "rolled-back":
    case "kept-online":
      return "warning";
    case "running":
      return "muted";
  }
}

const LINE_RANK: Record<ChartMarkTone, number> = { danger: 3, warning: 2, muted: 1, success: 0 };

/**
 * The line of a group, from its deploys: the worst of them decides the
 * colour, so a failure is never hidden behind the success next to it. Dashed
 * when that is a deploy still running. Null when the group has no deploy.
 */
export function groupLine(group: ChartMarkGroup): { tone: ChartMarkTone; dashed: boolean } | null {
  let tone: ChartMarkTone | null = null;
  for (const mark of group.marks) {
    if (mark.kind !== "deploy") continue;
    const candidate = outcomeTone(mark.outcome);
    if (tone === null || LINE_RANK[candidate] > LINE_RANK[tone]) tone = candidate;
  }
  return tone === null ? null : { tone, dashed: tone === "muted" };
}

/** The dot at the top of a group: red for a crash or a failed restart, grey for a restart. */
export function groupDot(group: ChartMarkGroup): ChartMarkTone | null {
  const events = group.marks.filter((mark) => mark.kind !== "deploy");
  if (events.length === 0) return null;
  return events.some((mark) => mark.outcome === "failed") ? "danger" : "muted";
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "3 deploy", "2 deploy · 1 crash": the heading of a group of several marks, null for a single one. */
export function groupTitle(group: ChartMarkGroup): string | null {
  if (group.marks.length < 2) return null;
  const deploys = group.marks.filter((mark) => mark.kind === "deploy").length;
  const crashes = group.marks.filter((mark) => mark.kind === "crash").length;
  const restarts = group.marks.filter((mark) => mark.kind === "restart").length;
  const parts: string[] = [];
  if (deploys > 0) parts.push(`${deploys} deploy`);
  if (crashes > 0) parts.push(`${crashes} crash`);
  if (restarts > 0) parts.push(counted(restarts, "riavvio programmato", "riavvii programmati"));
  return parts.join(" · ");
}

const OUTCOME_TEXT: Record<ChartMarkOutcome, string> = {
  ok: "Deploy riuscito",
  failed: "Deploy fallito",
  "rolled-back": "Deploy fallito, è tornata online la versione precedente",
  "kept-online": "Deploy fallito, è rimasta online la versione precedente",
  running: "Deploy in corso",
};

const TRIGGER_TEXT: Record<ChartMarkTrigger, string> = {
  manual: "a mano",
  webhook: "da webhook",
  poll: "dal controllo periodico",
};

/** "40 s", "3 min", "1 h 5 min": how long a build took. */
export function buildDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/**
 * One mark in words, for the tooltip, the list of a group and a screen
 * reader: "Deploy riuscito · 10:05". The project's name in front where marks
 * of several projects share a chart; the commit, what started the deploy and
 * how long it took only for an expert.
 */
export function markLabel(
  mark: ChartMark,
  opts: { time: (ms: number) => string; expert?: boolean; showProject?: boolean }
): string {
  const head =
    mark.kind === "deploy"
      ? OUTCOME_TEXT[mark.outcome]
      : mark.kind === "crash"
        ? "Crash"
        : mark.outcome === "failed"
          ? "Riavvio programmato fallito"
          : "Riavvio programmato";
  const parts = [opts.showProject ? `${mark.projectName}: ${head}` : head];
  parts.push(mark.kind === "deploy" && mark.outcome === "running" ? `dalle ${opts.time(mark.start)}` : opts.time(mark.at));
  if (mark.repeats) parts.push(`${mark.repeats + 1} volte`);
  if (opts.expert && mark.kind === "deploy") {
    if (mark.commit) parts.push(mark.commit);
    if (mark.trigger) parts.push(TRIGGER_TEXT[mark.trigger]);
    if (mark.outcome !== "running" && mark.at > mark.start) parts.push(buildDuration(mark.at - mark.start));
  }
  return parts.join(" · ");
}

/**
 * Where a mark leads: a deploy to its row in the Deploy tab, a crash to the
 * log. A scheduled restart has nothing more to show than the project, so it
 * leads there only from a chart of several projects.
 */
export function markLink(mark: ChartMark, showProject = false): { href: string; label: string } | null {
  const project = `/projects/${encodeURIComponent(mark.projectId)}`;
  if (mark.kind === "deploy" && mark.deploymentId) {
    return { href: `${project}?tab=deployments&deployment=${encodeURIComponent(mark.deploymentId)}`, label: "Apri il deploy" };
  }
  if (mark.kind === "crash") return { href: `${project}?tab=logs`, label: "Apri il log" };
  return showProject ? { href: project, label: "Apri il progetto" } : null;
}

const FAILED: readonly ChartMarkOutcome[] = ["failed", "rolled-back", "kept-online"];

/**
 * The marks of the period in words, for the summary under the chart:
 * "2 deploy nel periodo, 1 fallito. 1 crash." Null when there is nothing.
 */
export function marksSummary(marks: readonly ChartMark[], omitted = 0): string | null {
  const deploys = marks.filter((mark) => mark.kind === "deploy");
  const failed = deploys.filter((mark) => FAILED.includes(mark.outcome)).length;
  const running = deploys.filter((mark) => mark.outcome === "running").length;
  const crashes = marks.filter((mark) => mark.kind === "crash").length;
  const restarts = marks.filter((mark) => mark.kind === "restart").length;

  const sentences: string[] = [];
  if (deploys.length > 0) {
    const details = [failed > 0 ? counted(failed, "fallito", "falliti") : null, running > 0 ? `${running} in corso` : null].filter(Boolean);
    sentences.push([`${deploys.length} deploy nel periodo`, ...details].join(", "));
  }
  const events = [
    crashes > 0 ? `${crashes} crash` : null,
    restarts > 0 ? counted(restarts, "riavvio programmato", "riavvii programmati") : null,
  ].filter(Boolean);
  if (events.length > 0) sentences.push(`${events.join(" e ")}${deploys.length > 0 ? "" : " nel periodo"}`);
  if (omitted > 0) sentences.push(`E altri ${omitted} più vecchi, non disegnati`);
  return sentences.length > 0 ? `${sentences.join(". ")}.` : null;
}
