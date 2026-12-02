import { getDb, nowIso } from "@/lib/db";
import type { ProjectsTable } from "@/lib/db/schema";
import { generateId } from "@/lib/utils";
import { isCommitSha } from "@/lib/git-ref";
import { parseCiSettings } from "@/lib/ci-gate";
import { parseContractJson } from "@/lib/deploy-contract";
import { githubRequest, parseRepoSlug } from "@/lib/github";
import {
  compileWatch,
  decideByPaths,
  filesFromCompare,
  filesFromPush,
  pathLogLines,
  type ChangedFiles,
  type PathDecision,
  type WatchRule,
} from "@/lib/watch-paths";
import { enqueueDeploy } from "./deploy-queue";
import { isPanelClosing } from "./project-lock";
import { startCiWait } from "./ci-gate";
import { githubTokenForProject } from "./github-accounts";
import { BuildLogFile } from "./build-logs";
import { projectEvents } from "./events";

/**
 * The one way in for an automatic deploy: a push delivered by the webhook,
 * or a new commit the poller found.
 *
 * In order: the watched folders (lib/watch-paths.ts) — a push that touches
 * none of them is a `skipped` row and nothing else, without waiting for any
 * CI; then the CI, when the project waits for it (services/ci-gate.ts); then
 * the deploy queue. With nothing turned on, this is exactly the
 * `enqueueDeploy` both callers used to make, with the same answer.
 */

export interface AutoDeployRequest {
  project: ProjectsTable;
  trigger: "webhook" | "poll";
  /** The commit the push or the branch is at; null when the delivery did not say. */
  commitSha: string | null;
  commitMessage: string | null;
  /**
   * The push as GitHub delivered it: its commits list the files they
   * changed, which spares a call to GitHub. Absent for the poller.
   */
  push?: unknown;
}

export type AutoDeployResult =
  | { status: "started"; deploymentId: string }
  | { status: "queued" }
  /** A row waiting for the CI of the commit. */
  | { status: "waiting"; deploymentId: string }
  /** A row saying the push touched no watched folder. */
  | { status: "skipped"; deploymentId: string; reason: string }
  | { status: "not-found" }
  | { status: "unavailable" };

export async function autoDeploy(request: AutoDeployRequest): Promise<AutoDeployResult> {
  const { project, trigger, commitMessage } = request;
  const commitSha = request.commitSha?.toLowerCase() ?? null;

  // A project in the trash takes no push: its callers skip it already, and
  // the queue would refuse it anyway. Not even a skipped row is written.
  if (project.trashed_at) return { status: "not-found" };

  // --- the watched folders -------------------------------------------------------------
  let preface: string[] = [];
  const { rules } = compileWatch(parseContractJson(project.builder_config).repo.watch);
  if (rules.length > 0 && commitSha && isCommitSha(commitSha)) {
    const verdict = await watchedVerdict(project, commitSha, rules, request.push);
    preface = verdict.log;
    if (!verdict.decision.deploy) {
      if (isPanelClosing()) return { status: "unavailable" };
      const deploymentId = await recordSkippedPush(project, trigger, commitSha, commitMessage, verdict);
      return { status: "skipped", deploymentId, reason: verdict.decision.reason };
    }
  }

  // --- the CI ---------------------------------------------------------------------------
  // Waiting needs a commit to ask about: a delivery without one deploys the
  // branch as it always did.
  const ci = parseCiSettings(project.ci_settings);
  if (ci.enabled && commitSha && isCommitSha(commitSha)) {
    if (isPanelClosing()) return { status: "unavailable" };
    const deploymentId = await startCiWait({ project, trigger, commitSha, commitMessage, timeoutMin: ci.timeoutMin, preface });
    return { status: "waiting", deploymentId };
  }

  // --- the queue ------------------------------------------------------------------------
  const result = await enqueueDeploy(project.id, {
    mode: "deploy",
    trigger,
    commitSha: request.commitSha,
    commitMessage,
    ...(preface.length > 0 ? { preface } : {}),
  });
  if (result.status === "started" && result.deploymentId) return { status: "started", deploymentId: result.deploymentId };
  if (result.status === "not-found") return { status: "not-found" };
  if (result.status === "unavailable") return { status: "unavailable" };
  return { status: "queued" };
}

interface Verdict {
  decision: PathDecision;
  /** For the row's log: the rules, the commit, the files and where they came from. */
  log: string[];
}

/**
 * Which files the push changed since the version online, and whether one is
 * watched. The push's own list when it says everything (webhook, starting
 * from the version online, not forced); GitHub's comparison otherwise, and
 * always for the poller. Not known — no version online, an error — deploys.
 */
async function watchedVerdict(project: ProjectsTable, sha: string, rules: WatchRule[], push: unknown): Promise<Verdict> {
  const online = await onlineCommit(project.id);
  let changed: ChangedFiles;
  let source: string | null = null;
  if (!online) {
    changed = { unknown: "nessuna versione online da confrontare" };
  } else {
    const fromPush = push === undefined ? null : filesFromPush(push, online);
    if (fromPush && "files" in fromPush) {
      changed = fromPush;
      source = "dal webhook";
    } else {
      changed = await compareWithGithub(project, online, sha, { anyStatus: false });
      if ("files" in changed) source = "dal confronto su GitHub";
    }
  }
  const decision = decideByPaths(rules, changed);
  return { decision, log: pathLogLines({ rules, commit: sha, decision, source }) };
}

/** The commit of the version online: the `running` row is the one that answers. */
async function onlineCommit(projectId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("deployments")
    .select("commit_sha")
    .where("project_id", "=", projectId)
    .where("status", "=", "running")
    .where("commit_sha", "is not", null)
    .orderBy("started_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const sha = row?.commit_sha?.toLowerCase() ?? null;
  return sha && isCommitSha(sha) ? sha : null;
}

/**
 * The files between two commits, from GitHub's compare API: with the
 * project's token, or with none for a public repository. One commit per page,
 * because only the files are wanted — GitHub lists them all on the first.
 */
export async function compareWithGithub(
  project: Pick<ProjectsTable, "source_url" | "github_account_id">,
  base: string,
  head: string,
  opts: { anyStatus: boolean }
): Promise<ChangedFiles> {
  const slug = parseRepoSlug(project.source_url);
  if (!slug) return { unknown: "il repository non è su GitHub" };
  if (!isCommitSha(base) || !isCommitSha(head)) return { unknown: "commit non validi" };
  const token = (await githubTokenForProject(project)) ?? "";
  try {
    const res = await githubRequest(`/repos/${slug.full}/compare/${base}...${head}?per_page=1`, token, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { unknown: `GitHub ha risposto ${res.status} al confronto` };
    return filesFromCompare(await res.json(), opts);
  } catch {
    return { unknown: "GitHub non ha risposto al confronto" };
  }
}

/**
 * A push that touched no watched folder: a `skipped` row with the reason and
 * a log that says why, and nothing else — no notification, it is the rule
 * doing its job. Not in the activity log either, like every automatic decision.
 */
async function recordSkippedPush(
  project: ProjectsTable,
  trigger: "webhook" | "poll",
  commitSha: string,
  commitMessage: string | null,
  verdict: Verdict
): Promise<string> {
  const db = await getDb();
  const id = generateId();
  const now = nowIso();
  await db
    .insertInto("deployments")
    .values({
      id,
      project_id: project.id,
      trigger_type: trigger,
      commit_sha: commitSha,
      commit_message: commitMessage,
      status: "skipped",
      started_at: now,
      finished_at: now,
      error_message: verdict.decision.reason,
      start_cmd: null,
      artifact_dir: null,
    })
    .execute();
  const file = new BuildLogFile(id);
  for (const line of [...verdict.log, `=== Saltato: ${verdict.decision.reason} ===`]) file.append(line);
  file.flush();
  projectEvents.emit(project.id, { type: "deploy:status", deploymentId: id, status: "skipped", message: verdict.decision.reason });
  return id;
}
