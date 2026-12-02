import { NextResponse } from "next/server";
import { PROJECT_ACTIONS, hasPermission, projectAccess, satisfies, type Principal, type ProjectRef } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { projectRefs } from "@/lib/principal";
import type { HeartbeatChecksTable } from "@/lib/db/schema";
import { capitalize } from "@/lib/schedule";
import { taskState, type HeartbeatState } from "@/lib/heartbeat-rules";
import { scheduleWords as taskScheduleWords } from "@/services/tasks/store";

/**
 * Who may do what with a check of the cron jobs.
 *
 *  - see it: the Monitor's holders see every check, as the Monitor shows
 *    every process; anyone else the checks of the projects they can see;
 *  - manage it — edit, pause, renew its address, delete, and so read the
 *    address at all: whoever manages its project, and for a check of its own
 *    the owner;
 *  - read what its pings carried: whoever may read its project's logs, and
 *    for a check of its own the owner.
 *
 * A check that cannot be seen is the same 404 as one that does not exist.
 */
export class HeartbeatAccess {
  readonly principal: Principal;
  private readonly refs: Map<string, ProjectRef>;

  constructor(principal: Principal, refs: Map<string, ProjectRef>) {
    this.principal = principal;
    this.refs = refs;
  }

  static async load(principal: Principal): Promise<HeartbeatAccess> {
    return new HeartbeatAccess(principal, await projectRefs());
  }

  private project(projectId: string | null, action: keyof typeof PROJECT_ACTIONS): boolean {
    if (!projectId) return false;
    const ref = this.refs.get(projectId);
    return Boolean(ref) && satisfies(projectAccess(this.principal, ref as ProjectRef), PROJECT_ACTIONS[action]);
  }

  /** The projects themselves: what a list of all of them is filtered by. */
  seesProject(projectId: string): boolean {
    if (!this.refs.has(projectId)) return false;
    return this.principal.isOwner || hasPermission(this.principal, "monitor") || this.project(projectId, "view");
  }

  sees(check: Pick<HeartbeatChecksTable, "project_id">): boolean {
    if (this.principal.isOwner || hasPermission(this.principal, "monitor")) return true;
    return this.project(check.project_id, "view");
  }

  /** Attach a check to this project, or to none (`null`): the owner's alone. */
  manages(projectId: string | null): boolean {
    if (this.principal.isOwner) return true;
    return this.project(projectId, "settings");
  }

  /** Whether a project of that id is there to attach a check to. */
  projectExists(projectId: string): boolean {
    return this.refs.has(projectId);
  }

  readsBodies(check: Pick<HeartbeatChecksTable, "project_id">): boolean {
    if (this.principal.isOwner) return true;
    return this.project(check.project_id, "logs");
  }

  /** The projects a check may be attached to by this account, for the editor. */
  manageableProjectIds(): string[] {
    return [...this.refs.keys()].filter((id) => this.manages(id));
  }
}

export const notFound = () => NextResponse.json({ error: "Controllo non trovato" }, { status: 404 });

// --- The scheduled tasks of the projects, in the same list ------------------------------------------

export interface TaskWatchView {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  /** In words: "Ogni giorno alle 03:00". */
  schedule: string;
  state: HeartbeatState;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  nextRunAt: string | null;
  watchMissed: boolean;
}

/**
 * Every scheduled task of the projects this account sees, read-only: their
 * state comes from their own runs, so they need nothing stored here. A task
 * run only on request has no schedule to watch and is left out.
 */
export async function taskWatches(access: HeartbeatAccess, projectId?: string): Promise<TaskWatchView[]> {
  const db = await getDb();
  let query = db
    .selectFrom("project_tasks")
    .innerJoin("projects", "projects.id", "project_tasks.project_id")
    .leftJoin("project_task_runs", "project_task_runs.id", "project_tasks.last_run_id")
    .select([
      "project_tasks.id",
      "project_tasks.name",
      "project_tasks.project_id",
      "projects.name as project_name",
      "project_tasks.cron",
      "project_tasks.enabled",
      "project_tasks.next_run_at",
      "project_tasks.watch_missed",
      "project_task_runs.status as run_status",
      "project_task_runs.trigger as run_trigger",
      "project_task_runs.started_at as run_started_at",
      "project_task_runs.finished_at as run_finished_at",
    ])
    .where("project_tasks.cron", "!=", "")
    .orderBy("projects.name")
    .orderBy("project_tasks.created_at");
  if (projectId) query = query.where("project_tasks.project_id", "=", projectId);
  const rows = await query.execute();

  return rows
    .filter((row) => access.seesProject(row.project_id))
    .map((row) => ({
      id: row.id,
      name: row.name,
      projectId: row.project_id,
      projectName: row.project_name,
      schedule: capitalize(taskScheduleWords(row.cron)),
      state: taskState({
        enabled: row.enabled === 1,
        lastRun: row.run_status ? { status: row.run_status, trigger: row.run_trigger ?? "schedule" } : null,
      }),
      lastRunAt: row.run_finished_at ?? row.run_started_at ?? null,
      lastRunStatus: row.run_status ?? null,
      nextRunAt: row.enabled === 1 ? row.next_run_at : null,
      watchMissed: row.watch_missed === 1,
    }));
}
