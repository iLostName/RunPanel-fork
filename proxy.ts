import { NextRequest, NextResponse } from "next/server";
import { HDR_API_TOKEN_MARK, MCP_PATH, apiTokenMark, isSelfRevoke, lookupApiToken, readBearer } from "@/lib/api-tokens";
import { SESSION_COOKIE, isOwnerSessionToken, isSessionTokenValid } from "@/lib/auth";
import { HDR_PROXIED, proxiedMark, verifySignedHeaders } from "@/lib/cluster-auth";
import { EMPTY_BODY_SHA256, HDR_MEMBER, sha256Hex } from "@/lib/cluster-sign";
import { refuseCrossOrigin } from "@/lib/request-origin";
import { getSetting } from "@/lib/settings";
import {
  STATUS_PAGE_MISS,
  STATUS_PAGE_SETTING,
  isStatusPagePath,
  pageAccess,
  parseStatusPageConfig,
  slugOfPath,
  type StatusPageConfig,
} from "@/lib/status-page";

/**
 * Deny-by-default in front of the API.
 *
 * Every handler under `app/api` already calls a guard as its first statement,
 * and at the time of writing all of them still do. That is the problem: the
 * guarantee lives in a convention, and this panel runs shell commands on the
 * host, so the first route that ships without the line is a full compromise
 * rather than a bug.
 *
 * This does not replace those calls — it is the floor underneath them. Both run,
 * both are one indexed point-lookup, and a route that loses its guard is still
 * refused here.
 *
 * `proxy.ts` is Next 16's name for what used to be `middleware.ts`; it runs on
 * the Node.js runtime, which is what makes reaching the session store possible
 * at all. Setting `runtime` here is an error, so it is not set.
 */
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // The trailing slash, as Next answered it before `skipTrailingSlashRedirect`
  // (next.config.ts): a 308 to the same address without it, the query kept,
  // before anything else is looked at. Everywhere but the address the SDKs of
  // Sentry post to, which always ends in a slash and must not be redirected:
  // the SDK of Node does not follow a redirect, and the error would be lost.
  if (pathname.length > 1 && pathname.endsWith("/")) {
    if (pathname.startsWith(INGEST_PREFIX)) return NextResponse.next();
    return withoutTrailingSlash(request);
  }

  // Not the API: the public status page, the one page matched here. It never
  // falls through to the checks below, and nothing under /api starts like it.
  if (isStatusPagePath(pathname)) return gateStatusPage(request);

  // Only a trailing slash brings any other page here (see `config` below), and
  // that was answered above.
  if (!pathname.startsWith("/api/")) return NextResponse.next();

  const refused = refuseCrossOrigin(request);
  if (refused) return refused;

  // A call from another member of the cluster carries a signature instead of
  // a cookie. The signed method and path must be the request's own, and the
  // signed body hash must match what actually arrived: the body is cloned for
  // the proxy, so reading it here leaves the handler's copy intact. The
  // sighting is recorded here, and the handler is told so in a header only
  // this process can produce, so its own check does not read as a replay.
  if (request.headers.get(HDR_MEMBER)) {
    const bodySha256 = hasBody(request) ? sha256Hex(new Uint8Array(await request.arrayBuffer())) : EMPTY_BODY_SHA256;
    const caller = await verifySignedHeaders((name) => request.headers.get(name), {
      actual: { method: request.method, path: request.nextUrl.pathname, query: request.nextUrl.search },
      bodySha256,
      record: true,
    });
    if (!caller) return NextResponse.json({ error: "Firma non valida" }, { status: 401 });
    const headers = new Headers(request.headers);
    headers.set(HDR_PROXIED, proxiedMark(caller.markSecret, request.headers.get("x-runpanel-signature") ?? ""));
    return NextResponse.next({ request: { headers } });
  }

  // An API token instead of a cookie. A read-only one is refused every write
  // here, before any handler runs — except talking MCP, which is a POST of its
  // own and whose tools apply the same limit, and revoking itself, which only
  // takes its own access away. The mark is what lets `getSession()` take the
  // token for a session; without the proxy there is none.
  const bearer = readBearer((name) => request.headers.get(name));
  if (bearer) {
    const info = await lookupApiToken(bearer, false).catch(() => null);
    if (!info) return NextResponse.json({ error: "Token non valido" }, { status: 401 });
    const { pathname, searchParams } = request.nextUrl;
    if (
      info.access === "read" &&
      !BODYLESS.has(request.method) &&
      pathname !== MCP_PATH &&
      !isSelfRevoke(request.method, pathname, searchParams)
    ) {
      return NextResponse.json({ error: "Questo token è in sola lettura" }, { status: 403 });
    }
    const headers = new Headers(request.headers);
    headers.set(HDR_API_TOKEN_MARK, apiTokenMark(info.tokenHash));
    return NextResponse.next({ request: { headers } });
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (await isSessionTokenValid(token)) return NextResponse.next();

  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * The status page answers only at its own address while it is on, or for the
 * owner, signed in, previewing it while it is off (`pageAccess`). Any other
 * request under `/status` is rewritten here, before anything renders, to a
 * path no page can have, and so gets the panel's 404 exactly as any mistyped
 * address does — same status, same page, drawn on the server.
 *
 * The page decides again by itself (`app/(public)/status/[slug]/page.tsx`);
 * deciding here first is what makes the two 404s one. `notFound()` thrown by
 * the page is still a 404, but Next answers it with its error shell and draws
 * the body in the browser: a 404 that can be told apart from the others, and
 * a blank page without JavaScript. A store that cannot be read has no page.
 */
async function gateStatusPage(request: NextRequest): Promise<NextResponse> {
  const slug = slugOfPath(request.nextUrl.pathname);
  let config: StatusPageConfig | null = null;
  try {
    config = parseStatusPageConfig(await getSetting(STATUS_PAGE_SETTING));
  } catch {
    config = null;
  }
  const owner =
    pageAccess(config, slug, true) === "preview" && (await isOwnerSessionToken(request.cookies.get(SESSION_COOKIE)?.value));
  if (pageAccess(config, slug, owner)) return NextResponse.next();
  return NextResponse.rewrite(new URL(STATUS_PAGE_MISS, request.url));
}

/** Where the SDKs of Sentry post: public, and never redirected (services/errors/ingest.ts). */
const INGEST_PREFIX = "/api/ingest/";

/**
 * The redirect Next made itself for a trailing slash: 308, so a POST stays a
 * POST, to the same path without the slash and with the same query. Built on
 * a plain `URL`: a `NextURL` remembers the slash it was made with and would
 * put it back. Next makes the address relative before it leaves.
 *
 * Never an open redirect. A relative address that starts with `//`, or with
 * a backslash a browser reads as one, names another host: `//evil.example/`
 * would come back as `Location: //evil.example`. Next already turns a raw
 * `//` or `\` into one slash before the proxy runs, and an encoded one stays
 * encoded in the path; the backslashes and the runs of slashes are folded
 * here too, as Next's own redirect folded them (`normalizeRepeatedSlashes`),
 * so the address stays on this panel whatever reaches this line.
 */
function withoutTrailingSlash(request: NextRequest): NextResponse {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  url.pathname = path.startsWith("/") ? path : `/${path}`;
  return NextResponse.redirect(url, 308);
}

const BODYLESS = new Set(["GET", "HEAD", "OPTIONS"]);

function hasBody(request: NextRequest): boolean {
  return !BODYLESS.has(request.method) && request.body !== null;
}

export const config = {
  /**
   * Everything under `/api` except the endpoints that cannot require a
   * session: signing in, signing out, the GitHub webhook — which
   * authenticates with an HMAC over the body instead — and a fresh install
   * asking to join the cluster with a one-time token.
   *
   * Signing in includes signing in with GitHub, `auth/github/*`: leaving for
   * GitHub, the return GitHub sends the browser back to — a navigation from
   * github.com, carrying a `state` and this browser's own cookie rather than
   * a session — and finishing it from the sign-in page. Each checks what it
   * needs itself, and `authz-coverage-unit` names them one by one. The owner's
   * settings for it, `/api/github-login`, are not under `auth/` and are
   * covered here like everything else.
   *
   * What under `auth/` does need a session — two-step sign-in, one's own
   * GitHub link — sits there on purpose as well: this proxy is what marks an
   * API token as a session, so outside its matcher a token never is one, and
   * how a person signs in is for that person in a browser.
   *
   * Two more are kept out for a different reason. Next clones the body of
   * every request the proxy matches so the proxy and the handler can both read
   * it, buffering the clone in memory and cutting it off at 10 MB. The ZIP
   * upload and its forwarded form to another server carry up to 100 MB: in
   * front of them the proxy would either truncate the file or double its
   * memory on a machine that is also running the projects. Both routes call
   * `requireUser` first and apply the same cross-origin check themselves, and
   * `authz-coverage-unit` keeps it that way.
   *
   * Written as an exclusion rather than a list of protected paths so that a new
   * route is covered the moment it exists. Adding a public endpoint is then a
   * deliberate edit here, which is the direction the mistake should have to run.
   *
   * `ingest/` is where the SDKs of Sentry post an app's errors: public, with
   * the project's key as the credential, read and limited by the route itself
   * (services/errors/ingest.ts), and posted from browsers on other origins,
   * which the cross-origin check here would refuse.
   *
   * The second entry is no endpoint and opens nothing: the public status page
   * is a page, public by design, and is matched only so that `gateStatusPage`
   * can turn every address it does not answer into the ordinary 404.
   *
   * The third opens nothing either: every address that ends in a slash, but
   * the ones under `/api/ingest/`, so the proxy can redirect it as Next did
   * before `skipTrailingSlashRedirect` (next.config.ts). Matched by itself it
   * never reaches a check: it is redirected first.
   */
  matcher: ["/api/((?!auth/|webhooks/|cluster/join|upload$|nodes/|ingest/).*)", "/status/:path*", "/((?!api/ingest/).+/)"],
};
