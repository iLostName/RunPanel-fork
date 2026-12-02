import { NextRequest } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { historyDetailResponse } from "@/services/env-history";

type Params = { params: Promise<{ groupId: string; versionId: string }> };

/**
 * One version of a group's variables. `?reveal=true` opens the values for
 * whoever may read the group — the permission is what reading a group means,
 * as for `GET /api/env-groups/{id}` — and the answer is never cached.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const denied = await requirePermission("variables");
  if (isDenied(denied)) return denied;
  const { groupId, versionId } = await params;
  return historyDetailResponse({ scope: "group", groupId }, versionId, request, true);
}
