import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { incomingMove, incomingStatus, undoIncoming } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/** Where the arrival stands: the archive, the restore, the deploy, the names. Never a value. */
export async function GET(_request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  try {
    return json(await incomingStatus(await incomingMove(moveId, caller)));
  } catch (err) {
    return refusal(err);
  }
}

/**
 * The arrival undone: before this server served the names, what it made goes
 * for real (the server the project leaves has all of it); after, the copy
 * stops and goes in this server's trash, with what it received meanwhile.
 */
export async function DELETE(_request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  try {
    const move = await incomingMove(moveId, caller);
    if (move.state === "aborted") return json({ outcome: "none" });
    return json(await undoIncoming(move, caller));
  } catch (err) {
    return refusal(err);
  }
}
