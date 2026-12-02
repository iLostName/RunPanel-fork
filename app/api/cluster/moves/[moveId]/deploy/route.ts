import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { readBodyCapped } from "@/lib/read-body";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { incomingMove, startDeploy } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/**
 * The commit that was online over there, built and started here — never
 * waiting for a CI, it was green when it went online. An app that was
 * stopped stays stopped. In the background: 202, then `GET` says how it went.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  const raw = await readBodyCapped(request, 4096);
  let body: Record<string, unknown>;
  try {
    body = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
  } catch {
    return json({ error: "Richiesta non valida" }, 400);
  }
  try {
    const move = await incomingMove(moveId, caller);
    return json({ deploy: await startDeploy(move, { commitSha: body.commitSha, start: body.start }) }, 202);
  } catch (err) {
    return refusal(err);
  }
}
