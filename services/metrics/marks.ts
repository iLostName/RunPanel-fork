import { getDb } from "@/lib/db";
import type { Principal } from "@/lib/authz";
import { isVisible, visibleProjectIds } from "@/lib/principal";
import { KEPT_ONLINE_NOTE, ROLLBACK_NOTE } from "@/lib/deploy-explain";
import { MARK_EVENTS, deployMark, eventMark, selectMarks, type ChartMark } from "@/lib/chart-marks";

/**
 * The deploys, crashes and scheduled restarts drawn over a chart, read for
 * one period (`lib/chart-marks.ts` decides how each looks).
 *
 * A project's chart has the project's own; the host's has those of every
 * project the account can see, so the Monitor never shows a deploy of a
 * project its reader was not given. Nothing is written and nothing is kept:
 * the deployments table and the notification centre already hold it all —
 * deploys for 90 days, notifications for 30.
 *
 * Whether a failed deploy left the previous version online is a phrase at the
 * end of its error, looked for by the database rather than by shipping every
 * error message here: a build's can be a page of stderr.
 */
export async function chartMarks(
  scope: "host" | "project",
  id: string,
  from: number,
  to: number,
  principal: Principal
): Promise<{ marks: ChartMark[]; omitted: number }> {
  const db = await getDb();
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();

  // A deploy's line stands at its end, or at its start while it has none:
  // either inside the period puts it on the chart. On the project's own
  // index, (project_id, started_at), for a project.
  let deploys = db
    .selectFrom("deployments")
    .innerJoin("projects", "projects.id", "deployments.project_id")
    .select((eb) => [
      "deployments.id",
      "deployments.project_id",
      "projects.name as project_name",
      "deployments.status",
      "deployments.trigger_type",
      "deployments.commit_sha",
      "deployments.started_at",
      "deployments.finished_at",
      eb.case().when("deployments.error_message", "like", `%${ROLLBACK_NOTE}%`).then(eb.lit(1)).else(eb.lit(0)).end().as("rolled_back"),
      eb.case().when("deployments.error_message", "like", `%${KEPT_ONLINE_NOTE}%`).then(eb.lit(1)).else(eb.lit(0)).end().as("kept_online"),
    ])
    .where((eb) => eb.or([eb("deployments.started_at", ">=", fromIso), eb("deployments.finished_at", ">=", fromIso)]))
    .where("deployments.started_at", "<=", toIso);
  if (scope === "project") deploys = deploys.where("deployments.project_id", "=", id);

  let events = db
    .selectFrom("notifications")
    .innerJoin("projects", "projects.id", "notifications.scope_id")
    .select([
      "notifications.event",
      "notifications.level",
      "notifications.scope_id",
      "projects.name as project_name",
      "notifications.created_at",
      "notifications.repeats",
    ])
    .where("notifications.scope", "=", "project")
    .where("notifications.event", "in", [...MARK_EVENTS])
    .where("notifications.created_at", ">=", fromIso)
    .where("notifications.created_at", "<=", toIso);
  if (scope === "project") events = events.where("notifications.scope_id", "=", id);

  const [deployRows, eventRows] = await Promise.all([deploys.execute(), events.execute()]);
  const visible = scope === "host" ? await visibleProjectIds(principal) : "all";

  const marks: ChartMark[] = [];
  for (const row of deployRows) {
    if (!isVisible(visible, row.project_id)) continue;
    const mark = deployMark({
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      status: row.status,
      triggerType: row.trigger_type,
      commitSha: row.commit_sha,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      rolledBack: Number(row.rolled_back) === 1,
      keptOnline: Number(row.kept_online) === 1,
    });
    if (mark) marks.push(mark);
  }
  for (const row of eventRows) {
    if (!row.scope_id || !isVisible(visible, row.scope_id)) continue;
    const mark = eventMark({
      event: row.event,
      level: row.level,
      projectId: row.scope_id,
      projectName: row.project_name,
      createdAt: row.created_at,
      repeats: row.repeats,
    });
    if (mark) marks.push(mark);
  }
  return selectMarks(marks, from, to);
}
