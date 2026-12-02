import type { NextRequest } from "next/server";
import { HDR_INTERNAL_READ, isInternalReadMark } from "@/lib/api-tokens";
import { audit } from "@/lib/audit";
import { isClusterSession, type SessionInfo } from "@/lib/auth";
import { HDR_VIA_TOKEN, readViaToken } from "@/lib/via-token";
import { actorLabel } from "./actor-label";

/**
 * `project.env.reveal`: a project's variables read in clear with an API token.
 *
 * A browser reading them leaves no trace, as it never did: the values stay on
 * a screen. A token is a script, an assistant or `runpanel env pull`, and the
 * values leave with it — to another computer, a CI log, a file. So whoever
 * manages the project can see that they left, when and through which token.
 *
 * Here or through another panel: a call forwarded for a token arrives signed
 * for its user, like a browser's, and names the token in a header only a
 * member of the cluster can deliver (lib/via-token.ts).
 *
 * Not a read the MCP server makes for itself and keeps inside the panel —
 * `set_project_env` merging a change into the values it writes back — which
 * it marks so (`HDR_INTERNAL_READ`, lib/api-tokens.ts), and which it does not
 * name to another server.
 */

/** The token that read, as the activity log names it, or null when it was not one. */
async function tokenReader(session: SessionInfo, request: NextRequest): Promise<string | null> {
  if (session.apiToken) {
    if (isInternalReadMark(request.headers.get("authorization"), request.headers.get(HDR_INTERNAL_READ))) return null;
    return (await actorLabel(session)) ?? "Token";
  }
  if (!isClusterSession(session.sessionId)) return null;
  const forwarded = readViaToken(request.headers.get(HDR_VIA_TOKEN));
  return forwarded ? `${forwarded}, da un altro server del cluster` : null;
}

/** Record values handed out in clear, when a token is who got them. `what` says which list. */
export async function auditEnvReveal(session: SessionInfo, request: NextRequest, projectId: string, what: string): Promise<void> {
  const reader = await tokenReader(session, request);
  if (!reader) return;
  await audit({
    userId: session.user.id,
    category: "security",
    action: "project.env.reveal",
    scope: "project",
    scopeId: projectId,
    detail: `${what}: ${reader}`,
    request,
  });
}
