import type { MaintenanceDesign } from "@/lib/maintenance-page";

/** `GET /api/projects/:id/maintenance` — see `services/maintenance-view.ts`. */
export interface MaintenanceView {
  design: MaintenanceDesign;
  planned: { on: boolean; note: string; until: string | null; since: string | null };
  hosts: { hostname: string; url: string; served: boolean; bypassUrl: string | null }[];
  proxy: { ready: boolean; detail: string };
  statusPageUrl: string | null;
  canEdit: boolean;
  canOperate: boolean;
  /** After a change: what nginx said; null when there was nothing to apply it to. */
  applied?: { ok: boolean; message: string } | null;
}
