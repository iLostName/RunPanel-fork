import { NextRequest } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { json, refusal } from "@/services/project-move/http";
import { confirmDns } from "@/services/project-move/source";
import { getMove } from "@/services/project-move/store";

type Params = { params: Promise<{ projectId: string; moveId: string }> };

/**
 * Close the move without waiting for the DNS check: whoever still has the
 * old address sees nothing from this server any more. Asked explicitly.
 */
export async function POST(_request: NextRequest, { params }: Params) {
  const { projectId, moveId } = await params;
  const denied = await requireProject(projectId, "move");
  if (isDenied(denied)) return denied;
  const move = await getMove(moveId);
  if (!move || move.project_id !== projectId) return json({ error: "Trasloco non trovato" }, 404);
  try {
    await confirmDns(move, denied.session.user.id, true);
    return json({ ok: true, id: move.id }, 202);
  } catch (err) {
    return refusal(err);
  }
}
