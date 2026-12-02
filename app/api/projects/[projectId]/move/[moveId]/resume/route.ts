import { NextRequest } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { json, refusal } from "@/services/project-move/http";
import { resumeMove } from "@/services/project-move/source";
import { getMove } from "@/services/project-move/store";

type Params = { params: Promise<{ projectId: string; moveId: string }> };

/** «Riprendi»: a move paused by a restart or a failure past the switch goes on from its step. */
export async function POST(_request: NextRequest, { params }: Params) {
  const { projectId, moveId } = await params;
  const denied = await requireProject(projectId, "move");
  if (isDenied(denied)) return denied;
  const move = await getMove(moveId);
  if (!move || move.project_id !== projectId) return json({ error: "Trasloco non trovato" }, 404);
  try {
    await resumeMove(move, denied.session.user.id);
    return json({ ok: true, id: move.id }, 202);
  } catch (err) {
    return refusal(err);
  }
}
