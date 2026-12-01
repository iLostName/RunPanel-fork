import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireMember } from "@/lib/auth-guard";
import { githubAccountSetSchema } from "@/lib/cluster-schema";
import { applyGithubAccountSet } from "@/services/cluster/github-accounts";

/**
 * Another member sends its copy of the connected GitHub accounts; ours is
 * merged with it and the result is sent back, so one round trip converges both
 * sides, as with `/api/cluster/folders/sync`.
 */
export async function POST(request: NextRequest) {
  const denied = await requireMember();
  if (isDenied(denied)) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = githubAccountSetSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Account GitHub non validi", details: parsed.error.issues }, { status: 400 });
  }
  return NextResponse.json(await applyGithubAccountSet(parsed.data), { headers: { "Cache-Control": "no-store" } });
}
