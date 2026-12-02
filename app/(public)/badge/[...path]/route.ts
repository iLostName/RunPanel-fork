import { NextRequest } from "next/server";
import { trustedClientIp } from "@/lib/client-ip";
import { admitMiss, badgeResponse, localBadge, missResponse, remoteBadge } from "@/services/badges/serve";

/**
 * A project's README badge: `/badge/<secret>/deploy.svg` or `uptime.svg`, and
 * `/badge/<server>/<secret>/<file>` for a project of another server of the
 * cluster, which this panel asks on the reader's behalf — so a server that
 * only runs projects never has to be reachable from outside.
 *
 * Public by design, like the status page, and outside `app/api`: no session,
 * no cookie, nothing written. The secret in the path is the credential, 128
 * random bits, and it can do one thing: show the badges its project switched
 * on. Every other address gets one grey 404, byte for byte, whatever made it
 * one (`services/badges/serve.ts`) — and so does an address of a reader who
 * asked, this minute, for more answers than the cache had, counted in memory.
 *
 * One catch-all rather than a route per shape: the app router refuses two
 * different names for the first segment of `/badge`.
 */

type Params = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, { params }: Params) {
  const { path } = await params;
  const ifNoneMatch = request.headers.get("if-none-match");
  const now = Date.now();
  const ip = trustedClientIp(request);
  // Asked only when the cache does not have the answer.
  const admit = () => admitMiss(ip, now);
  if (path.length === 2) return badgeResponse(await localBadge(path[0], path[1], now, admit), ifNoneMatch);
  if (path.length === 3) return badgeResponse(await remoteBadge(path[0], path[1], path[2], now, admit), ifNoneMatch);
  return missResponse();
}
