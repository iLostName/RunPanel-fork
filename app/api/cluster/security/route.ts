import { isDenied, requirePermission } from "@/lib/auth-guard";
import { json, perServer } from "@/services/cluster/aggregate";
import { fanOut } from "@/services/cluster/fanout";

/** /api/security of every server: each one checks itself, and answers for its reader. */
export async function GET() {
  const denied = await requirePermission("diagnostics");
  if (isDenied(denied)) return denied;
  const results = await fanOut("/api/security", { userId: denied.session.user.id, timeoutMs: 5_000 });
  return json({ servers: perServer(results) });
}
