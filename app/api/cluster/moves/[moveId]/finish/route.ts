import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { finishIncoming, incomingMove } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/**
 * The project is this server's: autostart, auto-deploy, scheduled restart,
 * tasks and a planned maintenance back as they were over there, the GitHub
 * webhook pointed here (or the commits watched, without a public address),
 * the backup policy chosen at the start.
 */
export async function POST(_request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  try {
    return json(await finishIncoming(await incomingMove(moveId, caller), caller));
  } catch (err) {
    return refusal(err);
  }
}
