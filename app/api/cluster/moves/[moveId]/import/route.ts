import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { readBodyCapped } from "@/lib/read-body";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { incomingMove, startImport } from "@/services/project-move/target";

type Params = { params: Promise<{ moveId: string }> };

/**
 * The archive that arrived, checked whole and restored into the new objects
 * — databases, volumes, code — with the functions of a restore, and no
 * safety copy: what it writes into is new and empty. Its password comes
 * sealed. In the background: 202, then `GET` says how it went.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  const { moveId } = await params;
  const raw = await readBodyCapped(request, 64 * 1024);
  let body: Record<string, unknown>;
  try {
    body = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
  } catch {
    return json({ error: "Richiesta non valida" }, 400);
  }
  try {
    const move = await incomingMove(moveId, caller);
    return json({ import: await startImport(move, caller, body.sealed) }, 202);
  } catch (err) {
    return refusal(err);
  }
}
