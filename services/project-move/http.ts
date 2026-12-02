import { NextResponse } from "next/server";
import { isClusterSession } from "@/lib/auth";
import type { AuthContext } from "@/lib/auth-guard";
import { PeerHostError } from "../backup/peer-host";
import { MoveError } from "./source";
import { TargetError } from "./remote";
import { MoveRefusal, type MoveCaller } from "./target";

/**
 * What the routes of a move share: who may call the receiving side, and
 * how every refusal reads.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * The receiving side answers only another panel of the cluster calling for
 * the account that started the move — never a browser, a token or MCP
 * here, which would have no package to send and no archive to follow.
 */
export function moveCaller(ctx: AuthContext): MoveCaller | NextResponse {
  const sessionId = ctx.session.sessionId;
  if (!isClusterSession(sessionId)) {
    return NextResponse.json({ error: "Solo un altro server del cluster può farlo, per conto di un account" }, { status: 403, headers: NO_STORE });
  }
  return { memberId: sessionId.slice("cluster:".length), userId: ctx.session.user.id, principal: ctx.principal };
}

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Any error of a move, as the answer a page or the other server reads. */
export function refusal(err: unknown): NextResponse {
  if (err instanceof MoveRefusal || err instanceof MoveError) {
    return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
  }
  if (err instanceof TargetError) {
    return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.transient ? 502 : 409);
  }
  if (err instanceof PeerHostError) {
    return json({ error: err.message, code: err.code, ...err.details }, err.status);
  }
  console.error("[move]", err instanceof Error ? err.message : err);
  return json({ error: err instanceof Error ? err.message : "Errore imprevisto" }, 500);
}
