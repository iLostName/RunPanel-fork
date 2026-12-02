import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { getDb } from "@/lib/db";
import { errorsOwner, eventPayload } from "@/services/errors/view";

type Params = { params: Promise<{ projectId: string; issueId: string; eventId: string }> };

/**
 * One event kept of an error, as JSON — the one «Scarica JSON» saves. It is
 * the event as stored: cleaned before it was written (lib/error-scrub.ts),
 * never what the SDK sent. `eventId` is the panel's id of the event or the
 * SDK's `event_id`.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId, issueId, eventId } = await params;
  const denied = await requireProject(projectId, "logs");
  if (isDenied(denied)) return denied;
  const db = await getDb();
  const project = await db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", projectId).executeTakeFirst();
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const payload = await eventPayload(errorsOwner(project), issueId, eventId);
  if (payload === null) return NextResponse.json({ error: "Evento non trovato" }, { status: 404 });
  return new NextResponse(payload, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
