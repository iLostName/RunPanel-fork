import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { expectedForProject } from "@/services/env-check";

type Params = { params: Promise<{ projectId: string }> };

/**
 * «Variabili mancanti»: the names the code expects — the repository's
 * `.env.example` in the version online, and the deploy contract's
 * `variables` — against what the app will receive at its next deploy or
 * restart (services/env-check.ts).
 *
 * Names, states and where each received one comes from: never a value, of a
 * variable or of the example file. Anyone who may read the project's
 * variables may read this. Never cached, like the variables.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;

  const report = await expectedForProject(projectId);
  if (!report) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
}
