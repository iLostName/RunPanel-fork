import { isDenied, requireUser } from "@/lib/auth-guard";
import { json, perServer } from "@/services/cluster/aggregate";
import { fanOut } from "@/services/cluster/fanout";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";

/**
 * `GET /api/heartbeats` of every server, one entry per server, like the
 * Monitor's: a check lives on the server that made it and its address points
 * there, and each server has its own projects to attach one to and its own
 * public address. Every server applies the account's own access to its rows.
 */
export async function GET() {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;
  return json({ servers: perServer(await fanOut<HeartbeatsResponse>("/api/heartbeats", { userId: denied.session.user.id })) });
}
