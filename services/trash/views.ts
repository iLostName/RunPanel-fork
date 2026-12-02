import { PROJECT_ACTIONS, SERVICE_ACTIONS, projectAccess, satisfies, serviceAccess, type Principal } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { environmentKindOf } from "@/lib/environments";
import { projectRef, serviceRef } from "@/lib/principal";
import { serviceDisplayName } from "@/lib/service-name";
import type { TrashKind } from "@/lib/trash";
import { keptOf } from "./size";
import * as store from "./store";
import type { KeptParts, TrashItem } from "./store";

/**
 * What the API says about the trash: an entry as the page shows it, who may
 * act on it, and the notice a link to something in the trash opens on.
 *
 * Who may: whoever manages what it holds — the permissions are the project's
 * or the database's, which stay with its row until the purge. A row already
 * gone (a purge cut short) is the owner's alone.
 */

export interface TrashNotice {
  id: string;
  kind: TrashKind;
  name: string;
  state: string;
  trashedAt: string;
  purgeAfter: string;
}

/** The entry holding a project or a database, for the 410 of a link to it. */
export async function trashNotice(kind: TrashKind, id: string): Promise<TrashNotice | null> {
  const item = await store.itemHolding(kind, id);
  if (!item) return null;
  return {
    id: item.id,
    kind: item.kind === "service" ? "service" : "project",
    name: item.name,
    state: item.state,
    trashedAt: item.trashed_at,
    purgeAfter: item.purge_after,
  };
}

export interface TrashItemView extends TrashNotice {
  refId: string;
  reason: string;
  movedTo: string | null;
  /** A database: whether its volume goes too at the purge. */
  deleteData: boolean;
  trashedBy: string | null;
  /** The room it takes, null until measured. */
  bytes: number | null;
  /** What is kept part by part, for expert mode; null until measured. */
  kept: KeptParts | null;
  /** What the last restore could not put back. */
  outcome: string[];
  error: string | null;
  members: {
    projects: { id: string; name: string; environment: string | null }[];
    services: { id: string; name: string; type: string }[];
  };
}

/** Whether this account may restore it and delete it for good. */
export async function canManageItem(principal: Principal, item: Pick<TrashItem, "kind" | "ref_id">): Promise<boolean> {
  if (principal.isOwner) return true;
  if (item.kind === "service") {
    const ref = await serviceRef(item.ref_id);
    return ref !== null && satisfies(serviceAccess(principal, ref), SERVICE_ACTIONS.trash);
  }
  const ref = await projectRef(item.ref_id);
  return ref !== null && satisfies(projectAccess(principal, ref), PROJECT_ACTIONS.trash);
}

export async function itemViews(items: readonly TrashItem[]): Promise<TrashItemView[]> {
  if (items.length === 0) return [];
  const db = await getDb();
  const projectIds = [...new Set(items.flatMap((item) => store.membersOf(item).projects))];
  const serviceIds = [...new Set(items.flatMap((item) => store.membersOf(item).services))];
  const userIds = [...new Set(items.map((item) => item.trashed_by).filter((id): id is string => id !== null))];
  const [projects, services, users] = await Promise.all([
    projectIds.length > 0
      ? db.selectFrom("projects").select(["id", "name", "environment", "environment_of"]).where("id", "in", projectIds).execute()
      : [],
    serviceIds.length > 0
      ? db.selectFrom("services").select(["id", "name", "display_name", "type"]).where("id", "in", serviceIds).execute()
      : [],
    userIds.length > 0 ? db.selectFrom("users").select(["id", "email"]).where("id", "in", userIds).execute() : [],
  ]);
  const projectById = new Map(projects.map((row) => [row.id, row]));
  const serviceById = new Map(services.map((row) => [row.id, row]));
  const emailById = new Map(users.map((row) => [row.id, row.email]));

  return items.map((item) => {
    const members = store.membersOf(item);
    return {
      id: item.id,
      kind: item.kind === "service" ? "service" : "project",
      name: item.name,
      state: item.state,
      trashedAt: item.trashed_at,
      purgeAfter: item.purge_after,
      refId: item.ref_id,
      reason: item.reason,
      movedTo: item.moved_to,
      deleteData: item.delete_data === 1,
      trashedBy: item.trashed_by ? (emailById.get(item.trashed_by) ?? null) : null,
      bytes: item.bytes,
      kept: keptOf(item),
      outcome: store.outcomeOf(item),
      error: item.error,
      members: {
        projects: members.projects
          .map((id) => projectById.get(id))
          .filter((row) => row !== undefined)
          .map((row) => ({ id: row.id, name: row.name, environment: row.environment_of ? environmentKindOf(row) : null })),
        services: members.services
          .map((id) => serviceById.get(id))
          .filter((row) => row !== undefined)
          .map((row) => ({ id: row.id, name: serviceDisplayName(row), type: row.type })),
      },
    };
  });
}

/** The entries this account manages, newest first. */
export async function visibleItems(principal: Principal, opts: { withRestored?: boolean } = {}): Promise<TrashItem[]> {
  const items = await store.listItems(opts);
  const out: TrashItem[] = [];
  for (const item of items) if (await canManageItem(principal, item)) out.push(item);
  return out;
}
