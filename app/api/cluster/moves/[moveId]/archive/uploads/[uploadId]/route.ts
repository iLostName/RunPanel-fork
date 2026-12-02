import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { PEER_CHUNK_BYTES, PEER_TOKEN_HEADER } from "@/lib/backup-peer";
import { HDR_BODY, sha256Hex } from "@/lib/cluster-sign";
import { readBodyCapped } from "@/lib/read-body";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { archiveArrived, archiveHost, receivingMove } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string; uploadId: string }> };

/**
 * One piece of the move's archive, at `?offset=`. Signed like every call
 * between the servers, under the 10 MB the proxy checks; the hash is
 * compared here again, and the token names the reservation.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId, uploadId } = await params;
  const offset = Number(request.nextUrl.searchParams.get("offset"));
  if (!Number.isSafeInteger(offset) || offset < 0) return json({ error: "Posizione non valida", code: "INVALID" }, 400);
  const chunk = await readBodyCapped(request, PEER_CHUNK_BYTES);
  if (!chunk) return json({ error: "Pezzo troppo grande", code: "TOO_LARGE" }, 413);
  if (sha256Hex(chunk) !== request.headers.get(HDR_BODY)) return json({ error: "Firma non valida" }, 401);
  try {
    await receivingMove(moveId, caller);
    return json(await archiveHost(moveId).writeChunk(caller.memberId, uploadId, request.headers.get(PEER_TOKEN_HEADER), offset, chunk));
  } catch (err) {
    return refusal(err);
  }
}

/** Every piece is in: size and sha256 compared with the reservation, then the archive is the move's. */
export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId, uploadId } = await params;
  try {
    const move = await receivingMove(moveId, caller);
    const done = await archiveHost(moveId).complete(caller.memberId, uploadId, request.headers.get(PEER_TOKEN_HEADER));
    await archiveArrived(move, done);
    return json(done, 201);
  } catch (err) {
    return refusal(err);
  }
}

/** The sender gave up: its pieces go now. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId, uploadId } = await params;
  try {
    await receivingMove(moveId, caller);
    await archiveHost(moveId).abort(caller.memberId, uploadId, request.headers.get(PEER_TOKEN_HEADER));
    return json({ ok: true });
  } catch (err) {
    return refusal(err);
  }
}
