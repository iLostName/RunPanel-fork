import { NextRequest } from "next/server";
import { isDenied, requireUser, type AuthContext } from "@/lib/auth-guard";
import { refuseCrossOrigin } from "@/lib/request-origin";
import { forwardToMember } from "@/services/cluster/forward";

/**
 * The panel forwards a page's API call to another member of the cluster.
 *
 * `/api/nodes/<id>/projects/x/deploy` becomes `POST <member>/api/projects/x/deploy`,
 * signed with the cluster secret and carrying the signed-in user's id; the
 * member applies its own copy of that user's grants (services/cluster/forward.ts,
 * shared with the forward an API token uses, `/api/cluster/forward/<id>/…`).
 *
 * Outside `proxy.ts`, so it never takes a token. The cap is the upload route's
 * own, which is the largest body any route accepts; everything else is a few
 * kilobytes.
 */

type Params = { params: Promise<{ nodeId: string; path: string[] }> };

const MAX_BODY_BYTES = 110 * 1024 * 1024;

export async function GET(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return forward(denied, request, await params);
}

export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return forward(denied, request, await params);
}

export async function PUT(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return forward(denied, request, await params);
}

export async function PATCH(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return forward(denied, request, await params);
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return forward(denied, request, await params);
}

async function forward(ctx: AuthContext, request: NextRequest, { nodeId, path }: { nodeId: string; path: string[] }) {
  // Kept out of `proxy.ts` because of the upload it may carry, so the
  // cross-origin check the proxy would have made is here.
  const refused = refuseCrossOrigin(request);
  if (refused) return refused;
  return forwardToMember(ctx, request, nodeId, path, { maxBodyBytes: MAX_BODY_BYTES });
}
