/**
 * The address a cron job calls at every run: `/` it worked, `/start` it
 * began, `/fail` it failed, `/<0-255>` its exit code, `/log` some text. GET,
 * POST and HEAD alike, so `curl`, `wget` and a health checker all work.
 *
 * Public, like the GitHub webhook: no session, no cookie, outside `proxy.ts`.
 * The secret in the path is the credential — 128 random bits, looked up by
 * its hash — and it can do one thing: mark its own check. The answers say
 * nothing else either: `OK`, the same `not found` for a secret that never
 * existed, one replaced and a path that means nothing, and 429 past the
 * limits, in plain text and never cached.
 *
 * Nothing reaches the disk for a secret nobody holds: the limits are in
 * memory (`lib/memory-rate-limit.ts`), 60 pings a minute per check and 30
 * unknown secrets a minute per address, never `consumeRateLimit`, which
 * writes a row per call. A POST's body is kept as text, its first 10 KB.
 */
import { NextRequest } from "next/server";
import { trustedClientIp } from "@/lib/client-ip";
import { MemoryRateLimit, retryAfterSeconds } from "@/lib/memory-rate-limit";
import { readBodyHead } from "@/lib/read-body";
import {
  PING_BODY_MAX,
  PING_RATE,
  UNKNOWN_TOKEN_RATE,
  USER_AGENT_MAX,
  isTokenShape,
  parsePing,
} from "@/lib/heartbeat-rules";
import { checkByToken, receivePing } from "@/services/heartbeats/store";
import { announce } from "@/services/heartbeats/watch";

type Params = { params: Promise<{ token: string; rest?: string[] }> };

const globalRef = globalThis as typeof globalThis & {
  __runpanelHeartbeatPingLimit?: MemoryRateLimit;
  __runpanelHeartbeatUnknownLimit?: MemoryRateLimit;
};

const perCheck = () => (globalRef.__runpanelHeartbeatPingLimit ??= new MemoryRateLimit({ ...PING_RATE, maxKeys: 5_000 }));
const perAddress = () => (globalRef.__runpanelHeartbeatUnknownLimit ??= new MemoryRateLimit({ ...UNKNOWN_TOKEN_RATE, maxKeys: 5_000 }));

const HEADERS = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } as const;

function answer(method: string, status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(method === "HEAD" ? null : text, { status, headers: { ...HEADERS, ...extra } });
}

async function handle(request: NextRequest, { params }: Params, method: "GET" | "POST" | "HEAD"): Promise<Response> {
  const now = Date.now();
  const { token, rest } = await params;
  const ping = parsePing(rest ?? []);
  const check = ping && isTokenShape(token) ? await checkByToken(token) : null;

  if (!check || !ping) {
    // Without a trusted proxy there is no address to tell callers apart: they
    // share one window, which only ever slows down those guessing.
    const verdict = perAddress().hit(trustedClientIp(request) ?? "?", now);
    if (!verdict.allowed) {
      return answer(method, 429, "too many requests", { "Retry-After": String(retryAfterSeconds(verdict.retryAfterMs)) });
    }
    return answer(method, 404, "not found");
  }

  const verdict = perCheck().hit(check.id, now);
  if (!verdict.allowed) {
    return answer(method, 429, "too many requests", { "Retry-After": String(retryAfterSeconds(verdict.retryAfterMs)) });
  }

  let body: string | null = null;
  if (method === "POST") {
    const read = await readBodyHead(request, PING_BODY_MAX).catch(() => null);
    // Postgres refuses a NUL in text, and a binary blob is no log anyway.
    const text = read && read.bytes.length > 0 ? read.bytes.toString("utf8").replace(/\u0000/g, "�") : "";
    body = text.trim() ? text : null;
  }
  const userAgent = request.headers.get("user-agent")?.slice(0, USER_AGENT_MAX) ?? null;

  const received = await receivePing(check.id, ping, { at: now, ip: trustedClientIp(request), userAgent, body });
  if (!received) return answer(method, 404, "not found");
  if (received.notice) await announce(received.row, received.notice, received.before, now, ping.exitCode);
  return answer(method, 200, "OK");
}

export async function GET(request: NextRequest, context: Params) {
  return handle(request, context, "GET");
}

export async function POST(request: NextRequest, context: Params) {
  return handle(request, context, "POST");
}

export async function HEAD(request: NextRequest, context: Params) {
  return handle(request, context, "HEAD");
}
