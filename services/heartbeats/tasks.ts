import { getDb, nowIso, rowCount } from "@/lib/db";
import { taskNotice } from "@/lib/heartbeat-rules";
import { notify } from "@/services/notify";

/**
 * «Avvisami anche se non parte», for a project's scheduled tasks: the
 * scheduler and the runner call these when they record a scheduled
 * occurrence that did not start, and when one starts. The task's own
 * `missed_notified_at` is the state — set by the «giù», cleared by the
 * «di nuovo regolare» — claimed with a conditional write, so two callers can
 * never announce the same skip twice.
 *
 * Never throws: a notification is never a reason for a tick to fail.
 */

async function projectName(projectId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.selectFrom("projects").select("name").where("id", "=", projectId).executeTakeFirst();
  return row?.name ?? null;
}

/** A scheduled occurrence that did not start, with the scheduler's reason. */
export async function taskSkipped(taskId: string, reason: string): Promise<void> {
  try {
    const db = await getDb();
    const task = await db
      .selectFrom("project_tasks")
      .select(["id", "name", "project_id", "watch_missed", "missed_notified_at"])
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task) return;
    if (taskNotice({ watchMissed: task.watch_missed === 1, missedNotified: task.missed_notified_at !== null }, "skipped") !== "down") return;
    const claimed = await db
      .updateTable("project_tasks")
      .set({ missed_notified_at: nowIso() })
      .where("id", "=", task.id)
      .where("missed_notified_at", "is", null)
      .executeTakeFirst();
    if (rowCount(claimed) !== 1) return;
    void notify({
      key: "heartbeat.down",
      up: false,
      name: task.name,
      project: await projectName(task.project_id),
      cause: "skipped",
      reason,
      lastPingAt: null,
      durationMs: null,
      projectId: task.project_id,
      taskId: task.id,
    });
  } catch (err) {
    console.error("[heartbeat] Avviso di un'attività non partita non inviato:", err instanceof Error ? err.message : err);
  }
}

/** A scheduled occurrence that started: the way back, when a skip was announced. */
export async function taskStarted(taskId: string): Promise<void> {
  try {
    const db = await getDb();
    const task = await db
      .selectFrom("project_tasks")
      .select(["id", "name", "project_id", "watch_missed", "missed_notified_at"])
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task || !task.missed_notified_at) return;
    if (taskNotice({ watchMissed: task.watch_missed === 1, missedNotified: true }, "started") !== "up") return;
    const since = Date.parse(task.missed_notified_at);
    const claimed = await db
      .updateTable("project_tasks")
      .set({ missed_notified_at: null })
      .where("id", "=", task.id)
      .where("missed_notified_at", "=", task.missed_notified_at)
      .executeTakeFirst();
    if (rowCount(claimed) !== 1) return;
    void notify({
      key: "heartbeat.down",
      up: true,
      name: task.name,
      project: await projectName(task.project_id),
      cause: null,
      lastPingAt: null,
      durationMs: Number.isFinite(since) ? Math.max(0, Date.now() - since) : null,
      projectId: task.project_id,
      taskId: task.id,
    });
  } catch (err) {
    console.error("[heartbeat] Avviso di un'attività ripartita non inviato:", err instanceof Error ? err.message : err);
  }
}
