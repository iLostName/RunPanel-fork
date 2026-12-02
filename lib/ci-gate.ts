/**
 * Waiting for a green CI before an automatic deploy: the rules, decided once.
 *
 * With «Aspetta la CI» on, a push does not go to the deploy queue: it becomes
 * a deployment row in `waiting`, and the panel reads GitHub's checks on that
 * exact commit until they are all green (the deploy starts, of that commit),
 * one is red or the time runs out (the row becomes `skipped`, with the reason,
 * and a notification). Off by default, per project; off, nothing here runs.
 *
 * What decides is the API, read every twenty seconds: it works behind NAT,
 * survives a restart and sees an external CI through the classic commit
 * statuses. A `check_suite` or `status` delivery only makes the next read
 * happen sooner — see `services/ci-gate.ts`.
 *
 * Zero imports: the unit suite loads this file directly, and the pages run it.
 */

export interface CiSettings {
  /** «Aspetta la CI»: off by default. */
  enabled: boolean;
  /** How long a push waits for its checks, in minutes, before it is skipped. */
  timeoutMin: number;
  /** Only these checks count, by name; empty is every check. */
  checks: string[];
  /** A preview of a pull request waits too («Anche per le anteprime»). */
  previews: boolean;
}

export const CI_DEFAULTS: CiSettings = { enabled: false, timeoutMin: 30, checks: [], previews: false };

/** What the settings offer. The API takes anything in between the two limits. */
export const CI_TIMEOUT_CHOICES = [10, 30, 60, 120] as const;
export const CI_TIMEOUT_MIN = 5;
export const CI_TIMEOUT_MAX = 360;

/** How long checks have to appear on a commit before "there are none" is believed. */
export const CI_GRACE_MS = 2 * 60_000;
/** The shortest gap between two reads of the same row: three calls each, against the hourly limit. */
export const CI_RECHECK_MS = 20_000;
/** Reads in a row that GitHub refuses before the push is skipped: a wrong token must never wait forever. */
export const CI_UNREADABLE_LIMIT = 3;
/** Check runs are read 100 at a time, at most this many pages; past them the CI reads as still running. */
export const CI_MAX_PAGES = 3;

export const CI_MAX_CHECK_NAMES = 50;
export const CI_CHECK_NAME_MAX = 200;

/** What a token without the permission is told, in the settings and on the row. */
export const CI_UNREADABLE_HINT = "Serve il permesso Checks e Commit statuses in lettura, o lo scope repo.";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Names, one per entry or per line: trimmed, without repeats (ignoring case), bounded. */
export function normalizeCheckNames(raw: unknown): string[] {
  const list = typeof raw === "string" ? raw.split("\n") : Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const name = entry.trim().slice(0, CI_CHECK_NAME_MAX);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
    if (out.length >= CI_MAX_CHECK_NAMES) break;
  }
  return out;
}

/** The stored JSON read back with every default in place: what is not readable is the default, which is off. */
export function parseCiSettings(json: string | null | undefined): CiSettings {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    if (isObject(parsed)) raw = parsed;
  } catch {
    /* the defaults */
  }
  const timeout = raw.timeoutMin;
  return {
    enabled: raw.enabled === true,
    timeoutMin:
      typeof timeout === "number" && Number.isInteger(timeout) && timeout >= CI_TIMEOUT_MIN && timeout <= CI_TIMEOUT_MAX
        ? timeout
        : CI_DEFAULTS.timeoutMin,
    checks: normalizeCheckNames(raw.checks),
    previews: raw.previews === true,
  };
}

// --- what GitHub says about a commit ---------------------------------------------------

export type CiCheckState = "pending" | "success" | "failure";

/** One check run or one classic status, as the row and the page show it. */
export interface CiCheck {
  name: string;
  state: CiCheckState;
  url: string | null;
}

export interface CiSummary {
  /** `none`: nothing reported on the commit, which after the grace means there is no CI. */
  state: "pending" | "success" | "failure" | "none";
  done: number;
  total: number;
  failed: { name: string; url: string | null }[];
  pending: string[];
  /** Every check that counts, failed first, for the list in expert mode. */
  checks: CiCheck[];
}

/**
 * A check run's verdict. Green also for neutral and skipped, which GitHub
 * itself shows as passing; red for everything that stopped a merge; anything
 * else, a conclusion GitHub may add tomorrow included, is still running.
 */
export function checkRunState(run: { status?: unknown; conclusion?: unknown }): CiCheckState {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      return "success";
    case "failure":
    case "cancelled":
    case "timed_out":
    case "action_required":
    case "stale":
      return "failure";
    default:
      return "pending";
  }
}

/** A classic commit status: `error` is as red as `failure`. */
export function statusState(state: unknown): CiCheckState {
  if (state === "success") return "success";
  if (state === "failure" || state === "error") return "failure";
  return "pending";
}

/**
 * The statuses this panel writes itself (`runpanel/preview` on a pull
 * request's commit). Never a check: merged with a rebase they would arrive on
 * production's commit, and the panel would be waiting for itself.
 */
export function isOwnContext(name: string): boolean {
  return name.trim().toLowerCase().startsWith("runpanel/");
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** Only a link GitHub would give: an http(s) URL, nothing a page could run. */
function safeUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  return /^https?:\/\/[^\s"'<>\\`]+$/.test(value) ? value : null;
}

export interface ChecksInput {
  /** `check_runs` of every page read. */
  checkRuns: unknown[];
  /** `statuses` of the combined status. */
  statuses: unknown[];
  /** `check_suites`: one still running with runs in it may yet create the jobs that wait on others. */
  suites?: unknown[];
  /** More check runs than the pages read: the rest are not known, so the CI is still running. */
  truncated?: boolean;
}

/**
 * Everything GitHub says about a commit, as one verdict.
 *
 * A red check is decisive at once: there is no point waiting for the others
 * of a push that will not be deployed. Then anything still running is
 * pending, and so is a check suite still running — a GitHub Actions job that
 * `needs` another one gets its check run only when it starts, so "every check
 * so far is green" is not yet "the CI is green" while its suite is open.
 * Suites with no runs at all are left out: some apps leave one queued for ever.
 *
 * `filter` names the only checks that count («Solo questi controlli»); empty
 * is every one. Compared ignoring case. A name in it nobody reported yet is
 * awaited only while a suite is still running — otherwise it does not exist
 * on this commit, and waiting for it would only end in a timeout.
 */
export function summarizeChecks(input: ChecksInput, filter: readonly string[] = []): CiSummary {
  const wanted = new Set(filter.map((name) => name.trim().toLowerCase()).filter(Boolean));
  const counts = (name: string) => !isOwnContext(name) && (wanted.size === 0 || wanted.has(name.trim().toLowerCase()));

  const checks: CiCheck[] = [];
  for (const raw of input.checkRuns) {
    if (!isObject(raw)) continue;
    const name = text(raw.name, 200);
    if (!name || !counts(name)) continue;
    checks.push({ name, state: checkRunState(raw), url: safeUrl(raw.html_url) ?? safeUrl(raw.details_url) });
  }

  // The latest per context. GitHub lists the newest first; a later timestamp
  // wins all the same, should an older one come first.
  const latest = new Map<string, { at: string; check: CiCheck }>();
  for (const raw of input.statuses) {
    if (!isObject(raw)) continue;
    const name = text(raw.context, 200);
    if (!name || !counts(name)) continue;
    const at = text(raw.updated_at, 40) || text(raw.created_at, 40);
    const key = name.toLowerCase();
    const known = latest.get(key);
    if (known && !(at && known.at && at > known.at)) continue;
    latest.set(key, { at, check: { name, state: statusState(raw.state), url: safeUrl(raw.target_url) } });
  }
  for (const { check } of latest.values()) checks.push(check);

  const openSuites = (input.suites ?? []).filter(
    (suite) =>
      isObject(suite) &&
      suite.status !== "completed" &&
      typeof suite.latest_check_runs_count === "number" &&
      suite.latest_check_runs_count > 0
  ).length;

  const failed = checks.filter((c) => c.state === "failure");
  const pending = checks.filter((c) => c.state === "pending");
  const seen = new Set(checks.map((c) => c.name.toLowerCase()));
  const missingWanted = [...wanted].some((name) => !seen.has(name));
  const stillComing = openSuites > 0 && (wanted.size === 0 || missingWanted);

  const state: CiSummary["state"] =
    failed.length > 0
      ? "failure"
      : pending.length > 0 || input.truncated || stillComing
        ? "pending"
        : checks.length === 0
          ? "none"
          : "success";

  const order = { failure: 0, pending: 1, success: 2 } as const;
  return {
    state,
    done: checks.length - pending.length,
    total: checks.length,
    failed: failed.map((c) => ({ name: c.name, url: c.url })),
    pending: pending.map((c) => c.name),
    checks: [...checks].sort((a, b) => order[a.state] - order[b.state]).slice(0, 100),
  };
}

export type CiDecision = "wait" | "deploy" | "deploy-no-checks" | "skip-failed" | "skip-timeout";

/**
 * What to do with a waiting push now.
 *
 * `summary` is null when GitHub could not be read this time: the push keeps
 * waiting, and the time limit keeps running — an outage longer than the
 * limit ends like a CI that never finished.
 */
export function decideCi(input: {
  summary: CiSummary["state"] | null;
  now: number;
  deadline: number;
  graceUntil: number;
}): CiDecision {
  const { summary, now, deadline, graceUntil } = input;
  if (summary === "failure") return "skip-failed";
  if (summary === "success") return "deploy";
  if (summary === "none" && now >= graceUntil) return "deploy-no-checks";
  return now >= deadline ? "skip-timeout" : "wait";
}

/**
 * Until when to leave GitHub alone after it refused for the hourly limit, or
 * null when the refusal was not about the limit. The limit is per token and
 * shared with everything else the panel asks with it.
 */
export function rateLimitPause(
  status: number,
  headers: { remaining: string | null; reset: string | null; retryAfter: string | null },
  now: number
): number | null {
  if (status !== 403 && status !== 429) return null;
  const retry = Number(headers.retryAfter);
  if (headers.retryAfter !== null && Number.isFinite(retry) && retry >= 0) return now + Math.min(retry, 3600) * 1000;
  if (headers.remaining !== "0") return status === 429 ? now + 60_000 : null;
  const reset = Number(headers.reset) * 1000;
  return Number.isFinite(reset) && reset > now ? Math.min(reset, now + 3600_000) : now + 60_000;
}

// --- the row's own record -------------------------------------------------------------

export type CiOutcome =
  | "deployed"
  | "no-checks"
  | "now"
  | "gate-off"
  | "failed"
  | "timeout"
  | "unreadable"
  | "superseded"
  | "cancelled";

/** `deployments.ci_state`: what the wait of one row has seen. */
export interface CiState {
  /** When the wait began. */
  since: string;
  deadline: string;
  graceUntil: string;
  /** The limit it was given, for the sentence when it runs out. */
  timeoutMin: number;
  checkedAt: string | null;
  state: CiSummary["state"];
  done: number;
  total: number;
  failed: { name: string; url: string | null }[];
  pending: string[];
  checks: CiCheck[];
  /** Reads in a row that GitHub refused. */
  unreadable: number;
  /** Past a rate limit, when GitHub may be asked again. */
  pausedUntil: string | null;
  /** How the wait ended; null while it goes on. */
  outcome: CiOutcome | null;
}

export function newCiState(now: Date, timeoutMin: number): CiState {
  return {
    since: now.toISOString(),
    deadline: new Date(now.getTime() + timeoutMin * 60_000).toISOString(),
    graceUntil: new Date(now.getTime() + CI_GRACE_MS).toISOString(),
    timeoutMin,
    checkedAt: null,
    state: "pending",
    done: 0,
    total: 0,
    failed: [],
    pending: [],
    checks: [],
    unreadable: 0,
    pausedUntil: null,
    outcome: null,
  };
}

const STATES = new Set(["pending", "success", "failure", "none"]);

/** A stored state read back; null when there is none or it is not one. */
export function parseCiState(json: string | null | undefined): CiState | null {
  if (!json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(raw) || typeof raw.deadline !== "string" || typeof raw.graceUntil !== "string") return null;
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  return {
    since: typeof raw.since === "string" ? raw.since : raw.deadline,
    deadline: raw.deadline,
    graceUntil: raw.graceUntil,
    timeoutMin: typeof raw.timeoutMin === "number" ? raw.timeoutMin : CI_DEFAULTS.timeoutMin,
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : null,
    state: STATES.has(raw.state as string) ? (raw.state as CiState["state"]) : "pending",
    done: typeof raw.done === "number" ? raw.done : 0,
    total: typeof raw.total === "number" ? raw.total : 0,
    failed: list(raw.failed)
      .filter(isObject)
      .map((f) => ({ name: text(f.name, 200), url: safeUrl(f.url) })),
    pending: list(raw.pending).filter((p): p is string => typeof p === "string"),
    checks: list(raw.checks)
      .filter(isObject)
      .map((c) => ({ name: text(c.name, 200), state: STATES.has(c.state as string) ? (c.state as CiCheckState) : "pending", url: safeUrl(c.url) })),
    unreadable: typeof raw.unreadable === "number" ? raw.unreadable : 0,
    pausedUntil: typeof raw.pausedUntil === "string" ? raw.pausedUntil : null,
    outcome: typeof raw.outcome === "string" ? (raw.outcome as CiOutcome) : null,
  };
}

// --- the words ------------------------------------------------------------------------

/** "3 controlli su 5 finiti", or what there is to say before any. */
export function ciProgressText(state: Pick<CiState, "done" | "total" | "checkedAt" | "state">): string {
  if (!state.checkedAt) return "Controllo la CI su GitHub…";
  if (state.total === 0) return state.state === "none" ? "Nessun controllo sul commit, per ora" : "In attesa dei controlli";
  if (state.total === 1 && state.done === 0) return "1 controllo in corso";
  return state.done === 1 ? `1 controllo su ${state.total} finito` : `${state.done} controlli su ${state.total} finiti`;
}

/** The names, up to a few, for a sentence: "test, lint e altri 2". */
export function namesList(names: readonly string[], max = 3): string {
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} e ${rest === 1 ? "un altro" : `altri ${rest}`}` : shown.join(", ");
}

/** "14:10", in the panel's time zone: when the deploy that took a waiting push's place started. */
export function clockTime(at: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("it-IT", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(at);
  } catch {
    return at.toISOString().slice(11, 16);
  }
}

/** A waiting push closed because a deploy started: the row says which. */
export function supersededByDeploy(at: Date, timeZone: string): string {
  return `Superato dal deploy delle ${clockTime(at, timeZone)}`;
}

/** A waiting push closed because a newer one arrived. */
export function supersededByPush(sha: string): string {
  return `Superato da ${sha.slice(0, 7)}`;
}

/** Why a push was not deployed, as the row's `error_message` says it. */
export function ciSkipReason(outcome: "failed" | "timeout" | "unreadable", facts: { failed?: readonly string[]; timeoutMin?: number }): string {
  if (outcome === "failed") {
    const names = facts.failed ?? [];
    return names.length > 0 ? `La CI non è passata (${namesList(names)})` : "La CI non è passata";
  }
  if (outcome === "timeout") return `La CI non ha finito in ${facts.timeoutMin ?? CI_DEFAULTS.timeoutMin} minuti`;
  return `Il token GitHub non legge la CI di questo repository. ${CI_UNREADABLE_HINT}`;
}
