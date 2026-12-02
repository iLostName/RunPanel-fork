import { getDb } from "./db";
import { getUserAccess } from "./users";
import {
  folderAccess,
  projectAccess,
  serviceAccess,
  type Principal,
  type ProjectRef,
  type ServiceRef,
} from "./authz";
import type { SessionUser } from "./auth";

/**
 * The data side of `lib/authz.ts`: load who is asking, and what a project or
 * service sits under, so the pure functions can decide.
 */

export async function loadPrincipal(user: SessionUser): Promise<Principal> {
  if (user.isOwner) return { userId: user.id, isOwner: true, permissions: new Set(), grants: [] };
  const access = await getUserAccess(user.id);
  return { userId: user.id, isOwner: false, permissions: new Set(access.permissions), grants: access.grants };
}

/**
 * What decides access to one project: its folder, or for an environment its
 * production's id and folder (see `ProjectRef.parentId`). An environment whose
 * production is gone answers for itself, like the ordinary project it now is.
 */
function refOf(
  row: { id: string; folder_id: string | null; environment_of: string | null; trashed_at?: string | null; move_id?: string | null },
  parent: { id: string; folder_id: string | null } | null | undefined
): ProjectRef {
  const trashed = row.trashed_at ? { trashed: true } : {};
  // Only the guard of one project reads it: the lists see a project being moved as they always did.
  const moving = row.move_id ? { moving: true } : {};
  return row.environment_of && parent
    ? { id: row.id, folderId: parent.folder_id, parentId: parent.id, ...trashed, ...moving }
    : { id: row.id, folderId: row.folder_id, ...trashed, ...moving };
}

/**
 * Whether the lists see the trash. They do not, so every list that filters
 * by access loses what is in it by itself (lib/trash.ts); the trash's own
 * pages pass `true` and see it, marked.
 */
export interface RefsOptions {
  trash?: boolean;
}

/** Only what decides access — the folder a project is filed in, or its production's. */
export async function projectRefs(opts: RefsOptions = {}): Promise<Map<string, ProjectRef>> {
  const db = await getDb();
  // Every row, the trash included: an environment's parent may be in it.
  const rows = await db.selectFrom("projects").select(["id", "folder_id", "environment_of", "trashed_at"]).execute();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return new Map(
    rows
      .filter((r) => opts.trash || r.trashed_at === null)
      .map((r) => [r.id, refOf(r, r.environment_of ? byId.get(r.environment_of) : null)])
  );
}

export async function serviceRefs(projects?: Map<string, ProjectRef>, opts: RefsOptions = {}): Promise<Map<string, ServiceRef>> {
  const db = await getDb();
  const byProject = projects ?? (await projectRefs(opts));
  const rows = await db.selectFrom("services").select(["id", "folder_id", "project_id", "trashed_at"]).execute();
  return new Map(
    rows
      .filter((r) => opts.trash || r.trashed_at === null)
      .map((r) => [
        r.id,
        {
          id: r.id,
          folderId: r.folder_id,
          project: r.project_id ? byProject.get(r.project_id) ?? null : null,
          ...(r.trashed_at ? { trashed: true } : {}),
        },
      ])
  );
}

/** One project's ref, the trash included: the guards answer 410 for it, the trash's routes use it. */
export async function projectRef(projectId: string): Promise<ProjectRef | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("projects")
    .leftJoin("projects as parent", "parent.id", "projects.environment_of")
    .select([
      "projects.id",
      "projects.folder_id",
      "projects.environment_of",
      "projects.trashed_at",
      "projects.move_id",
      "parent.id as parent_id",
      "parent.folder_id as parent_folder_id",
    ])
    .where("projects.id", "=", projectId)
    .executeTakeFirst();
  if (!row) return null;
  return refOf(row, row.parent_id ? { id: row.parent_id, folder_id: row.parent_folder_id ?? null } : null);
}

export async function serviceRef(serviceId: string): Promise<ServiceRef | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("services")
    .leftJoin("projects", "projects.id", "services.project_id")
    // A database linked to an environment follows production's grants too.
    .leftJoin("projects as parent", "parent.id", "projects.environment_of")
    .select([
      "services.id",
      "services.folder_id",
      "services.project_id",
      "services.trashed_at",
      "projects.folder_id as project_folder_id",
      "projects.environment_of as project_environment_of",
      "projects.trashed_at as project_trashed_at",
      "projects.move_id as project_move_id",
      "parent.id as parent_id",
      "parent.folder_id as parent_folder_id",
    ])
    .where("services.id", "=", serviceId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    folderId: row.folder_id,
    project: row.project_id
      ? refOf(
          {
            id: row.project_id,
            folder_id: row.project_folder_id ?? null,
            environment_of: row.project_environment_of ?? null,
            trashed_at: row.project_trashed_at ?? null,
            // A database moves with its project: the guard reads it from there.
            move_id: row.project_move_id ?? null,
          },
          row.parent_id ? { id: row.parent_id, folder_id: row.parent_folder_id ?? null } : null
        )
      : null,
    // A database whose project is in the trash is in it too, whichever entry holds it.
    ...(row.trashed_at || row.project_trashed_at ? { trashed: true } : {}),
  };
}

/** Projects this principal can at least read. `"all"` for the owner, whose lists then skip the trash themselves. */
export async function visibleProjectIds(principal: Principal, opts: RefsOptions = {}): Promise<Set<string> | "all"> {
  if (principal.isOwner) return "all";
  const refs = await projectRefs(opts);
  return new Set([...refs.values()].filter((ref) => projectAccess(principal, ref).level !== null).map((ref) => ref.id));
}

export async function visibleServiceIds(principal: Principal, opts: RefsOptions = {}): Promise<Set<string> | "all"> {
  if (principal.isOwner) return "all";
  const refs = await serviceRefs(undefined, opts);
  return new Set([...refs.values()].filter((ref) => serviceAccess(principal, ref).level !== null).map((ref) => ref.id));
}

/**
 * Folders worth showing: one granted directly (or through `all`), or one that
 * holds something visible. An empty folder nobody granted stays hidden — its
 * name alone can say more than the operator meant to share.
 */
export async function visibleFolderIds(principal: Principal): Promise<Set<string> | "all"> {
  if (principal.isOwner) return "all";
  const db = await getDb();
  const folders = await db.selectFrom("folders").select("id").execute();
  const projects = await projectRefs();
  const services = await serviceRefs(projects);
  const visible = new Set<string>();
  for (const f of folders) if (folderAccess(principal, f.id).level !== null) visible.add(f.id);
  for (const ref of projects.values()) {
    if (ref.folderId && projectAccess(principal, ref).level !== null) visible.add(ref.folderId);
  }
  for (const ref of services.values()) {
    if (!ref.project && ref.folderId && serviceAccess(principal, ref).level !== null) visible.add(ref.folderId);
  }
  return visible;
}

export function isVisible(set: Set<string> | "all", id: string): boolean {
  return set === "all" || set.has(id);
}
