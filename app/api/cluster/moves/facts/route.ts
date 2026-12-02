import { NextRequest } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { hasPermission } from "@/lib/authz";
import { readBodyCapped } from "@/lib/read-body";
import { json, moveCaller, refusal } from "@/services/project-move/http";
import { answerFacts } from "@/services/project-move/target";

/**
 * Before a project moves here (services/project-move): what this server has
 * room for and runs, and which of the names, groups, ports and slugs the
 * project needs are free. Asked by name: it tells nothing about projects the
 * account does not see. Signed by the server the project leaves, for the
 * account that wants to move it, with that account's permissions here.
 */
export async function POST(request: NextRequest) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  const caller = moveCaller(denied);
  if (!("memberId" in caller)) return caller;
  if (!hasPermission(caller.principal, "projects.create")) {
    return json({ error: "Su questo server non hai il permesso «Creare progetti»", code: "forbidden" }, 403);
  }
  const raw = await readBodyCapped(request, 64 * 1024);
  let body: Record<string, unknown>;
  try {
    body = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
  } catch {
    return json({ error: "Richiesta non valida" }, 400);
  }
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  try {
    return json(
      await answerFacts(caller.principal, {
        projectId: typeof body.projectId === "string" ? body.projectId : "",
        slug: typeof body.slug === "string" ? body.slug.slice(0, 100) : "",
        hostnames: list(body.hostnames),
        domains: list(body.domains),
        groups: list(body.groups),
      })
    );
  } catch (err) {
    return refusal(err);
  }
}
