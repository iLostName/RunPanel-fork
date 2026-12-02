import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { hasPermission } from "@/lib/authz";
import { PROBE_BYTES } from "@/lib/project-move";
import { readBodyCapped } from "@/lib/read-body";
import { json, moveCaller } from "@/services/project-move/http";

/**
 * One piece of the size an archive travels in, read and thrown away: how the
 * server a project leaves measures the line to this one, for the time the
 * site will stay in maintenance.
 */
export async function POST(request: NextRequest) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  if (!hasPermission(caller.principal, "projects.create")) return json({ error: "Su questo server non hai il permesso «Creare progetti»" }, 403);
  const body = await readBodyCapped(request, PROBE_BYTES);
  if (!body) return json({ error: "Pezzo troppo grande" }, 413);
  return json({ received: body.length });
}
