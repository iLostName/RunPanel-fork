/**
 * Where the SDKs of Sentry post an app's errors: `/api/ingest/api/<dsnId>/envelope/`,
 * the address they make out of a DSN that names the panel
 * (`https://<key>@<panel>/api/ingest/<dsnId>`). Always with the trailing
 * slash: `proxy.ts` leaves this prefix alone, so no redirect gets in the way
 * of an SDK that would not follow one.
 *
 * Public, like the GitHub webhook: no session and no cookie, outside the
 * proxy. The key is the credential and it can only add errors to its own
 * project; everything else — the checks, the limits, the cleaning — is
 * `services/errors/ingest.ts`. Machine-facing answers, in English.
 */
import { NextRequest } from "next/server";
import { preflight, receive } from "@/services/errors/ingest";

type Params = { params: Promise<{ dsnId: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { dsnId } = await params;
  return receive(request, { dsnId, kind: "envelope" });
}

export async function OPTIONS(request: NextRequest, { params }: Params) {
  const { dsnId } = await params;
  return preflight(request, dsnId);
}
