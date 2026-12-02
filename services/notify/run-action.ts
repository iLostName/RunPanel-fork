import { audit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { ACTION_RATE } from "@/lib/notify-actions";
import { consumeRateLimit } from "@/lib/rate-limit";
import { ciAction } from "@/services/ci-gate";
import { controlProject, projectPermission, requestDeploy, type ActionOutcome, type Actor } from "@/services/project-actions";
import { claimAction, recordActionResult, releaseAction, stateOf, type ActionRecord } from "./actions";

/**
 * What pressing a button on a notification does, wherever it was pressed: a
 * push (`app/api/notifications/actions/[token]`) or Telegram
 * (services/telegram-bot/). The operations are the panel's own
 * (services/project-actions.ts), with the presser's permissions, recorded in
 * the activity log with where they came from.
 */

/** What pressing a button started. */
export type RunResult =
  | { ok: true; kind: "restart"; name: string; done: Promise<ActionOutcome> }
  | { ok: true; kind: "deploy"; name: string; deploymentId: string | null; status: string }
  | { ok: false; status: number; error: string };

const refusal = (status: number, error: string): RunResult => ({ ok: false, status, error });

/** The operation was refused before it did anything: the button, and the one it confirmed, work again. */
async function giveBack(record: ActionRecord): Promise<void> {
  await releaseAction(record.id);
  if (record.parent_id) await releaseAction(record.parent_id);
}

/**
 * Press a button, as `actor`. In order: still good, theirs, allowed — with
 * the permission the operation needs, checked now and not when the button was
 * made — within the limit of actions per person, and taken: then it runs.
 *
 * A button that is refused stays as it was, for someone who may use it. One
 * whose operation is refused before doing anything — a deploy while the panel
 * is shutting down — is given back. A restart answers at once with the
 * promise of its outcome, which is also written on the row.
 */
export async function runAction(record: ActionRecord, actor: Actor, now = Date.now()): Promise<RunResult> {
  const state = stateOf(record, now);
  if (state === "used") return refusal(410, "Questo bottone è già stato usato");
  if (state === "expired") return refusal(410, "Questo bottone è scaduto");
  if (record.user_id && record.user_id !== actor.userId) return refusal(403, "Questo bottone non è tuo");
  if (!record.project_id) return refusal(404, "Progetto non trovato");
  const projectId = record.project_id;

  const denied = await projectPermission(actor.principal, projectId, record.kind === "restart" ? "control" : "deploy");
  if (denied) return refusal(denied.status, String(denied.body.error));

  const limit = await consumeRateLimit(`notify-action:${actor.userId}`, ACTION_RATE.max, ACTION_RATE.windowMs);
  if (!limit.allowed) return refusal(429, `Troppe azioni in poco tempo: riprova tra ${limit.retryAfter} secondi.`);

  if (!(await claimAction(record.id, actor.userId))) {
    return refusal(410, stateOf({ ...record, used_at: null }) === "expired" ? "Questo bottone è scaduto" : "Questo bottone è già stato usato");
  }
  // A confirmation takes the button it confirms with it: two people answering
  // «Sì» to the same rollback run it once.
  if (record.parent_id && !(await claimAction(record.parent_id, actor.userId))) {
    return refusal(410, "Qualcun altro l'ha già fatto da questo avviso");
  }

  const db = await getDb();
  const project = await db.selectFrom("projects").select(["id", "name"]).where("id", "=", projectId).executeTakeFirst();
  const name = project?.name ?? "il progetto";

  switch (record.kind) {
    case "restart": {
      const done = controlProject(projectId, "restart", actor).then(
        async (result) => {
          await recordActionResult(record.id, result.status < 400 ? "ok" : "failed");
          return result;
        },
        async (err: unknown): Promise<ActionOutcome> => {
          await recordActionResult(record.id, "failed");
          return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
        }
      );
      return { ok: true, kind: "restart", name, done };
    }

    case "rollback":
    case "deploy": {
      const result = await requestDeploy(projectId, record.kind === "rollback" ? { commitSha: record.commit_sha } : {}, actor);
      if (result.status >= 400) {
        await giveBack(record);
        return refusal(result.status, String(result.body.error ?? "Deploy non avviato"));
      }
      return {
        ok: true,
        kind: "deploy",
        name,
        deploymentId: typeof result.body.deploymentId === "string" ? result.body.deploymentId : null,
        status: String(result.body.status ?? "pending"),
      };
    }

    case "ci-deploy": {
      const row = record.deployment_id
        ? await db.selectFrom("deployments").selectAll().where("id", "=", record.deployment_id).executeTakeFirst()
        : undefined;
      if (!row || row.project_id !== projectId) {
        await giveBack(record);
        return refusal(404, "Deploy non trovato");
      }
      const result = await ciAction(row, "deploy-now");
      if (!result.ok) {
        await giveBack(record);
        return refusal(result.status, result.error);
      }
      await audit({
        userId: actor.userId,
        category: "deploy",
        action: "project.deploy.ci-now",
        scope: "project",
        scopeId: projectId,
        detail: `${row.commit_sha?.slice(0, 7) ?? "Deploy"} ${actor.via}`,
      });
      return { ok: true, kind: "deploy", name, deploymentId: result.deploymentId, status: result.status };
    }

    default:
      return refusal(404, "Azione non trovata");
  }
}
