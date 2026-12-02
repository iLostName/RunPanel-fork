import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { incomingMove, serveIncoming } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/**
 * nginx serves the project's names here, certificates as soon as they can be
 * had. Answers with each name's check token and this server's addresses: the
 * server the project leaves asks this nginx for every name before it moves a
 * record.
 */
export async function POST(_request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  try {
    return json(await serveIncoming(await incomingMove(moveId, caller)));
  } catch (err) {
    return refusal(err);
  }
}
