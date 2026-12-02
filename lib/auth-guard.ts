import { headers } from "next/headers";
import { NextResponse } from "next/server";

import { getSession, type SessionInfo } from "./auth";
import { verifySignedHeaders } from "./cluster-auth";
import type { ClusterMembersTable } from "./db/schema";
import {
  PROJECT_ACTIONS,
  SERVICE_ACTIONS,
  allowedWhileMoving,
  folderAccess,
  hasPermission,
  projectAccess,
  satisfies,
  serviceAccess,
  type Access,
  type GlobalPermission,
  type Principal,
  type ProjectAction,
  type ServiceAction,
} from "./authz";
import { loadPrincipal, projectRef, serviceRef } from "./principal";
import { IN_TRASH_CODE, guardStatus, inTrashMessage, type TrashKind } from "./trash";
import { MOVING_CODE, MOVING_MESSAGE } from "./project-move";

/**
 * The guards every route handler starts with.
 *
 * Each returns either the response to send back (401, 403, 404) or the context
 * the handler needs. There is deliberately no "just signed in" guard besides
 * `requireUser`, and `authz-coverage-unit` fails the build of any handler that
 * calls none of these: a route has to say what it protects.
 *
 *   401  no valid session
 *   403  signed in, but the action or the panel-wide permission is not theirs —
 *        or the migrated owner has not set an email yet
 *   404  the project or service does not exist OR is invisible to them: a
 *        user must not learn that a project they were not given exists
 *   410  it is in the trash (lib/trash.ts), `code: "in_trash"`, to whoever can
 *        see it, for every action but the trash's own: nothing runs, deploys
 *        or changes on it while it waits
 *   409  a move to another server holds it (lib/project-move.ts), `code:
 *        "moving"`, for every action but reading it and the move's own
 */

export interface AuthContext {
  session: SessionInfo;
  principal: Principal;
}

export function isDenied(value: unknown): value is NextResponse {
  return value instanceof NextResponse;
}

const unauthorized = () => NextResponse.json({ error: "Non autorizzato" }, { status: 401 });
const forbidden = (error = "Non hai il permesso per questa operazione") => NextResponse.json({ error }, { status: 403 });
const notFound = (what: string) => NextResponse.json({ error: `${what} non trovato` }, { status: 404 });
/**
 * A project held by a move to another server (lib/project-move.ts): read as
 * before, nothing else but the move's own routes until it is over. After the
 * permission, so whoever may not do it hears that first.
 */
const moving = () => NextResponse.json({ error: MOVING_MESSAGE, code: MOVING_CODE }, { status: 409, headers: { "Cache-Control": "no-store" } });

export async function requireUser(opts: { allowMissingEmail?: boolean } = {}): Promise<NextResponse | AuthContext> {
  const session = await getSession();
  if (!session) return unauthorized();
  if (!session.user.email && !opts.allowMissingEmail) {
    return NextResponse.json(
      { error: "Imposta la tua email per continuare", code: "email_required" },
      { status: 403 }
    );
  }
  return { session, principal: await loadPrincipal(session.user) };
}

export async function requireOwner(): Promise<NextResponse | AuthContext> {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  return ctx.principal.isOwner ? ctx : forbidden("Solo il proprietario può farlo");
}

export async function requirePermission(permission: GlobalPermission): Promise<NextResponse | AuthContext> {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  return hasPermission(ctx.principal, permission) ? ctx : forbidden();
}

export async function requireProject(
  projectId: string,
  action: ProjectAction
): Promise<NextResponse | (AuthContext & { access: Access })> {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const ref = await projectRef(projectId);
  if (!ref) return notFound("Progetto");
  const access = projectAccess(ctx.principal, ref);
  const status = guardStatus({
    visible: access.level !== null,
    trashed: ref.trashed === true,
    trashAction: action === "trash",
    allowed: satisfies(access, PROJECT_ACTIONS[action]),
  });
  if (status === 404) return notFound("Progetto");
  if (status === 410) return inTrash("project", projectId, access);
  if (status === 403) return forbidden();
  if (ref.moving && !allowedWhileMoving(action)) return moving();
  return { ...ctx, access };
}

export async function requireService(
  serviceId: string,
  action: ServiceAction
): Promise<NextResponse | (AuthContext & { access: Access })> {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const ref = await serviceRef(serviceId);
  if (!ref) return notFound("Database");
  const access = serviceAccess(ctx.principal, ref);
  const status = guardStatus({
    visible: access.level !== null,
    trashed: ref.trashed === true,
    trashAction: action === "trash",
    allowed: satisfies(access, SERVICE_ACTIONS[action]),
  });
  if (status === 404) return notFound("Database");
  if (status === 410) return inTrash("service", serviceId, access);
  if (status === 403) return forbidden();
  // A database moves with its project: read as before, nothing else meanwhile.
  if (ref.project?.moving && SERVICE_ACTIONS[action].level !== "read") return moving();
  return { ...ctx, access };
}

/**
 * The 410 of something in the trash, to whoever can see it: where it is and
 * until when, so a page opened from an old link can offer «Ripristina».
 */
async function inTrash(kind: TrashKind, id: string, access: Access): Promise<NextResponse> {
  const { trashNotice } = await import("@/services/trash/views");
  const notice = await trashNotice(kind, id);
  return NextResponse.json(
    {
      error: inTrashMessage(kind, notice?.name ?? null),
      code: IN_TRASH_CODE,
      trash: notice ? { ...notice, canRestore: satisfies(access, (kind === "project" ? PROJECT_ACTIONS : SERVICE_ACTIONS).trash) } : null,
    },
    // Never kept by a browser: «Gone» is cacheable by default, and a page
    // asking again right after its restore must not get the old answer.
    { status: 410, headers: { "Cache-Control": "no-store" } }
  );
}

export interface MemberContext {
  member: ClusterMembersTable;
  /** The user the calling panel acts for, when it does. */
  userId: string | null;
}

/**
 * For the few endpoints another member of the cluster calls directly — ping,
 * directory exchange, leave — which carry a signature and no cookie. `role`
 * narrows them to panels: a managed node is never allowed to push a directory.
 *
 * A signature naming a user is a request forwarded for that user, and
 * `/api/nodes/<id>/...` forwards any path. Accepted here, any account could have
 * pushed a directory making itself owner on another server: these endpoints
 * answer to the panel itself, which never signs them with a user.
 */
export async function requireMember(opts: { role?: "panel" } = {}): Promise<NextResponse | MemberContext> {
  const requestHeaders = await headers();
  const caller = await verifySignedHeaders((name) => requestHeaders.get(name));
  if (!caller) return unauthorized();
  if (caller.userId) return forbidden();
  if (opts.role && caller.member.role !== opts.role) return forbidden("Solo un pannello può farlo");
  return caller;
}

/** For folders: renaming or deleting one needs `manage` on it (or on everything). */
export async function requireFolder(folderId: string): Promise<NextResponse | AuthContext> {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const access = folderAccess(ctx.principal, folderId);
  if (access.level === null) return notFound("Cartella");
  return access.level === "manage" ? ctx : forbidden();
}
