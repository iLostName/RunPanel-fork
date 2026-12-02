import { NextRequest } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { historyDetailResponse } from "@/services/env-history";

type Params = { params: Promise<{ projectId: string; versionId: string }> };

/** One version of "Variabili delle anteprime": the same rules as one of the project's own. */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId, versionId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;
  return historyDetailResponse({ scope: "previews", projectId }, versionId, request, satisfies(denied.access, PROJECT_ACTIONS["env.reveal"]));
}
