/**
 * The tunnel of the app's errors: what the SDK of Sentry in the browser posts
 * to `/_runpanel/errors` on the app's own name, with `tunnel` set, and nginx
 * hands to the panel on this machine (`errorsTunnelLocation` in
 * services/proxy/render.ts). The page posts to its own origin, so no CORS,
 * fewer ad-blockers, and the panel may stay private.
 *
 * The envelope names its project in its first line, the DSN with its key:
 * that is the credential, checked as for the SDKs' own address
 * (`services/errors/ingest.ts`), with the same limits and the same answers.
 */
import { NextRequest } from "next/server";
import { receive } from "@/services/errors/ingest";

export async function POST(request: NextRequest) {
  return receive(request, { dsnId: null, kind: "tunnel" });
}
