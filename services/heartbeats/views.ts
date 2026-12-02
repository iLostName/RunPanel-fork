import { getDb } from "@/lib/db";
import { HDR_MEMBER } from "@/lib/cluster-sign";
import { getEnv } from "@/lib/env";
import { panelBaseUrl } from "@/lib/panel-url";
import type { HeartbeatChecksTable } from "@/lib/db/schema";
import { panelTimeZone } from "@/services/tasks/store";
import { HeartbeatAccess, taskWatches, type TaskWatchView } from "./access";
import { heartbeatView, type HeartbeatView } from "./store";
import { heartbeatWatching } from "./watch";

/** What `GET /api/heartbeats` answers. */
export interface HeartbeatsResponse {
  checks: HeartbeatView[];
  /** The projects' scheduled tasks, read-only: «Attività dei progetti». */
  tasks: TaskWatchView[];
  /** The projects this account may attach a check to. */
  projects: { id: string; name: string }[];
  /** A check with no project is the owner's alone. */
  canCreateUnlinked: boolean;
  panelTimeZone: string;
  /**
   * Where a check's `path` is called: `origin` as the panel knows itself (the
   * public address, or the request's), whether a machine elsewhere can reach
   * it, and the loopback address for a cron on this same server.
   */
  address: { origin: string | null; reachable: boolean; local: string };
  /** False when this server does not watch (RUNPANEL_DISABLE_SCHEDULERS): nothing goes down by itself. */
  watching: boolean;
}

/**
 * The port the panel listens on, for the loopback address: what Next records
 * once it listens beats `PORT` (`panelListenPort` in services/proxy says why).
 */
function listenPort(): number {
  const origin = process.env.__NEXT_PRIVATE_ORIGIN;
  if (origin && URL.canParse(origin)) {
    const url = new URL(origin);
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  return getEnv().port;
}

export async function addressFor(request: Request): Promise<HeartbeatsResponse["address"]> {
  // Through another panel of the cluster the request's own host is this
  // server as that panel reaches it: only a configured address is honest then.
  const base = await panelBaseUrl(request.headers.get(HDR_MEMBER) ? undefined : request);
  return { origin: base?.origin ?? null, reachable: base?.reachable ?? false, local: `http://127.0.0.1:${listenPort()}` };
}

/**
 * The names of the checks' projects. A project in the trash keeps its checks
 * alive — the cron runs outside the panel — and its name says where it is.
 */
export async function projectNames(ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const db = await getDb();
  const rows = await db.selectFrom("projects").select(["id", "name", "trashed_at"]).where("id", "in", [...new Set(ids)]).execute();
  return new Map(rows.map((row) => [row.id, row.trashed_at ? `${row.name} (nel cestino)` : row.name]));
}

export async function viewFor(row: HeartbeatChecksTable, access: HeartbeatAccess): Promise<HeartbeatView> {
  const names = await projectNames(row.project_id ? [row.project_id] : []);
  return heartbeatView(row, {
    projectName: row.project_id ? (names.get(row.project_id) ?? null) : null,
    canManage: access.manages(row.project_id),
  });
}

/** The page's list, or one project's part of it. */
export async function heartbeatsList(access: HeartbeatAccess, request: Request, projectId?: string): Promise<HeartbeatsResponse> {
  const db = await getDb();
  let query = db.selectFrom("heartbeat_checks").selectAll().orderBy("name");
  if (projectId) query = query.where("project_id", "=", projectId);
  const rows = (await query.execute()).filter((row) => access.sees(row));

  const manageable = access.manageableProjectIds();
  const names = await projectNames([...rows.flatMap((row) => (row.project_id ? [row.project_id] : [])), ...manageable]);
  const now = Date.now();

  return {
    checks: rows.map((row) =>
      heartbeatView(row, {
        projectName: row.project_id ? (names.get(row.project_id) ?? null) : null,
        canManage: access.manages(row.project_id),
        now,
      })
    ),
    tasks: await taskWatches(access, projectId),
    projects: manageable
      .filter((id) => !projectId || id === projectId)
      .flatMap((id) => (names.has(id) ? [{ id, name: names.get(id) as string }] : []))
      .sort((a, b) => a.name.localeCompare(b.name)),
    canCreateUnlinked: access.principal.isOwner && !projectId,
    panelTimeZone: await panelTimeZone(),
    address: await addressFor(request),
    watching: heartbeatWatching(),
  };
}
