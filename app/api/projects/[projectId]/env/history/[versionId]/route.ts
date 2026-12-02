import { NextRequest } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { historyDetailResponse } from "@/services/env-history";

type Params = { params: Promise<{ projectId: string; versionId: string }> };

/**
 * One version of a project's variables: what it changed from the one before
 * it, or with `?against=current` what restoring it would change now. Values
 * masked, as `GET …/env` masks them: `?reveal=true` opens them only for
 * whoever manages the project, and the answer is never cached.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId, versionId } = await params;
  const denied = await requireProject(projectId, "env.read");
  if (isDenied(denied)) return denied;
  return historyDetailResponse({ scope: "project", projectId }, versionId, request, satisfies(denied.access, PROJECT_ACTIONS["env.reveal"]));
}
