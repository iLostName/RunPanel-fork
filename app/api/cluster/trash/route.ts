import { isDenied, requireUser } from "@/lib/auth-guard";
import { json, perServer } from "@/services/cluster/aggregate";
import { fanOut } from "@/services/cluster/fanout";

/**
 * `GET /api/trash` of every server, one entry per server, like the Monitor's:
 * each server has its own trash and its own sweep, and each applies the
 * account's access to its entries. A server that does not answer is listed
 * as not reachable; its entries wait there.
 */
export async function GET() {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return json({ servers: perServer(await fanOut<unknown>("/api/trash", { userId: denied.session.user.id })) });
}
