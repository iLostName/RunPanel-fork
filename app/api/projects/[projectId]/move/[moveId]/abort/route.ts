import { NextRequest } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { json, refusal } from "@/services/project-move/http";
import { abortMove } from "@/services/project-move/source";
import { getMove } from "@/services/project-move/store";

type Params = { params: Promise<{ projectId: string; moveId: string }> };

/**
 * «Annulla e riaccendi»: until the DNS has changed. The other server
 * deletes what it made (or, once it served the names, stops its copy and puts
 * it in its trash); this one takes the maintenance away, puts its settings
 * back and starts the app again. In the background: 202, then GET says how it
 * went.
 *
 * On the server a project arrives at, «Annulla l'arrivo»: the way out when
 * the server it leaves is gone for good. What arrived goes — into this
 * server's trash if it already served the names — and the move over there,
 * if it is still alive, stops at its next step and puts its project back.
 */
export async function POST(_request: NextRequest, { params }: Params) {
  const { projectId, moveId } = await params;
  const denied = await requireProject(projectId, "move");
  if (isDenied(denied)) return denied;
  const move = await getMove(moveId);
  if (!move || move.project_id !== projectId) return json({ error: "Trasloco non trovato" }, 404);
  try {
    await abortMove(move, denied.session.user.id, denied.principal);
    return json({ ok: true, id: move.id }, 202);
  } catch (err) {
    return refusal(err);
  }
}
