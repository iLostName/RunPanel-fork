/**
 * The older address of the SDKs of Sentry, `/api/ingest/api/<dsnId>/store/`:
 * one event as JSON instead of an envelope, signed in `X-Sentry-Auth` or the
 * query. The same door as the envelope (`services/errors/ingest.ts`).
 */
import { NextRequest } from "next/server";
import { preflight, receive } from "@/services/errors/ingest";

type Params = { params: Promise<{ dsnId: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { dsnId } = await params;
  return receive(request, { dsnId, kind: "store" });
}

export async function OPTIONS(request: NextRequest, { params }: Params) {
  const { dsnId } = await params;
  return preflight(request, dsnId);
}
