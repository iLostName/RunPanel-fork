import { audit } from "@/lib/audit";
import { PROJECT_ACTIONS, projectAccess, satisfies, type Principal, type ProjectAction } from "@/lib/authz";
import { parseCiSettings } from "@/lib/ci-gate";
import { getDb, nowIso } from "@/lib/db";
import { loadPrincipal, projectRef } from "@/lib/principal";
import { IN_TRASH_CODE, inTrashMessage } from "@/lib/trash";
import { branchHead, startCiWait } from "./ci-gate";
import { cancelDeploy, enqueueDeploy } from "./deploy-queue";
import { processManager } from "./process-manager";
import { busyMessage, isPanelClosing, PANEL_CLOSING_MESSAGE, tryLock } from "./project-lock";
import { DEPLOYING_MESSAGE, restartFromLastDeployment } from "./project-restart";

/**
 * Starting, stopping, restarting and deploying a project: the operations
 * behind `POST /api/projects/{id}/control` and `/deploy`, without the
 * request.
 *
 * The routes check the session, read the body and record the result; what
 * they asked for happens here, and they answer with what comes back, status
 * and body as they always were. Something that acts for a person with no
 * request of theirs — a button on a notification, the Telegram bot, later
 * the command line — passes an `Actor`: the same functions then check that
 * person's permission the way `requireProject` checks a session's, and write
 * the activity log the way `withAudit` does, saying where it came from.
 */

/** What a route would answer: the status and the JSON body. */
export interface ActionOutcome {
  status: number;
  body: Record<string, unknown>;
}

/** Someone acting without a request of theirs. */
export interface Actor {
  userId: string;
  principal: Principal;
  /** Where it came from, for the activity log: «da una notifica push», «da Telegram (@mario)». */
  via: string;
}

const outcome = (status: number, body: Record<string, unknown>): ActionOutcome => ({ status, body });

/** The account as the permission checks need it; null when it is disabled or gone, which acts on nothing. */
export async function actorFor(userId: string, via: string): Promise<Actor | null> {
  const db = await getDb();
  const user = await db.selectFrom("users").select(["id", "email", "is_owner", "disabled"]).where("id", "=", userId).executeTakeFirst();
  if (!user || user.disabled === 1) return null;
  return { userId: user.id, principal: await loadPrincipal({ id: user.id, email: user.email, isOwner: user.is_owner === 1 }), via };
}

/**
 * `requireProject` for a person instead of a session: null when they may, the
 * answer otherwise — 404 for a project that does not exist or that they cannot
 * see, so it says nothing about one they were never given.
 */
export async function projectPermission(principal: Principal, projectId: string, action: ProjectAction): Promise<ActionOutcome | null> {
  const ref = await projectRef(projectId);
  if (!ref) return outcome(404, { error: "Progetto non trovato" });
  const access = projectAccess(principal, ref);
  if (access.level === null) return outcome(404, { error: "Progetto non trovato" });
  // In the trash (`ref.trashed`, lib/trash.ts): a button or the bot acts on it no more than a page does.
  if (ref.trashed && action !== "trash") return outcome(410, { error: inTrashMessage("project", null), code: IN_TRASH_CODE });
  if (!satisfies(access, PROJECT_ACTIONS[action])) return outcome(403, { error: "Non hai il permesso per questa operazione" });
  return null;
}

/** How long a stop waits for a cancelled deploy before answering anyway. */
const CANCEL_WAIT_MS = 15_000;

async function endsWithin(run: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const ended = await Promise.race([run.then(() => true), expired]);
  clearTimeout(timer);
  return ended;
}

const CONTROL_WORDS: Record<"start" | "stop" | "restart", string> = { start: "Avvio", stop: "Stop", restart: "Riavvio" };

/** Start, stop or restart. With an `actor`, their permission is checked first and the log says who and from where. */
export async function controlProject(projectId: string, action: "start" | "stop" | "restart", actor?: Actor): Promise<ActionOutcome> {
  if (actor) {
    const denied = await projectPermission(actor.principal, projectId, "control");
    if (denied) return denied;
  }
  const result = await runControl(projectId, action);
  if (actor && result.status < 400) {
    await audit({
      userId: actor.userId,
      category: "deploy",
      action: "project.control",
      scope: "project",
      scopeId: projectId,
      detail: `${CONTROL_WORDS[action]} ${actor.via}`,
    });
  }
  return result;
}

async function runControl(projectId: string, action: "start" | "stop" | "restart"): Promise<ActionOutcome> {
  const db = await getDb();
  const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();

  if (!project) return outcome(404, { error: "Progetto non trovato" });

  // The deploy owns the process until it finishes: a stop or restart in the
  // middle would race its own stop and start.
  // Stop stays allowed: it is the way out of a deploy that hangs or crash-loops,
  // and it cancels that deploy rather than racing it.
  if (project.status === "deploying" && action !== "stop") return outcome(409, { error: DEPLOYING_MESSAGE });

  const { slug, runtime_type: runtimeType } = project;

  /** Null when the project is taken by something else. */
  const stopApp = async (): Promise<true | null> => {
    const release = tryLock(projectId, "stop");
    if (!release) return null;
    try {
      await processManager.stop(slug, runtimeType);
      await db
        .updateTable("projects")
        // A stop that was asked for: not a crash, so the scheduled restart
        // leaves the project alone — and not its sleep either, so no
        // request wakes it up again.
        .set({ status: "stopped", crashed_at: null, asleep_since: null, updated_at: nowIso() })
        .where("id", "=", projectId)
        .execute();
      return true;
    } finally {
      release();
    }
  };

  try {
    switch (action) {
      case "start":
      case "restart": {
        // Shared with the access change, which needs the same operation. It
        // also replays the deploy contract, which the copy that used to live
        // here did not: restarting a project used to quietly move it off
        // `network: host`, drop its bind mounts and reset its restart policy.
        const result = await restartFromLastDeployment(projectId);
        if ("error" in result) return outcome(400, { error: result.error });
        break;
      }
      case "stop": {
        // The row used to be overwritten while the pipeline kept going, which
        // released the deploy's claim: a second deploy could then run over
        // the same checkout, and the first one still restarted the app.
        const deploy = cancelDeploy(projectId);
        if (deploy && !(await endsWithin(deploy, CANCEL_WAIT_MS))) {
          // Some step is taking its time to notice. The pipeline stops the app
          // on the way out, but only if it notices: past its last checkpoint it
          // finishes as a success with the app up. Stopping again costs nothing
          // and keeps the promise this answer makes.
          void deploy
            .then(stopApp)
            .catch((err) => console.error(`[control] Stop after cancel failed for ${slug}:`, err));
          return outcome(202, { success: true, action, stopping: true });
        }

        if (!(await stopApp())) return outcome(409, { error: busyMessage(projectId) });
        break;
      }
    }

    return outcome(200, { success: true, action });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : `${action} failed`;
    return outcome(500, { error: message });
  }
}

export interface DeployRequest {
  mode?: "deploy" | "rebuild";
  /** Deploy this commit and hold the project at it, until the pin is released. */
  commitSha?: string | null;
  /** «Deploy quando la CI è verde». */
  waitForCi?: boolean;
}

/** A deploy, a re-build, a commit to go back to. With an `actor`, their permission first and the log after. */
export async function requestDeploy(projectId: string, request: DeployRequest, actor?: Actor): Promise<ActionOutcome> {
  if (actor) {
    const denied = await projectPermission(actor.principal, projectId, "deploy");
    if (denied) return denied;
  }
  const result = await runDeployRequest(projectId, request);
  if (actor && result.status < 400) {
    const sha = request.commitSha ? request.commitSha.slice(0, 7) : null;
    await audit({
      userId: actor.userId,
      category: "deploy",
      action: "project.deploy",
      scope: "project",
      scopeId: projectId,
      detail: `${sha ? `Ritorno a ${sha}` : "Deploy"} ${actor.via}`,
    });
  }
  return result;
}

async function runDeployRequest(projectId: string, request: DeployRequest): Promise<ActionOutcome> {
  const mode = request.mode ?? "deploy";
  const commitSha = request.commitSha ?? null;
  const waitForCi = request.waitForCi === true;

  // Refused rather than ignored: a re-build never touches git, so honouring the
  // commit would mean rebuilding whatever is already checked out while the
  // panel reported the commit that was asked for.
  if (mode === "rebuild" && commitSha) {
    return outcome(400, { error: "Il re-build ricostruisce i file già sul disco: per cambiare commit serve un deploy." });
  }
  if (mode === "rebuild" && waitForCi) {
    return outcome(400, { error: "Il re-build non porta online un commit nuovo: non c'è una CI da aspettare." });
  }
  if (waitForCi) {
    const db = await getDb();
    const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
    if (!project) return outcome(404, { error: "Progetto non trovato" });
    if (project.source_type !== "github" || !project.source_url) {
      return outcome(400, { error: "Questo progetto non parte da un repository GitHub: non c'è una CI da aspettare." });
    }
  }

  if (commitSha) {
    const db = await getDb();
    const project = await db
      .selectFrom("projects")
      .select(["id", "source_type", "source_url"])
      .where("id", "=", projectId)
      .executeTakeFirst();

    if (!project) return outcome(404, { error: "Progetto non trovato" });

    if (project.source_type !== "github" || !project.source_url) {
      return outcome(400, { error: "Questo progetto non parte da un repository GitHub: non c'è un commit da scegliere." });
    }

    /*
      Written before the deploy is queued, and the order is load-bearing.

      `claim()` SELECTs the project row and then conditionally UPDATEs it, so the
      row the pipeline receives is the one that existed when the deploy started.
      Pinning afterwards would race the very deploy it is meant to direct.

      It is also what makes the choice outlast this request: from here on every
      deploy of this project rebuilds this commit, and auto-deploy is suspended,
      until the pin is released.
    */
    await db
      .updateTable("projects")
      .set({ pinned_sha: commitSha, pinned_at: nowIso(), updated_at: nowIso() })
      .where("id", "=", projectId)
      .execute();
  }

  /*
    «Deploy quando la CI è verde»: the commit — the one asked for, the one
    the project is held at, or the head of the branch now — waits for its
    checks the way a push does (services/ci-gate.ts), and deploys when they
    pass. Its outcome is announced even though it was asked by hand.
  */
  if (waitForCi) {
    if (isPanelClosing()) return outcome(503, { error: PANEL_CLOSING_MESSAGE });
    const db = await getDb();
    const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
    if (!project) return outcome(404, { error: "Progetto non trovato" });
    let sha = project.pinned_sha;
    if (!sha) {
      const head = await branchHead(project);
      if ("error" in head) return outcome(409, { error: head.error });
      sha = head.sha;
    }
    const deploymentId = await startCiWait({
      project,
      trigger: "manual",
      commitSha: sha,
      commitMessage: null,
      timeoutMin: parseCiSettings(project.ci_settings).timeoutMin,
    });
    return outcome(202, { deploymentId, status: "waiting", mode, message: `Il deploy di ${sha.slice(0, 7)} parte quando la CI è verde` });
  }

  const result = await enqueueDeploy(projectId, {
    mode,
    trigger: "manual",
    // Recorded on the deployment row up front, so the history shows what was
    // asked for even when the checkout never gets as far as reading the commit
    // message. The pipeline overwrites both with the real object once it has it.
    commitSha,
    commitMessage: null,
  });

  if (result.status === "not-found") return outcome(404, { error: "Progetto non trovato" });

  if (result.status === "unavailable") return outcome(503, { error: PANEL_CLOSING_MESSAGE });

  // A request that lands during a deploy is remembered rather than refused, so
  // pressing Deploy twice does not lose the second intent.
  if (result.status === "queued") {
    return outcome(202, { status: "queued", mode, message: "Deploy in corso — questo verrà eseguito subito dopo" });
  }

  return outcome(202, {
    deploymentId: result.deploymentId,
    status: "pending",
    mode,
    message: mode === "rebuild" ? "Re-build started" : "Deployment started",
  });
}
