import type { ProjectsTable } from "@/lib/db/schema";
import { isCommitSha } from "@/lib/git-ref";
import { parseCiSettings } from "@/lib/ci-gate";
import { enqueueDeploy } from "./deploy-queue";
import { isPanelClosing } from "./project-lock";
import { startCiWait } from "./ci-gate";

/**
 * The one way in for an automatic deploy: a push delivered by the webhook,
 * or a new commit the poller found.
 *
 * In order: the CI, when the project waits for it (services/ci-gate.ts),
 * then the deploy queue. With nothing turned on, this is exactly the
 * `enqueueDeploy` both callers used to make, with the same answer.
 */

export interface AutoDeployRequest {
  project: ProjectsTable;
  trigger: "webhook" | "poll";
  /** The commit the push or the branch is at; null when the delivery did not say. */
  commitSha: string | null;
  commitMessage: string | null;
}

export type AutoDeployResult =
  | { status: "started"; deploymentId: string }
  | { status: "queued" }
  /** A row waiting for the CI of the commit. */
  | { status: "waiting"; deploymentId: string }
  | { status: "not-found" }
  | { status: "unavailable" };

export async function autoDeploy(request: AutoDeployRequest): Promise<AutoDeployResult> {
  const { project, trigger, commitMessage } = request;
  const commitSha = request.commitSha?.toLowerCase() ?? null;

  // Waiting needs a commit to ask about: a delivery without one deploys the
  // branch as it always did.
  const ci = parseCiSettings(project.ci_settings);
  if (ci.enabled && commitSha && isCommitSha(commitSha)) {
    if (isPanelClosing()) return { status: "unavailable" };
    const deploymentId = await startCiWait({ project, trigger, commitSha, commitMessage, timeoutMin: ci.timeoutMin });
    return { status: "waiting", deploymentId };
  }

  const result = await enqueueDeploy(project.id, { mode: "deploy", trigger, commitSha: request.commitSha, commitMessage });
  if (result.status === "started" && result.deploymentId) return { status: "started", deploymentId: result.deploymentId };
  if (result.status === "not-found") return { status: "not-found" };
  if (result.status === "unavailable") return { status: "unavailable" };
  return { status: "queued" };
}
