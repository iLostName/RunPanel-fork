import type { NextConfig } from "next";

/**
 * Hosts allowed to load dev-only resources (HMR, the dev overlay).
 *
 * Next blocks these cross-origin by default, which is right: a page on another
 * origin should not be able to read your dev server. But a panel is routinely
 * reached at something other than localhost — a LAN address, a tunnel, a
 * hostname on your own domain — and there the block only breaks hot reload.
 *
 * Configured rather than hardcoded: whoever runs the panel knows their own
 * hostnames, and this file should not.
 *
 *   RUNPANEL_DEV_ORIGINS=panel.example.com,*.example.com,192.168.1.50
 *
 * Patterns are matched segment by segment with `*` / `**` wildcards
 * (next/dist/server/app-render/csrf-protection.js) — CIDR notation is NOT
 * supported and a range like 192.168.0.0/16 would silently never match, so the
 * private-network defaults below are written as wildcards. `localhost` and
 * `**.localhost` are allowed by Next itself.
 *
 * Development only: Next ignores this in production builds.
 */
const devOrigins = (process.env.RUNPANEL_DEV_ORIGINS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

/**
 * Sent on every response.
 *
 * The panel had none of these. The one that matters most is the framing pair:
 * this UI has a "Delete project" button and a terminal, and without them any
 * page on the internet could load it in an invisible iframe and collect clicks
 * from an operator who is already signed in.
 *
 * `frame-ancestors` is the only CSP directive set here on purpose. It governs
 * who may embed the page and nothing else, so it cannot break HeroUI or the
 * bundled icons — unlike `script-src`, which wants a report-only period first.
 */
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },

  // HSTS only in production builds.
  //
  // "Inert over plain HTTP" is true and was the reason this used to be sent
  // unconditionally — but a development instance is not always reached over
  // plain HTTP. Put one behind a tunnel that terminates TLS, as a panel being
  // tried out routinely is, and `includeSubDomains` pins the operator's whole
  // apex domain to HTTPS for two years from a server they started to poke at
  // for ten minutes. A header with that reach does not belong to `next dev`.
  ...(process.env.NODE_ENV === "production"
    ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
    : []),
];

/**
 * Where the build lands. Do not remove this line.
 *
 * The panel updates itself while it is running, and `next build` empties and
 * rewrites its output directory in place. Building over `.next` would pull the
 * chunks out from under the very page showing the progress, and a build that
 * failed halfway would leave the panel unable to start again. So
 * `services/panel-update/run.ts` builds into `.next-update` and swaps it in
 * only once the build has succeeded — and `next build` has no `--dist-dir`
 * flag, so this is the only way to tell it where to go.
 *
 * The trap worth spelling out: this file arrives on a machine *inside the
 * update itself*. A future commit that tidies this line away would make the
 * next update build straight over the live `.next`. That is why the updater
 * refuses to build when it cannot find `RUNPANEL_DIST_DIR` in this file, and
 * why `tests/suites/panel-update-unit.mjs` asserts it is still here.
 */
const distDir = process.env.RUNPANEL_DIST_DIR || ".next";

const nextConfig: NextConfig = {
  distDir,

  /**
   * A staged build type-checks without the live `.next/types`.
   *
   * Those are the route types of the build that is running, and they import
   * every page by its path. An update that moves a page left them pointing at
   * a file that no longer exists, and the build failed on TS2307 with the new
   * code itself perfectly sound. `tsconfig.update.json` is `tsconfig.json`
   * minus `.next/`.
   */
  typescript: {
    tsconfigPath: distDir === ".next" ? "tsconfig.json" : "tsconfig.update.json",
  },

  /**
   * Lower the peak memory of a webpack build, for a small cost in build time.
   *
   * Not a micro-optimisation. The panel builds itself on the machine it runs
   * on, beside the projects it is hosting, and Node derives its heap limit from
   * that machine's RAM when nothing says otherwise — about 2 GB on a 4 GB
   * server. A build sharing such a box with a running panel and three running
   * projects spends its time in garbage collection until V8 gives up:
   *
   *     FATAL ERROR: Ineffective mark-compacts near heap limit
   *
   * That is a failed self-update, and this file arrives on the machine inside
   * the update itself, so the flag takes effect on the very build that would
   * otherwise die. Documented as low-risk in
   * next/dist/docs/01-app/02-guides/memory-usage.md.
   */
  /**
   * No `proxyClientMaxBodySize` here on purpose. Every request `proxy.ts`
   * matches has its body cloned and buffered so the proxy and the handler can
   * both read it, and past 10 MB Next truncates BOTH copies without an error —
   * a 40 MB ZIP arrived as its first 10 MB. Raising the limit would instead
   * double the memory of every upload on a machine that also runs the
   * projects, so the two large-body routes are kept out of the proxy's
   * matcher and make its checks themselves (see proxy.ts).
   */
  experimental: {
    webpackMemoryOptimizations: true,
    /*
      Off, because the default ('security') can fail the self-update. When Next
      thinks an AI agent is running the build (any of AI_AGENT, CLAUDECODE,
      CURSOR_AGENT… in the environment, which a panel started from such a
      terminal inherits) and the installed version has an advisory, `next build`
      finishes and then exits 1 to show an upgrade note. The update reads that
      as a failed build and rolls back, and since the staging directory where
      Next keeps its "already shown" receipt is deleted with it, every retry
      fails the same way. Advisories are followed through the lockfile instead.
    */
    agentUpgrade: false,
  },

  // Native / driver packages that must stay outside the bundle. GramJS
  // (`telegram`, the Telegram backup destination) too: it loads its TL schema
  // and its socket layer at runtime, ships optional native helpers, and is
  // imported lazily so a panel without Telegram never loads it at all.
  serverExternalPackages: ["better-sqlite3", "pg", "telegram"],

  // The version is not a secret worth keeping, but it is a free hint for
  // anyone scanning for a Next release with a known advisory.
  poweredByHeader: false,

  /*
    The SDKs of Sentry post an app's errors to `…/envelope/`, with the slash,
    and Next answered every such address with a 308 to the one without it —
    which the SDK of Node does not follow, so the error was lost. Off here,
    and `proxy.ts` makes the same 308 itself for every other address, so
    nothing else of the panel changes: only `/api/ingest/` keeps its slash.
  */
  skipTrailingSlashRedirect: true,

  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      /*
        A README badge (`app/(public)/badge`) is an image anyone can open on its
        own, where an SVG would run what it carries. The badges carry nothing,
        and this says so in the one header a browser obeys there: no script, no
        fetch, inline style only. Later rules win for the same header, and the
        one a route sets itself does not survive the rule above.
      */
      {
        source: "/badge/:path*",
        headers: [{ key: "Content-Security-Policy", value: "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }],
      },
    ];
  },

  // The usual private ranges, so "open the panel from my phone" works without
  // anyone having to configure anything.
  allowedDevOrigins: [...devOrigins, "127.0.0.1", "192.168.*.*", "10.*.*.*"],
};

export default nextConfig;
