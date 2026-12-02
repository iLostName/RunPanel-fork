import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { readBodyCapped } from "@/lib/read-body";
import { getMember } from "@/services/cluster/state";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { archiveHost, receivingMove } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/**
 * Room for the move's archive: its name, size and sha256. The same protocol
 * as the backups another server keeps here (services/backup/peer-host.ts),
 * in the move's own folder, outside their limits: only the disk's reserve.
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
    return json({ error: "Richiesta non valida", code: "INVALID" }, 400);
  }
  try {
    await receivingMove(moveId, caller);
    const member = await getMember(caller.memberId);
    const reservation = await archiveHost(moveId).reserve(
      { id: caller.memberId, name: member?.name ?? caller.memberId, url: member?.url ?? null },
      { fileName: body.fileName, bytes: body.bytes, sha256: body.sha256 }
    );
    return json(reservation, 201);
  } catch (err) {
    return refusal(err);
  }
}
