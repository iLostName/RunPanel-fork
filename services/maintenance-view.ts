import { getDb } from "@/lib/db";
import { panelBaseUrl } from "@/lib/panel-url";
import { statusPagePath } from "@/lib/status-page";
import type { MaintenanceDesign } from "@/lib/maintenance-page";
import { applyProxy, canApply, proxyProbe, type ApplyResult } from "@/services/proxy";
import { MAINTENANCE_PATH } from "@/services/proxy/render";
import { readStatusPageConfig } from "@/services/status-page/store";
import { loadMaintenance, type MaintenanceState, type PlannedState } from "./maintenance";

/**
 * The maintenance section as the settings page reads it: the page, the
 * planned maintenance, and what the owner needs to know to trust them — on
 * which names nginx serves the page, whether nginx is there at all, and the
 * secret links.
 *
 * Apart from `services/maintenance.ts` because it asks the proxy, which
 * itself reads the pages from there.
 */

export interface MaintenanceHost {
  hostname: string;
  url: string;
  /** False when the last apply left the name out: it serves nothing, the page included. */
  served: boolean;
  /** The secret link, while a planned maintenance is on and the account may see it. */
  bypassUrl: string | null;
}

export interface MaintenanceView {
  design: MaintenanceDesign;
  planned: PlannedState;
  hosts: MaintenanceHost[];
  /** Whether nginx takes configurations here; `detail` says why not. */
  proxy: { ready: boolean; detail: string };
  /** The public status page, when it lists this project: a ready-made link for the page's buttons. */
  statusPageUrl: string | null;
  /** The design and the secret link (`settings`). */
  canEdit: boolean;
  /** Start and end a planned maintenance (`control`), and see its link. */
  canOperate: boolean;
  /** What nginx said, after a change that had to reach it. */
  applied?: ApplyResult | null;
}

async function statusPageUrlFor(projectId: string, request?: Request): Promise<string | null> {
  try {
    const config = await readStatusPageConfig();
    if (!config?.enabled || !config.projects.some((entry) => entry.server === null && entry.projectId === projectId)) return null;
    const base = await panelBaseUrl(request);
    return base ? `${base.origin}${statusPagePath(config.slug)}` : null;
  } catch {
    return null;
  }
}

export async function maintenanceView(
  projectId: string,
  access: { canEdit: boolean; canOperate: boolean },
  request?: Request,
  state?: MaintenanceState
): Promise<MaintenanceView> {
  const db = await getDb();
  const [current, rows, found, statusPageUrl] = await Promise.all([
    state ? Promise.resolve(state) : loadMaintenance(projectId),
    db
      .selectFrom("project_hosts")
      .select(["hostname", "status", "apply_error"])
      .where("project_id", "=", projectId)
      // A www twin only sends its visitors on: the page is on the name it sends them to.
      .where("redirect_to", "is", null)
      .orderBy("hostname", "asc")
      .execute(),
    proxyProbe(),
    statusPageUrlFor(projectId, request),
  ]);
  const showLink = access.canOperate && current.planned.on && current.bypassToken !== null;
  return {
    design: current.design,
    planned: current.planned,
    hosts: rows.map((row) => {
      const url = `${row.status === "active" ? "https" : "http"}://${row.hostname}`;
      return {
        hostname: row.hostname,
        url,
        served: row.apply_error === null,
        bypassUrl: showLink ? `${url}${MAINTENANCE_PATH}/${current.bypassToken}` : null,
      };
    }),
    proxy: { ready: canApply(found), detail: found.detail },
    statusPageUrl,
    canEdit: access.canEdit,
    canOperate: access.canOperate,
  };
}

/**
 * After a change the visitors must see: nginx gets it now, and the answer
 * says whether it took. Nothing to do for a project without names, or where
 * nginx is not set up — the page waits in the store for both.
 */
export async function applyMaintenance(projectId: string): Promise<ApplyResult | null> {
  const db = await getDb();
  const named = await db.selectFrom("project_hosts").select("id").where("project_id", "=", projectId).executeTakeFirst();
  if (!named) return null;
  if (!canApply(await proxyProbe())) return null;
  return applyProxy();
}
