import fs from "fs";
import path from "path";
import { getDb } from "@/lib/db";
import { sleepDecision } from "@/lib/sleep";
import { accessLogFileName } from "@/services/proxy/render";
import { projectHasRunningTask } from "@/services/tasks/runner";
import { trafficLogsDir } from "@/services/traffic/settings";
import { loadFiles } from "@/services/traffic/store";
import { putToSleep, readConnectionTables, sleepFacts, sleepMemory } from "./index";
import { loadSleepRow, loadWakeTargets } from "./store";

/**
 * The sweep that puts apps to sleep: once a minute, every app that is on and
 * running is asked `sleepDecision`, and the ones nobody has used for their
 * minutes are stopped (`putToSleep`). Nothing here wakes anything: a request
 * does (`app/api/webhooks/wake/route.ts`).
 *
 * Started from `instrumentation.ts` beside the previews' sweep, behind the
 * schedulers' flag. A round that throws is logged and the next starts over.
 */

const TICK_MS = 60_000;

const globalRef = globalThis as typeof globalThis & { __runpanelSleepSweep?: NodeJS.Timeout; __runpanelSleepSweeping?: boolean };

/**
 * Lines nginx wrote after the reader's last look: a visit the decision has
 * not seen yet. The reader looks every few seconds; one round of the sweep
 * waiting for it costs a minute, putting a visited app to sleep costs a wake.
 */
async function unreadLines(projectId: string): Promise<boolean> {
  const db = await getDb();
  const dir = trafficLogsDir();
  for (const file of await loadFiles(db, projectId)) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(path.join(dir, accessLogFileName(file.hostname)));
    } catch {
      continue;
    }
    if (file.readAt === null || stat.mtimeMs > file.readAt) return true;
  }
  return false;
}

/** One round. Exported so a suite or a tick can drive it by hand; answers how many apps fell asleep. */
export async function sweepSleep(now = Date.now()): Promise<number> {
  const memory = sleepMemory();
  const targets = [...(await loadWakeTargets()).values()].filter((target) => target.settings.enabled);
  if (targets.length === 0) {
    memory.runningSince.clear();
    return 0;
  }
  const db = await getDb();
  const projects = await db
    .selectFrom("projects")
    .select(["id", "slug", "status", "port", "live_port", "access_mode", "access_allow", "access_port"])
    .where(
      "id",
      "in",
      targets.map((target) => target.projectId)
    )
    // A project in the trash is stopped already, and never put to sleep.
    .where("trashed_at", "is", null)
    // Nor one moving to another server: the move stops and starts it.
    .where("move_id", "is", null)
    .execute();
  const running = projects.filter((project) => project.status === "running");

  // A start the sweep learns of by looking — at boot, after a crash Docker
  // brought back — counts as use from the moment it is first seen.
  const seen = new Set(running.map((project) => project.id));
  for (const id of [...memory.runningSince.keys()]) if (!seen.has(id)) memory.runningSince.delete(id);
  for (const project of running) if (!memory.runningSince.has(project.id)) memory.runningSince.set(project.id, now);
  if (running.length === 0) return 0;

  const tables = readConnectionTables();
  const settingsOf = new Map(targets.map((target) => [target.projectId, target.settings]));
  let slept = 0;
  for (const project of running) {
    const settings = settingsOf.get(project.id);
    if (!settings) continue;
    const row = await loadSleepRow(project.id);
    const facts = await sleepFacts(project, settings, {
      now,
      tables,
      taskRunning: projectHasRunningTask(project.id),
      lastWakeAt: row?.last_wake_at ?? null,
    });
    if (!sleepDecision(facts).sleep) continue;
    if (await unreadLines(project.id)) continue;
    const result = await putToSleep(project.id, "sweep");
    if (result.ok) slept++;
  }
  return slept;
}

async function tick(): Promise<void> {
  if (globalRef.__runpanelSleepSweeping) return;
  globalRef.__runpanelSleepSweeping = true;
  try {
    await sweepSleep();
  } catch (err) {
    console.error("[sleep] Sweep failed:", err instanceof Error ? err.message : err);
  } finally {
    globalRef.__runpanelSleepSweeping = false;
  }
}

/** Once a minute, behind the schedulers' flag like the other timers (instrumentation.ts). */
export function startSleepSweeper(): void {
  if (globalRef.__runpanelSleepSweep) return;
  globalRef.__runpanelSleepSweep = setInterval(() => void tick(), TICK_MS);
  globalRef.__runpanelSleepSweep.unref?.();
}
