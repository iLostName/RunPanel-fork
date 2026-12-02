import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser, type AuthContext } from "@/lib/auth-guard";
import { viaTokenHeaders } from "@/lib/via-token";
import { actorLabel } from "@/services/actor-label";
import { forwardToMember } from "@/services/cluster/forward";
import { checkPath } from "@/services/mcp/panel-api";

/**
 * Another server of the cluster, for an API token: what `/api/nodes/<id>/…` is
 * for a page. `runpanel --server` comes through here.
 *
 * `/api/nodes/` stays out of `proxy.ts`, so a token is never a session there.
 * This path is inside it instead: the proxy checks the token and refuses a
 * read-only one every write on the method, as on any route, before the call
 * goes anywhere. The member then applies its own copy of the user's grants,
 * exactly as for the browser and for an MCP tool with `server`.
 *
 * It reaches what the MCP already reaches, and no further: the paths the MCP
 * refuses are refused here (`checkPath`), this one included. Bodies stop at
 * 10 MB, because past that Next cuts the copy the proxy reads without a word
 * (next.config.ts): a 413 instead of half a body.
 */

type Params = { params: Promise<{ memberId: string; path: string[] }> };

/** Next's 10 MB, less one byte: a body of exactly that size may already be a cut one. */
const MAX_BODY_BYTES = 10 * 1024 * 1024 - 1;

export async function GET(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return relay(denied, request, await params);
}

export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return relay(denied, request, await params);
}

export async function PUT(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return relay(denied, request, await params);
}

export async function PATCH(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return relay(denied, request, await params);
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return relay(denied, request, await params);
}

async function relay(ctx: AuthContext, request: NextRequest, { memberId, path }: { memberId: string; path: string[] }) {
  // Each part as Next decoded it: a slash or a dot part hidden behind %2F or
  // %2E would be one segment here and could read differently over there.
  if (path.some((segment) => segment === "" || segment === "." || segment === ".." || /[\\/]/.test(segment))) {
    return NextResponse.json({ error: "Percorso non valido" }, { status: 400 });
  }
  return forwardToMember(ctx, request, memberId, path, {
    maxBodyBytes: MAX_BODY_BYTES,
    refusePath: checkPath,
    // The member records values it hands to a token (services/env-reveal.ts).
    headers: ctx.session.apiToken ? viaTokenHeaders(await actorLabel(ctx.session)) : undefined,
    watch: { userId: ctx.session.user.id, sessionId: ctx.session.sessionId },
  });
}
