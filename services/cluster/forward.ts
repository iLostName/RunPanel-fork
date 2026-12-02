import { NextResponse, type NextRequest } from "next/server";
import { isBrowserSession } from "@/lib/auth";
import type { AuthContext } from "@/lib/auth-guard";
import { watchAccess } from "@/lib/stream-guard";
import { MemberUnreachableError, signedFetch } from "./client";
import { clusterState, getMember } from "./state";

/**
 * A call for another member of the cluster, made by this panel for the user
 * who asked: `/api/nodes/<id>/projects/x/deploy` from a page, or
 * `/api/cluster/forward/<id>/…` from an API token, becomes
 * `POST <member>/api/projects/x/deploy`, signed with the cluster secret and
 * carrying the user's id; the member applies its own copy of that user's
 * grants. The answer is streamed back untouched, so a build log over SSE flows
 * as it does locally.
 *
 * The body is read whole before forwarding because the signature covers its
 * hash, up to the limit each route gives.
 */

const BODYLESS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Hop-by-hop or already-consumed by undici: wrong if repeated on our response. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
  "x-powered-by",
]);

export interface ForwardOptions {
  /** The largest body taken: past it, 413. */
  maxBodyBytes: number;
  /** Why a path may not be called this way, or null when it may: checked before anything else. */
  refusePath?: (path: string) => string | null;
  /** More headers for the member, outside the signature. */
  headers?: Record<string, string>;
  /** End a forwarded event stream once this session no longer works here, as a local one would end. */
  watch?: { userId: string; sessionId: string };
}

const tooLarge = () => NextResponse.json({ error: "Richiesta troppo grande" }, { status: 413 });

export async function forwardToMember(
  ctx: AuthContext,
  request: NextRequest,
  memberId: string,
  path: string[],
  opts: ForwardOptions
): Promise<Response> {
  const pathname = `/api/${path.map(encodeURIComponent).join("/")}`;
  const problem = opts.refusePath?.(pathname);
  if (problem) return NextResponse.json({ error: problem }, { status: 403 });

  const state = await clusterState();
  const member = state ? await getMember(memberId) : null;
  if (!state || !member) return NextResponse.json({ error: "Server non trovato" }, { status: 404 });
  if (member.id === state.selfId) {
    return NextResponse.json({ error: "Per questo server si usa l'API locale" }, { status: 400 });
  }

  const target = `${pathname}${request.nextUrl.search}`;

  let body: Uint8Array | null = null;
  if (!BODYLESS.has(request.method)) {
    if (Number.parseInt(request.headers.get("content-length") ?? "0", 10) > opts.maxBodyBytes) return tooLarge();
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > opts.maxBodyBytes) return tooLarge();
    body = bytes;
  }

  // Closing the tab closes the stream on the member too.
  const controller = new AbortController();
  request.signal.addEventListener("abort", () => controller.abort(), { once: true });

  // A save that names the revision it read (lib/env-revision.ts) must still name it there.
  const ifMatch = request.headers.get("if-match");
  const headers = { ...(ifMatch ? { "if-match": ifMatch } : {}), ...opts.headers };

  let upstream: Response;
  try {
    upstream = await signedFetch(member, target, {
      method: request.method,
      body,
      userId: ctx.session.user.id,
      // A person at a browser, not a token: the member may then do what only
      // a browser may (deleting for good from the trash), and nothing else changes.
      browser: isBrowserSession(ctx.session),
      contentType: request.headers.get("content-type"),
      accept: request.headers.get("accept"),
      headersTimeoutMs: 30_000,
      signal: controller.signal,
      headers,
    });
  } catch (err) {
    const detail = err instanceof MemberUnreachableError ? err.message : null;
    return NextResponse.json(
      { error: `${member.name} non raggiungibile${detail ? `: ${detail}` : ""}` },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!DROPPED_RESPONSE_HEADERS.has(key.toLowerCase())) responseHeaders.set(key, value);
  });
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Accel-Buffering", "no");

  let stream = upstream.body;
  if (opts.watch && stream && (upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    // The member checks the user's grants on the stream it serves, but knows
    // nothing of the token or session behind the call: that is checked here.
    // Losing it ends the relay, which cancels the member's body and with it
    // the stream there. (The fetch's own signal no longer reaches a body
    // under way: services/cluster/client.ts lets go of it at the headers.)
    let end = () => {};
    const relay = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      start(streamController) {
        end = () => {
          try {
            streamController.terminate();
          } catch {
            /* already over */
          }
        };
      },
      flush: () => stop(),
    });
    const stop = watchAccess(opts.watch, async () => true, () => end());
    request.signal.addEventListener("abort", () => stop(), { once: true });
    stream = stream.pipeThrough(relay);
  }

  return new Response(stream, { status: upstream.status, headers: responseHeaders });
}
