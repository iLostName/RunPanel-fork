import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { readBodyCapped } from "@/lib/read-body";
import { getMember } from "@/services/cluster/state";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { createIncoming } from "@/services/project-move/target";

/**
 * A project arriving from another server of the cluster: its package,
 * sealed with the cluster's secret and the move's id (lib/move-seal.ts),
 * becomes the project here with the same id — its variables and their
 * history, its databases empty and started, its names not served yet, its
 * tasks off. Nothing else starts until the move finishes. Asked again after
 * a lost answer, it answers the same.
 *
 * `projects.create` here, `manage` on the project through the replicated
 * grants, and the host permission when its code or a new domain needs it.
 */
export async function POST(request: NextRequest) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  // The package carries the variables' history: a few megabytes at most.
  const raw = await readBodyCapped(request, 9 * 1024 * 1024);
  if (!raw) return json({ error: "Pacchetto troppo grande" }, 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return json({ error: "Richiesta non valida" }, 400);
  }
  try {
    const member = await getMember(caller.memberId);
    const created = await createIncoming(caller, {
      moveId: body.moveId,
      protocol: body.protocol,
      sealed: body.sealed,
      encoding: body.encoding,
      memberName: member?.name ?? "un altro server",
    });
    return json(created, created.created ? 201 : 200);
  } catch (err) {
    return refusal(err);
  }
}
