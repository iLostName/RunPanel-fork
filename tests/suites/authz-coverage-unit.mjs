import { createReporter } from "../harness.mjs";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Every API handler says what it protects.
 *
 * `proxy.ts` refuses requests without a session, but a session is not a
 * permission: once several people share the panel, a handler that forgets its
 * guard hands every account full control of that route. This walks every
 * `route.ts` and requires each exported handler to call one of the guards from
 * `lib/auth-guard.ts`. The few public endpoints are listed by name, so adding
 * one is a visible edit here.
 */
export const meta = { name: "authz-coverage-unit", needsDocker: false, drivers: [], standalone: true };

const PUBLIC = new Set([
  "auth/check/route.ts",
  "auth/login/route.ts",
  // The code after the password: its credential is the token the password step handed out.
  "auth/login/two-factor/route.ts",
  "auth/logout/route.ts",
  "auth/invite/route.ts",
  // Signing in with GitHub. Leaving needs no session (linking checks its own,
  // with the password); the return's credential is the state and this
  // browser's cookie; finishing it, the cookie the return left.
  "auth/github/start/route.ts",
  "auth/github/callback/route.ts",
  "auth/github/continue/route.ts",
  "webhooks/github/[projectId]/route.ts",
  // A cron's ping: the secret in its path is the credential, and it can only mark its own check.
  "webhooks/hb/[token]/[[...rest]]/route.ts",
  // nginx handing over a request for an app that sleeps: its credential is the
  // project's wake token, which only the app's own nginx block carries.
  "webhooks/wake/route.ts",
  // A fresh install joining the cluster: its one-time token is the credential.
  "cluster/join/route.ts",
  // An app's errors from the SDK of Sentry: the project's key is the
  // credential, and it can only add errors to that project.
  "ingest/api/[dsnId]/envelope/route.ts",
  "ingest/api/[dsnId]/store/route.ts",
  // The same, from an app's own name through nginx: the key is in the envelope.
  "ingest/tunnel/route.ts",
]);

/**
 * Handlers outside `app/api`, under `app/(public)`: public by design, like the
 * status page, and named one by one so that adding one is a visible edit here.
 */
const PUBLIC_PAGES = new Set([
  // A README badge: the secret in its path is the credential, and it shows only a state or a percentage.
  "badge/[...path]/route.ts",
  // «Deploy su RunPanel»: a redirect to the sign-in or to the wizard, which creates nothing.
  "deploy/route.ts",
  // The command line, for curl: the same file for everyone, with an opaque build id and no secret.
  "cli/runpanel.mjs/route.ts",
]);

/**
 * Outside the matcher of `proxy.ts`, so nothing checks the origin for them, and
 * written to from a browser with the session cookie.
 */
const OWN_ORIGIN_CHECK = [
  "auth/login/route.ts",
  "auth/login/two-factor/route.ts",
  "auth/two-factor/route.ts",
  "auth/logout/route.ts",
  "auth/invite/route.ts",
  "auth/github/route.ts",
  "auth/github/start/route.ts",
  "auth/github/continue/route.ts",
  "upload/route.ts",
  "nodes/[nodeId]/[...path]/route.ts",
];

const GUARD = /await\s+require(User|Owner|Permission|Project|Service|Folder|Member)\s*\(/;
const HANDLER = /export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(/g;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name === "route.ts") out.push(full);
  }
  return out;
}

export async function run({ repoRoot }) {
  const r = createReporter("authz-coverage-unit");
  const apiDir = join(repoRoot, "app", "api");
  const files = walk(apiDir);
  r.check("routes are found", files.length > 50, String(files.length));

  const unguarded = [];
  const legacy = [];
  for (const file of files) {
    const rel = relative(apiDir, file).split(sep).join("/");
    const source = readFileSync(file, "utf8");
    if (/\brequireAuth\b/.test(source)) legacy.push(rel);
    if (PUBLIC.has(rel)) continue;

    const starts = [...source.matchAll(HANDLER)];
    starts.forEach((m, i) => {
      const body = source.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : source.length);
      if (!GUARD.test(body)) unguarded.push(`${rel} ${m[1]}`);
    });
  }

  r.check("every handler calls a guard", unguarded.length === 0, unguarded.join(", "));

  const unchecked = OWN_ORIGIN_CHECK.filter((rel) => !readFileSync(join(apiDir, rel), "utf8").includes("refuseCrossOrigin(request)"));
  r.check("the browser routes the proxy skips check the origin themselves", unchecked.length === 0, unchecked.join(", "));
  r.check("nothing uses the old requireAuth", legacy.length === 0, legacy.join(", "));

  // --- outside app/api ------------------------------------------------------------
  {
    const publicDir = join(repoRoot, "app", "(public)");
    const found = walk(publicDir).map((file) => relative(publicDir, file).split(sep).join("/"));
    const unlisted = found.filter((rel) => !PUBLIC_PAGES.has(rel));
    r.check("every handler outside app/api is a listed public one", unlisted.length === 0, unlisted.join(", "));
    const gone = [...PUBLIC_PAGES].filter((rel) => !found.includes(rel));
    r.check("and every listed one exists", gone.length === 0, gone.join(", "));
    // Public means no session of their own either: they may read whether the
    // browser is signed in, never hand it a cookie.
    const cookied = found.filter((rel) => /cookies\(\)\.set|set-cookie|\.cookies\.set\(/i.test(readFileSync(join(publicDir, rel), "utf8")));
    r.check("none of them sets a cookie", cookied.length === 0, cookied.join(", "));
  }
  return r.result();
}
