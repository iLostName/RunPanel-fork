/**
 * The nginx side of domains, as text.
 *
 * Everything here is a pure function of its input, so the suite can check the
 * exact configuration and commands on any machine — no Linux, no nginx, no
 * root, the same arrangement as `services/autostart/render.ts`. No imports, for
 * the same reason as there: the standalone suite loads this file directly.
 *
 * The layout on the host, created once by `setupCommands` (or by the panel
 * itself when it runs as root):
 *
 *   /etc/nginx/conf.d/runpanel.conf    the include, inside nginx's `http {}`
 *   /var/lib/runpanel-proxy/sites/     the server blocks, rewritten on every change
 *   /var/lib/runpanel-proxy/acme/      certbot's webroot, read by nginx's workers
 *   /var/lib/runpanel-proxy/letsencrypt/  certificates and keys, 0700
 *
 * Owned by the panel's user, so certbot runs without root and the panel never
 * edits a file of the operator's: their own server blocks stay theirs, and
 * deleting the include file takes every managed domain down at once.
 *
 * Testing and reloading nginx is the one thing that needs root, and how a
 * panel that is not root gets it depends on what started it — see
 * `ReloadMethod`.
 */

export const PROXY_ROOT = "/var/lib/runpanel-proxy";
export const SITES_DIR = `${PROXY_ROOT}/sites`;
export const WEBROOT_DIR = `${PROXY_ROOT}/acme`;
export const LETSENCRYPT_DIR = `${PROXY_ROOT}/letsencrypt`;
export const CERTBOT_DIR = `${PROXY_ROOT}/certbot`;
/** Where the panel drops a `test` or `reload` file for systemd to act on. */
export const REQUESTS_DIR = `${PROXY_ROOT}/requests`;
/** Where root leaves nginx's verdict: root's own directory, so the panel cannot plant a link there. */
export const RESULTS_DIR = "/run/runpanel-proxy";
export const NGINX_INCLUDE_PATH = "/etc/nginx/conf.d/runpanel.conf";
export const SUDOERS_PATH = "/etc/sudoers.d/runpanel-nginx";
export const APPLY_SCRIPT_PATH = "/usr/local/sbin/runpanel-nginx";
export const APPLY_SERVICE = "runpanel-nginx@.service";
export const REQUEST_ACTIONS = ["test", "reload"] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];
export const pathUnit = (action: RequestAction) => `runpanel-nginx-${action}.path`;
/** Where each host answers its own token, so the panel can tell the name reaches this nginx. */
export const CHECK_PATH = "/.well-known/runpanel-check";
/** certbot's hook for a domain on Cloudflare, rewritten by the panel before every run. */
export const CLOUDFLARE_HOOK_PATH = `${CERTBOT_DIR}/cloudflare-hook.mjs`;
/**
 * Where a project's block keeps its maintenance page: an error page only
 * (`internal`), so the path itself is a 404 to anyone who asks for it. Under
 * it, during a planned maintenance, sits the secret link.
 */
export const MAINTENANCE_PATH = "/.well-known/runpanel-maintenance";
/** The cookie the secret link sets and a planned maintenance lets through. */
export const BYPASS_COOKIE = "runpanel_maintenance";
/** A week: long enough for a day of work on the site, short enough to forget. */
export const BYPASS_MAX_AGE = 7 * 24 * 60 * 60;
/** What the page tells browsers and crawlers: ask again in two minutes. */
export const MAINTENANCE_RETRY_AFTER = 120;
/** The page's own check looks for it: `MAINTENANCE_HEADER` in lib/maintenance-page.ts, which the suite compares. */
export const MAINTENANCE_HEADER = "X-RunPanel-Maintenance";
/**
 * Where a project's block hands the panel a request its sleeping app could not
 * take (lib/sleep.ts). An error page only (`internal`), like the maintenance
 * page's: the path itself is a 404 to anyone who asks for it.
 */
export const WAKE_PATH = "/.well-known/runpanel-wake";
/** The panel's route that wakes the app: `app/api/webhooks/wake/route.ts`. */
export const WAKE_ROUTE = "/api/webhooks/wake";
/**
 * Where the SDK in the browser posts an app's errors with `tunnel` set, on
 * the app's own name — `APP_TUNNEL_PATH` in lib/error-envelope.ts, which the
 * suite compares — and the panel's route nginx hands them to.
 */
export const ERRORS_TUNNEL_PATH = "/_runpanel/errors";
export const ERRORS_TUNNEL_ROUTE = "/api/ingest/tunnel";
/** The header that carries the project's wake token, and the one with the address the visitor asked for. */
export const WAKE_HEADER = "X-RunPanel-Wake";
export const WAKE_URI_HEADER = "X-RunPanel-Uri";
/** The panel answers a request that wants an answer within 25 s: a little more, and nginx waits for it. */
export const WAKE_READ_TIMEOUT = "30s";
/**
 * What the panel sends on every response and the app's names must not
 * inherit: its two years of HSTS `includeSubDomains` would pin the owner's
 * whole domain to HTTPS, and its framing rules would stop an app framed by
 * its owner. The same reason as the panel's own name (`renderPanelSite`).
 */
const PANEL_ONLY_HEADERS = ["Strict-Transport-Security", "X-Frame-Options", "Content-Security-Policy", "Referrer-Policy"];
/** How the token reaches the hook: certbot's environment, never a file or its renewal settings. */
export const CLOUDFLARE_TOKEN_ENV = "RUNPANEL_CLOUDFLARE_TOKEN";
/**
 * Where a name writes its access log while the traffic statistics are on:
 * outside `sites/`, which every apply swaps, and in a directory of the
 * panel's that only it reads (0700) — the raw lines hold the visitors'
 * addresses. nginx's master opens the files as root; the panel reads them
 * and rotates them (`services/traffic/collector.ts`).
 */
export const LOGS_DIR = `${PROXY_ROOT}/logs`;
/** nginx's own log, where the expert option keeps a copy for fail2ban and the like. */
export const NGINX_ACCESS_LOG = "/var/log/nginx/access.log";
/** A name's log is flushed at least this often: what the statistics lag behind by, at most. */
export const TRAFFIC_LOG_FLUSH = "5s";

/**
 * Where Cloudflare's proxy connects from, as published at
 * https://www.cloudflare.com/ips/ — the only peers whose `CF-Connecting-IP`
 * nginx believes. The header from anyone else is ignored, so a visitor who
 * goes around Cloudflare, straight to this server, cannot choose the address
 * the allow list sees.
 */
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
] as const;

/**
 * How `nginx -t` and `nginx -s reload` run as root.
 *
 * `direct`   the panel is root.
 * `systemd`  the panel writes a request file and a root path unit runs nginx.
 *            The only way that works under RunPanel's own unit, which sets
 *            `NoNewPrivileges=yes` — and that flag is right to keep: it is what
 *            stops every native project below the panel from ever using sudo.
 * `sudo`     a NOPASSWD rule for exactly those two commands, for a host that
 *            has no systemd to ask.
 */
export type ReloadMethod = "direct" | "systemd" | "sudo";

const MANAGED = "# Managed by RunPanel and rewritten on every change: edit it from the panel.";

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** The canonical text `lib/ip-access.ts` stores: an address, a slash, a width. */
const CIDR = /^[0-9a-f.:]+\/\d{1,3}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
/** The secret of a planned maintenance's link: 128 bits at least, and nothing nginx would read as syntax. */
const BYPASS_TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
/** A project's wake token, the same shape: `WAKE_TOKEN` in lib/sleep.ts, which the suite compares. */
const WAKE_TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
/** Who a password-protected name asks for: no colon, no line break, nothing htpasswd would split on. */
const AUTH_USER = /^[A-Za-z0-9._@-]{1,64}$/;
/** SHA-512 crypt, the one scheme every libc nginx may hand it to can read — see `services/proxy/password.ts`. */
const AUTH_HASH = /^\$6\$[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{86}$/;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]+$/;

/** How this nginx switches HTTP/2 on, read from `nginx -v`. */
export type Http2Syntax = "directive" | "listen" | "none";

export function http2Syntax(versionOutput: string | null): Http2Syntax {
  const match = versionOutput?.match(/nginx\/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return "none";
  const [major, minor, patch] = match.slice(1).map(Number);
  const atLeast = (a: number, b: number, c: number) =>
    major !== a ? major > a : minor !== b ? minor > b : patch >= c;

  // `http2 on;` arrived in 1.25.1 and deprecated the listen parameter; the
  // parameter is what every older nginx (Ubuntu 24.04 ships 1.24) understands.
  if (atLeast(1, 25, 1)) return "directive";
  if (atLeast(1, 9, 5)) return "listen";
  return "none";
}

export interface SiteInput {
  hostname: string;
  /** Where the app really listens, on loopback — past the gate, see `listenPort`. */
  upstreamPort: number;
  /**
   * Who may come in through the name. Null is everyone. A list, even an empty
   * one, is those addresses plus this machine — the same rule as the gate.
   */
  allow: readonly string[] | null;
  /** Present once certbot has issued one; until then the name is served over HTTP. */
  certificate: { fullchain: string; privkey: string } | null;
  checkToken: string;
  /** Whether the host has IPv6 at all: `listen [::]:80` fails nginx -t on one that does not. */
  ipv6: boolean;
  http2: Http2Syntax;
  /**
   * The domain is on Cloudflare: behind its proxy every connection comes from
   * Cloudflare, so the visitor's address is read from `CF-Connecting-IP`.
   */
  cloudflare: boolean;
  /**
   * A password in front of the app, asked by the browser. Null is none. Only
   * where the app is served: the challenge and the routing check stay open,
   * or a password would stop a certificate from renewing.
   */
  auth: { user: string; hash: string } | null;
  /**
   * The name only sends its visitors on to another — `www.esempio.it` to
   * `esempio.it`, or the reverse — keeping the path. `https` is whether the
   * other name has its certificate yet, so nobody is sent to a warning page.
   * The challenge and the routing check stay, for this name's own certificate.
   * Absent or null: the name serves the app.
   */
  redirect?: { hostname: string; https: boolean } | null;
  /**
   * The project's maintenance page, served from `maintenanceFileName` beside
   * the block whenever nginx cannot get an answer from the app. Absent or
   * null: nginx's own error page, as before.
   *
   * `planned`: every visitor gets the page, the app answering or not, except
   * whoever opened the secret link — its cookie carries `bypassToken`.
   */
  maintenance?: SiteMaintenance | null;
  /**
   * The traffic statistics: a log of the name's own, in JSON, in `LOGS_DIR`.
   * Only where the app is served — 443, or 80 until the certificate — and
   * never on a name that only redirects. Absent or null: the block is
   * exactly what it was before the statistics existed.
   */
  traffic?: SiteTraffic | null;
  /**
   * The app sleeps (lib/sleep.ts). When nginx cannot reach it — refused or
   * timed out, its own 502 and 504 — the request goes to the panel on this
   * machine, which wakes the app and answers with the waking page, or sends
   * an API back to the same address once the app is up. Absent or null: the
   * block is exactly what it was before apps could sleep.
   */
  sleep?: SiteSleep | null;
  /**
   * The tunnel of the app's errors: what the SDK of Sentry in the browser
   * posts to `ERRORS_TUNNEL_PATH` on the app's own name goes to the panel on
   * this machine (services/errors/ingest.ts). Absent or null: the block is
   * exactly what it was before.
   */
  errorsTunnel?: SiteErrorsTunnel | null;
}

export interface SiteErrorsTunnel {
  /** The panel's own port, on loopback (`panelListenPort`). */
  panelPort: number;
}

export interface SiteSleep {
  /** The panel's own port, on loopback (`panelListenPort`). */
  panelPort: number;
  /** The project's wake token, which the panel compares: `[A-Za-z0-9_-]{22,64}`. */
  token: string;
}

export interface SiteTraffic {
  /**
   * A line in nginx's own log as well. A block's own `access_log` replaces
   * the one it would inherit, so without this the name's requests stop
   * reaching `/var/log/nginx/access.log` — and whatever reads it there.
   */
  copyToNginxLog: boolean;
}

export interface SiteMaintenance {
  planned: boolean;
  /** Required while `planned`. */
  bypassToken: string | null;
}

/**
 * Refuse anything that is not exactly what the callers validated.
 *
 * Every value here is interpolated into a file a root process loads, so the
 * renderer checks again rather than trusting that each route did: a stray
 * semicolon in a server name is a directive.
 */
function assertSite(input: SiteInput): void {
  if (!HOSTNAME.test(input.hostname)) throw new Error(`Nome non valido per nginx: ${input.hostname}`);
  if (!Number.isInteger(input.upstreamPort) || input.upstreamPort < 1 || input.upstreamPort > 65535) {
    throw new Error(`Porta non valida: ${input.upstreamPort}`);
  }
  for (const rule of input.allow ?? []) {
    if (!CIDR.test(rule)) throw new Error(`Regola non valida per nginx: ${rule}`);
  }
  if (!TOKEN.test(input.checkToken)) throw new Error("Token di verifica non valido");
  if (input.auth && (!AUTH_USER.test(input.auth.user) || !AUTH_HASH.test(input.auth.hash))) {
    throw new Error("Credenziali non valide per nginx");
  }
  if (input.redirect) {
    if (!HOSTNAME.test(input.redirect.hostname)) throw new Error(`Nome non valido per nginx: ${input.redirect.hostname}`);
    if (input.redirect.hostname === input.hostname) throw new Error(`${input.hostname} non può rimandare a se stesso`);
  }
  const maintenance = input.maintenance;
  if (maintenance) {
    if (maintenance.bypassToken !== null && !BYPASS_TOKEN.test(maintenance.bypassToken)) {
      throw new Error("Link della manutenzione non valido");
    }
    if (maintenance.planned && maintenance.bypassToken === null) throw new Error("Manca il link della manutenzione");
  }
  const sleep = input.sleep;
  if (sleep) {
    if (!WAKE_TOKEN.test(sleep.token)) throw new Error("Token di risveglio non valido");
    if (!Number.isInteger(sleep.panelPort) || sleep.panelPort < 1 || sleep.panelPort > 65535) {
      throw new Error(`Porta del pannello non valida: ${sleep.panelPort}`);
    }
  }
  const tunnel = input.errorsTunnel;
  if (tunnel && (!Number.isInteger(tunnel.panelPort) || tunnel.panelPort < 1 || tunnel.panelPort > 65535)) {
    throw new Error(`Porta del pannello non valida: ${tunnel.panelPort}`);
  }
  if (input.certificate) {
    for (const file of [input.certificate.fullchain, input.certificate.privkey]) {
      if (!SAFE_PATH.test(file) || !file.startsWith(`${LETSENCRYPT_DIR}/`)) {
        throw new Error(`Percorso del certificato non valido: ${file}`);
      }
    }
  }
}

/** Who may come in through the name: the allow list, then the password. */
function guardLines(input: SiteInput): string[] {
  const rules =
    input.allow === null
      ? []
      : [
          ...input.allow.map((rule) => `        allow ${rule};`),
          // This machine, always — the same exception the gate makes.
          "        allow 127.0.0.1;",
          "        allow ::1;",
          "        deny all;",
        ];
  // With the allow list both must pass: nginx's default is `satisfy all`.
  const auth = input.auth
    ? [`        auth_basic "${input.hostname}";`, `        auth_basic_user_file ${htpasswdPath(input.hostname)};`]
    : [];
  return [...rules, ...auth];
}

/**
 * The page in place of an app that does not answer, and the secret link of a
 * planned maintenance.
 *
 * The page's location repeats the name's allow list and password. An outage
 * reaches it after `location /` already checked both, so they pass again; a
 * planned maintenance reaches it from the `return 503` of the rewrite phase,
 * which runs before any check, and without them the page of a restricted
 * project would be one request away from anyone. An error page that a check
 * refuses answers with that check's 403 or 401, and the browser asks for the
 * password as it always did.
 *
 * The link only sets the cookie and goes home: what it opens is still behind
 * the allow list and the password of `location /`.
 */
function maintenanceLocations(input: SiteInput, maintenance: SiteMaintenance, guard: string[]): string[] {
  const page = [
    "",
    `    location = ${MAINTENANCE_PATH} {`,
    "        internal;",
    ...guard,
    `        alias ${SITES_DIR}/${maintenanceFileName(input.hostname)};`,
    '        default_type "text/html";',
    // Never kept by a browser or a CDN: it is wrong the moment the app is back.
    '        add_header Cache-Control "no-store" always;',
    `        add_header Retry-After "${MAINTENANCE_RETRY_AFTER}" always;`,
    `        add_header ${MAINTENANCE_HEADER} "1" always;`,
    "    }",
  ];
  if (!maintenance.planned || maintenance.bypassToken === null) return page;
  const secure = input.certificate ? "; Secure" : "";
  return [
    ...page,
    "",
    `    location = ${MAINTENANCE_PATH}/${maintenance.bypassToken} {`,
    `        add_header Set-Cookie "${BYPASS_COOKIE}=${maintenance.bypassToken}; Path=/; Max-Age=${BYPASS_MAX_AGE}; HttpOnly; SameSite=Lax${secure}" always;`,
    '        add_header Cache-Control "no-store" always;',
    "        return 302 /;",
    "    }",
  ];
}

/**
 * Where a request goes when the app sleeps: to the panel, on this machine,
 * which wakes the app (`app/api/webhooks/wake/route.ts`).
 *
 * Reached only from `location /`'s error pages, once its allow list and
 * password let the request through and nginx found nobody at the app's port:
 * the guard is repeated here as on the maintenance page, so a visitor that
 * `location /` refused never wakes anything. An exact location rather than a
 * named one, because a named location's `proxy_pass` cannot carry a path; an
 * error page to a URI turns the method into GET (HEAD stays HEAD), and the
 * body — already read — is not sent on.
 *
 * Nothing of the visitor's reaches the panel but the address they asked for
 * and their `Accept`: neither the app's cookies nor the password, and a token
 * or an address the visitor typed in the same headers is replaced. What the
 * panel says back passes, its 503 included; only its 502 and 504 — the panel
 * not answering, or saying the app is not asleep — become the maintenance
 * page, when there is one. Without one they are what nginx said before.
 */
function wakeLocation(sleep: SiteSleep, page: boolean, guard: string[]): string[] {
  return [
    "",
    `    location = ${WAKE_PATH} {`,
    "        internal;",
    ...guard,
    `        proxy_pass http://127.0.0.1:${sleep.panelPort}${WAKE_ROUTE};`,
    "        proxy_http_version 1.1;",
    "        proxy_pass_request_body off;",
    '        proxy_set_header Content-Length "";',
    '        proxy_set_header Cookie "";',
    '        proxy_set_header Authorization "";',
    `        proxy_set_header ${WAKE_HEADER} "${sleep.token}";`,
    `        proxy_set_header ${WAKE_URI_HEADER} $request_uri;`,
    ...PANEL_ONLY_HEADERS.map((header) => `        proxy_hide_header ${header};`),
    `        proxy_read_timeout ${WAKE_READ_TIMEOUT};`,
    // nginx measures the body again in every location it passes through, and
    // `location /` already took it: without this an upload to an app that
    // sleeps would be a 413 here.
    "        client_max_body_size 100m;",
    ...(page ? ["        proxy_intercept_errors on;", `        error_page 502 504 =503 ${MAINTENANCE_PATH};`] : []),
    "    }",
  ];
}

/**
 * The tunnel of the app's errors: an envelope the SDK in the browser posts to
 * the app's own name, handed to the panel on this machine. Same origin for
 * the page, so no CORS and fewer ad-blockers in the way, and the panel itself
 * may stay private.
 *
 * The guard of `location /`, as for the wake: a visitor kept out of the app is
 * kept out of here. Neither the app's cookies nor the password reach the
 * panel, which reads the key from the envelope. 1 MB, the panel's own limit:
 * a bigger body stops at nginx. Its `proxy_pass` carries a path, so a deploy
 * without downtime never moves it (`retargetUpstream`).
 */
function errorsTunnelLocation(tunnel: SiteErrorsTunnel, guard: string[]): string[] {
  return [
    "",
    `    location = ${ERRORS_TUNNEL_PATH} {`,
    ...guard,
    `        proxy_pass http://127.0.0.1:${tunnel.panelPort}${ERRORS_TUNNEL_ROUTE};`,
    "        proxy_http_version 1.1;",
    '        proxy_set_header Cookie "";',
    '        proxy_set_header Authorization "";',
    "        proxy_set_header X-Real-IP $remote_addr;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    ...PANEL_ONLY_HEADERS.map((header) => `        proxy_hide_header ${header};`),
    "        client_max_body_size 1m;",
    "    }",
  ];
}

function proxyLocation(input: SiteInput): string[] {
  const guard = guardLines(input);
  const maintenance = input.maintenance ?? null;
  const sleep = input.sleep ?? null;
  const errorsTunnel = input.errorsTunnel ?? null;
  // A planned maintenance: everyone gets the page, except the secret link's
  // cookie. `if` with nothing but `return` inside is the use nginx documents
  // as safe.
  const closed =
    maintenance?.planned && maintenance.bypassToken !== null
      ? [`        if ($cookie_${BYPASS_COOKIE} != "${maintenance.bypassToken}") {`, "            return 503;", "        }"]
      : [];

  return [
    "    location / {",
    ...closed,
    ...guard,
    // The password is nginx's business: the app never sees it.
    ...(input.auth ? ['        proxy_set_header Authorization "";'] : []),
    `        proxy_pass http://127.0.0.1:${input.upstreamPort};`,
    "        proxy_http_version 1.1;",
    "        proxy_set_header Host $host;",
    "        proxy_set_header X-Real-IP $remote_addr;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_set_header X-Forwarded-Host $host;",
    // WebSockets: without these two the upgrade is dropped at the proxy.
    "        proxy_set_header Upgrade $http_upgrade;",
    "        proxy_set_header Connection $runpanel_connection_upgrade;",
    "        proxy_read_timeout 300s;",
    "        proxy_send_timeout 300s;",
    // nginx's default is 1 MB, which turns the first upload into a 413.
    "        client_max_body_size 100m;",
    // Only nginx's own errors — refused, timed out, cut short, or the `return
    // 503` above: without `proxy_intercept_errors` an error page the app
    // sends itself goes through untouched. As 503, so search engines wait.
    ...(sleep ? sleepErrorPages(maintenance !== null) : maintenance ? [`        error_page 502 503 504 =503 ${MAINTENANCE_PATH};`] : []),
    "    }",
    ...(maintenance ? maintenanceLocations(input, maintenance, guard) : []),
    ...(sleep ? wakeLocation(sleep, maintenance !== null, guard) : []),
    ...(errorsTunnel ? errorsTunnelLocation(errorsTunnel, guard) : []),
  ];
}

/**
 * `location /`'s error pages when the app sleeps: nginx's own 502 and 504 —
 * nobody at the app's port — go to the panel, whatever answer it gives
 * (`=` keeps the panel's status); the planned maintenance's 503 still goes to
 * its page. `recursive_error_pages` here, at the first hop: nginx decides
 * whether a second error page may follow by the location where the first one
 * happened, and the second is the panel not answering either, turned into the
 * maintenance page in the wake's location.
 */
function sleepErrorPages(page: boolean): string[] {
  return [
    "        recursive_error_pages on;",
    `        error_page 502 504 = ${WAKE_PATH};`,
    ...(page ? [`        error_page 503 =503 ${MAINTENANCE_PATH};`] : []),
  ];
}

/** The one line of a project's block that names its upstream, as `proxyLocation` writes it. */
const UPSTREAM_LINE = /^(\s*proxy_pass http:\/\/127\.0\.0\.1:)(\d{1,5})(;\s*)$/gm;

/**
 * A project's block with its upstream moved to `port`, and nothing else
 * changed — the switch of a deploy without downtime (lib/zero-downtime.ts).
 *
 * Worked on the block as it is on disk rather than rendered again from the
 * store: the switch must change the port and only the port, whatever else is
 * waiting to be applied, so the `nginx -t` that follows judges that alone.
 * Every port in the block moves, whichever it was: it is one app's block.
 * Null when there is no upstream to move — a twin that only redirects.
 */
export function retargetUpstream(block: string, port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Porta non valida: ${port}`);
  let found = false;
  const moved = block.replace(UPSTREAM_LINE, (_line, head: string, _old: string, tail: string) => {
    found = true;
    return `${head}${port}${tail}`;
  });
  return found ? moved : null;
}

/**
 * What a line of a name's log holds, one JSON object a line — the shape
 * `parseLine` in lib/traffic.ts reads. `escape=json` (nginx 1.11.8) escapes
 * whatever a visitor sends: a quote in a user agent cannot end the value.
 * `mt` is the maintenance page's header, so the panel's own answers are told
 * from the app's.
 */
const TRAFFIC_FIELDS = [
  '"t":$msec',
  '"m":"$request_method"',
  '"u":"$request_uri"',
  '"s":$status',
  '"b":$bytes_sent',
  '"ut":"$upstream_response_time"',
  '"ct":"$sent_http_content_type"',
  `"mt":"$sent_http_${MAINTENANCE_HEADER.toLowerCase().replace(/-/g, "_")}"`,
  '"r":"$http_referer"',
  '"a":"$http_user_agent"',
  '"ip":"$remote_addr"',
].join(",");

/** The log's file in `LOGS_DIR`: never a `.conf`, and never in the directory an apply swaps. */
export function accessLogFileName(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido per nginx: ${hostname}`);
  return `${hostname}.access.log`;
}

/**
 * The format's name, one per name: two `log_format` with the same name are a
 * fatal `nginx -t` error, and every name's file declares its own.
 */
export function logFormatName(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido per nginx: ${hostname}`);
  return `runpanel_${hostname}`;
}

/** The format, at the top of the name's file: the include reads it at `http` level, before the server that uses it. */
export function trafficLogFormat(hostname: string): string {
  return `log_format ${logFormatName(hostname)} escape=json '{${TRAFFIC_FIELDS}}';`;
}

/** The server's own log lines, buffered: a write every 32 KB or every few seconds, not one a request. */
function trafficLogLines(hostname: string, traffic: SiteTraffic): string[] {
  return [
    `    access_log ${LOGS_DIR}/${accessLogFileName(hostname)} ${logFormatName(hostname)} buffer=32k flush=${TRAFFIC_LOG_FLUSH};`,
    ...(traffic.copyToNginxLog ? [`    access_log ${NGINX_ACCESS_LOG} combined;`] : []),
    "",
  ];
}

/** Whether this nginx can write the JSON log: `escape=json` arrived in 1.11.8. */
export function jsonLogSupported(versionOutput: string | null): boolean {
  const match = versionOutput?.match(/nginx\/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major !== 1 ? major > 1 : minor !== 11 ? minor > 11 : patch >= 8;
}

/**
 * Whether a failed `nginx -t` is the logs' fault: an `[emerg]` that names
 * `LOGS_DIR` — SELinux refusing the directory, a permission. Not a block's
 * fault, so `blamedNames` sees nothing in it, and left alone it would stop
 * every apply after it: the panel turns the statistics off instead.
 */
export function logPathBlamed(output: string): boolean {
  return output.split(/\r?\n/).some((line) => line.includes("[emerg]") && line.includes(`${LOGS_DIR}/`));
}

/** A `location /` that only sends the visitor on, with the path and query they asked for. */
function redirectLocation(target: string): string[] {
  return ["    location / {", `        return 301 ${target}$request_uri;`, "    }"];
}

/**
 * One name's server blocks.
 *
 * Port 80 always exists: it is where Let's Encrypt looks for the challenge and
 * where the panel's routing check lands, and neither is behind the allow list —
 * a restriction must not be able to stop a certificate from renewing. Once a
 * certificate exists, port 80 only redirects and the app moves to 443.
 *
 * A name that redirects to another serves no app at all: both ports send the
 * visitor straight to the other name, in one hop rather than through its own
 * HTTPS first.
 */
export function renderSite(input: SiteInput): string {
  assertSite(input);
  const v6 = (line: string) => (input.ipv6 ? [line] : []);
  const http2Listen = input.http2 === "listen" ? " http2" : "";
  // Server-wide, so the allow list, the log and the headers the app gets all
  // see the visitor rather than Cloudflare.
  const realIp = input.cloudflare
    ? [...CLOUDFLARE_RANGES.map((range) => `    set_real_ip_from ${range};`), "    real_ip_header CF-Connecting-IP;", ""]
    : [];
  const elsewhere = input.redirect
    ? redirectLocation(`${input.redirect.https ? "https" : "http"}://${input.redirect.hostname}`)
    : null;
  const app = elsewhere ?? proxyLocation(input);
  // Only on the server that serves the app; a name that redirects logs as before.
  const traffic = input.traffic && !elsewhere ? input.traffic : null;
  const format = traffic ? [trafficLogFormat(input.hostname), ""] : [];
  const logs = traffic ? trafficLogLines(input.hostname, traffic) : [];

  const http = [
    "server {",
    "    listen 80;",
    ...v6("    listen [::]:80;"),
    `    server_name ${input.hostname};`,
    "",
    ...realIp,
    ...(input.certificate ? [] : logs),
    "    location ^~ /.well-known/acme-challenge/ {",
    `        root ${WEBROOT_DIR};`,
    '        default_type "text/plain";',
    "        try_files $uri =404;",
    "    }",
    "",
    `    location = ${CHECK_PATH} {`,
    '        default_type "text/plain";',
    `        return 200 "${input.checkToken}";`,
    "    }",
    "",
    ...(input.certificate ? (elsewhere ?? redirectLocation("https://$host")) : app),
    "}",
  ];

  const https = input.certificate
    ? [
        "",
        "server {",
        `    listen 443 ssl${http2Listen};`,
        ...v6(`    listen [::]:443 ssl${http2Listen};`),
        ...(input.http2 === "directive" ? ["    http2 on;"] : []),
        `    server_name ${input.hostname};`,
        "",
        ...realIp,
        ...logs,
        `    ssl_certificate ${input.certificate.fullchain};`,
        `    ssl_certificate_key ${input.certificate.privkey};`,
        "    ssl_protocols TLSv1.2 TLSv1.3;",
        "",
        ...app,
        "}",
      ]
    : [];

  return [MANAGED, ...format, ...http, ...https, ""].join("\n");
}

/**
 * The panel's own name: what the owner opens instead of `http://<ip>:3000`.
 *
 * The panel keeps listening on its port as before — this is a second way in,
 * never the only one — so a block nginx refuses, a certificate that lapses or
 * nginx itself being down can cost the name, never the panel.
 */
export interface PanelSiteInput {
  hostname: string;
  /** The panel's own port, on loopback. */
  upstreamPort: number;
  /** Present once certbot has issued one; until then port 80 only says it is on its way. */
  certificate: { fullchain: string; privkey: string } | null;
  checkToken: string;
  ipv6: boolean;
  http2: Http2Syntax;
  /** The name is on the Cloudflare account: the visitor is read from `CF-Connecting-IP`. */
  cloudflare: boolean;
  /**
   * HSTS, in seconds, or null for none: see `panelHstsMaxAge`. Until the owner
   * makes this the panel's public address there is none, so trying the name
   * out and turning it off leaves every browser as it was.
   */
  hstsMaxAge: number | null;
}

/** Between two reads of a long-lived answer: the project page's events, a terminal, a log that is followed. */
export const PANEL_READ_TIMEOUT = "3600s";
/** HSTS for the first week after the name is adopted: a name turned off soon after frees browsers within a day. */
export const PANEL_HSTS_FIRST = 86_400;
/** After that, the panel's own two years — never with `includeSubDomains`, see `renderPanelSite`. */
export const PANEL_HSTS_FULL = 63_072_000;
const PANEL_HSTS_RAMP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long browsers are told to use HTTPS only for the panel's name. None
 * until it is the public address, a day for the week after, two years from
 * then. The step up happens at whichever apply comes next — the renewals run
 * one twice a day. A name adopted with no date (typed into the setting by
 * hand) counts as adopted now.
 */
export function panelHstsMaxAge(adopted: boolean, adoptedAt: string | null, now = Date.now()): number | null {
  if (!adopted) return null;
  const since = adoptedAt ? Date.parse(adoptedAt) : Number.NaN;
  return !Number.isNaN(since) && now - since >= PANEL_HSTS_RAMP_MS ? PANEL_HSTS_FULL : PANEL_HSTS_FIRST;
}
/** What port 80 answers before the certificate exists. ASCII and no `$`: nginx would read one as a variable. */
const PANEL_WAITING = "RunPanel: il certificato HTTPS di questo indirizzo sta arrivando. Nel frattempo apri il pannello dal suo solito indirizzo.";

/**
 * The panel's name, on the same two ports as a project's and with the same
 * challenge and routing check, but in front of the panel. Where it differs:
 *
 *   - No plain HTTP to the panel, ever. A project is served over HTTP while it
 *     waits for its certificate; the panel already has a plain-HTTP way in, its
 *     port, and a second one on a public name would only be one more place a
 *     password crosses the internet in clear. Port 80 answers the challenge and
 *     the check, and then either says the certificate is coming or redirects.
 *   - Long-lived and unbuffered, both ways. The project page streams its events
 *     (SSE), a terminal stays open, an upload goes straight through instead of
 *     waiting in a temporary file: an hour between reads where a project gets
 *     five minutes, and nginx's gzip off so it never holds an event back.
 *   - No body limit of nginx's own: each route of the panel enforces its own
 *     (100 MB for an archive), and a second, different one here would only turn
 *     an upload the panel accepts into a 413 it never saw.
 *   - The forwarded headers are nginx's alone. `X-Forwarded-For` is set to the
 *     peer, not appended to what the visitor sent, so through this block nobody
 *     can hand the panel an address of their choosing; `Host`,
 *     `X-Forwarded-Host` and `X-Forwarded-Proto` replace the visitor's too.
 *     Whether the panel believes `X-Forwarded-For` at all is still
 *     `RUNPANEL_TRUSTED_PROXY_HOPS`: its port stays open, and there the header
 *     is whatever the client typed.
 *   - HSTS is set here, not passed on. The panel's own header carries
 *     `includeSubDomains`, which on a name like `esempio.it` would pin every
 *     project of the domain — some of them still waiting for a certificate —
 *     to HTTPS for two years. And it is only sent once the owner adopted the
 *     name, ramping up (`hstsMaxAge`).
 *   - Only this name on 443. When no other block claims to be nginx's default
 *     server for 443, the first one read is — possibly this — and every name
 *     that reaches the machine would land on the panel: anything else gets 421.
 *   - The check answers on 443 too, readable from any origin: the browser of
 *     whoever is setting it up proves the name reaches this server with a valid
 *     certificate before the panel offers to make it its address. The token is
 *     public anyway — port 80 hands it to anyone who asks.
 */
export function renderPanelSite(input: PanelSiteInput): string {
  assertSite({ ...input, allow: null, auth: null, redirect: null });
  if (
    input.hstsMaxAge !== null &&
    (!Number.isInteger(input.hstsMaxAge) || input.hstsMaxAge < 0 || input.hstsMaxAge > PANEL_HSTS_FULL)
  ) {
    throw new Error(`Durata HSTS non valida: ${input.hstsMaxAge}`);
  }
  const v6 = (line: string) => (input.ipv6 ? [line] : []);
  const http2Listen = input.http2 === "listen" ? " http2" : "";
  const realIp = input.cloudflare
    ? [...CLOUDFLARE_RANGES.map((range) => `    set_real_ip_from ${range};`), "    real_ip_header CF-Connecting-IP;", ""]
    : [];
  const check = (readableAnywhere: boolean) => [
    `    location = ${CHECK_PATH} {`,
    '        default_type "text/plain";',
    ...(readableAnywhere
      ? ['        add_header Access-Control-Allow-Origin "*" always;', '        add_header Cache-Control "no-store" always;']
      : []),
    `        return 200 "${input.checkToken}";`,
    "    }",
  ];

  const http = [
    "server {",
    "    listen 80;",
    ...v6("    listen [::]:80;"),
    `    server_name ${input.hostname};`,
    "",
    ...realIp,
    "    location ^~ /.well-known/acme-challenge/ {",
    `        root ${WEBROOT_DIR};`,
    '        default_type "text/plain";',
    "        try_files $uri =404;",
    "    }",
    "",
    ...check(false),
    "",
    "    location / {",
    ...(input.certificate
      ? ["        return 301 https://$host$request_uri;"]
      : ['        default_type "text/plain";', `        return 503 "${PANEL_WAITING}";`]),
    "    }",
    "}",
  ];

  const https = input.certificate
    ? [
        "",
        "server {",
        `    listen 443 ssl${http2Listen};`,
        ...v6(`    listen [::]:443 ssl${http2Listen};`),
        ...(input.http2 === "directive" ? ["    http2 on;"] : []),
        `    server_name ${input.hostname};`,
        "",
        ...realIp,
        `    ssl_certificate ${input.certificate.fullchain};`,
        `    ssl_certificate_key ${input.certificate.privkey};`,
        "    ssl_protocols TLSv1.2 TLSv1.3;",
        "",
        `    if ($host != "${input.hostname}") {`,
        "        return 421;",
        "    }",
        "",
        ...check(true),
        "",
        "    location / {",
        `        proxy_pass http://127.0.0.1:${input.upstreamPort};`,
        "        proxy_http_version 1.1;",
        "        proxy_set_header Host $host;",
        "        proxy_set_header X-Real-IP $remote_addr;",
        "        proxy_set_header X-Forwarded-For $remote_addr;",
        "        proxy_set_header X-Forwarded-Proto $scheme;",
        "        proxy_set_header X-Forwarded-Host $host;",
        "        proxy_set_header Upgrade $http_upgrade;",
        "        proxy_set_header Connection $runpanel_connection_upgrade;",
        "        proxy_buffering off;",
        "        proxy_request_buffering off;",
        "        gzip off;",
        `        proxy_read_timeout ${PANEL_READ_TIMEOUT};`,
        `        proxy_send_timeout ${PANEL_READ_TIMEOUT};`,
        "        client_max_body_size 0;",
        "        proxy_hide_header Strict-Transport-Security;",
        ...(input.hstsMaxAge !== null
          ? [`        add_header Strict-Transport-Security "max-age=${input.hstsMaxAge}" always;`]
          : []),
        "    }",
        "}",
      ]
    : [];

  return [MANAGED, `# The panel itself: its own port ${input.upstreamPort} stays open, this is a second way in.`, ...http, ...https, ""].join(
    "\n"
  );
}

/**
 * The one file RunPanel adds to nginx's own configuration.
 *
 * The map every block uses lives here, ahead of the include, rather than in a
 * file of its own among the sites: no file name sorts before every hostname
 * (`0.esempio.it.conf` comes before `00-…`). It is under RunPanel's own name
 * because plenty of setups already define a `$connection_upgrade`, and
 * defining it twice is a fatal `nginx -t` error.
 */
export function renderInclude(): string {
  return [
    "# RunPanel: the domains it manages. Delete this file to take them all down.",
    "map $http_upgrade $runpanel_connection_upgrade {",
    "    default upgrade;",
    "    ''      close;",
    "}",
    `include ${SITES_DIR}/*.conf;`,
    "",
  ].join("\n");
}

export function siteFileName(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido per nginx: ${hostname}`);
  return `${hostname}.conf`;
}

/**
 * The password file sits beside the block, so the same swap that changes one
 * changes the other — and the include's `*.conf` never reads it as configuration.
 */
export function htpasswdFileName(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido per nginx: ${hostname}`);
  return `${hostname}.htpasswd`;
}

function htpasswdPath(hostname: string): string {
  return `${SITES_DIR}/${htpasswdFileName(hostname)}`;
}

/**
 * The maintenance page beside the block, swapped with it: one name's page can
 * never belong to another name's block. Read by nginx's workers, so
 * world-readable like the blocks — it holds nothing the visitors don't see.
 */
export function maintenanceFileName(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido per nginx: ${hostname}`);
  return `${hostname}.maintenance.html`;
}

/** Read by nginx's workers on every request, so world-readable like the blocks: it holds only the hash. */
export function renderHtpasswd(auth: { user: string; hash: string }): string {
  if (!AUTH_USER.test(auth.user) || !AUTH_HASH.test(auth.hash)) throw new Error("Credenziali non valide per nginx");
  return `${auth.user}:${auth.hash}\n`;
}

/** Exactly two commands, so the panel's user gains no other way into root. */
export function renderSudoers(user: string, nginxPath: string): string {
  if (!USER.test(user)) throw new Error(`Utente non valido: ${user}`);
  if (!SAFE_PATH.test(nginxPath)) throw new Error(`Percorso di nginx non valido: ${nginxPath}`);
  return `${user} ALL=(root) NOPASSWD: ${nginxPath} -t, ${nginxPath} -s reload\n`;
}

/** Single-quote for /bin/sh, closing and reopening around any quote inside. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * What root runs when the panel asks: `test` checks the configuration, `reload`
 * checks it again and reloads. The verdict goes to `RESULTS_DIR` through a
 * temporary file and a rename, so the panel never reads half of one.
 *
 * It never reads the request file — only its arrival matters — so a request
 * the panel's user replaced with a link to something of root's leaks nothing.
 */
export function renderApplyScript(nginxPath: string): string {
  if (!SAFE_PATH.test(nginxPath)) throw new Error(`Percorso di nginx non valido: ${nginxPath}`);
  return [
    "#!/bin/sh",
    "# Installed by RunPanel and run by runpanel-nginx@.service: never by hand.",
    `dir=${RESULTS_DIR}`,
    'case "$1" in',
    `  test) { ${nginxPath} -t; echo "exit=$?"; } > "$dir/test.tmp" 2>&1 && mv -f "$dir/test.tmp" "$dir/test" ;;`,
    `  reload) { ${nginxPath} -t && ${nginxPath} -s reload; echo "exit=$?"; } > "$dir/reload.tmp" 2>&1 && mv -f "$dir/reload.tmp" "$dir/reload" ;;`,
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n");
}

/**
 * The service the two path units start, one instance per action.
 *
 * `RuntimeDirectoryPreserve` matters: a oneshot stops the moment it is done,
 * and without it systemd would delete the verdict before the panel read it.
 */
export function renderApplyService(): string {
  return [
    "[Unit]",
    "Description=RunPanel: nginx %i, when the panel asks",
    "",
    "[Service]",
    "Type=oneshot",
    "RuntimeDirectory=runpanel-proxy",
    "RuntimeDirectoryMode=0755",
    "RuntimeDirectoryPreserve=yes",
    `ExecStart=${APPLY_SCRIPT_PATH} %i`,
    "",
  ].join("\n");
}

export function renderPathUnit(action: RequestAction): string {
  return [
    "[Unit]",
    `Description=RunPanel: nginx ${action} requests`,
    "",
    "[Path]",
    `PathChanged=${REQUESTS_DIR}/${action}`,
    `Unit=runpanel-nginx@${action}.service`,
    "",
    "[Install]",
    "WantedBy=paths.target",
    "",
  ].join("\n");
}

function teeCommand(path: string, content: string): string {
  return `sudo tee ${path} > /dev/null <<'RUNPANEL_EOF'\n${content}RUNPANEL_EOF`;
}

/**
 * The commands to paste, for a panel that cannot do the setup itself — not
 * root, or root under a unit whose `ProtectSystem=full` makes /etc read-only.
 *
 * The sudoers line, when there is one, is checked with `visudo` before it is
 * installed, not after: a file with a syntax error under `/etc/sudoers.d`
 * disables sudo for the whole machine, and then nothing on this list can be run
 * to undo it. It is staged in a `mktemp` file rather than a fixed name in /tmp,
 * which another local user could have planted as a symlink.
 */
export function setupCommands(input: {
  user: string;
  uid: number;
  gid: number;
  nginxPath: string;
  method: ReloadMethod;
}): string[] {
  const owner = `-o ${input.uid} -g ${input.gid}`;
  const dirs = [PROXY_ROOT, SITES_DIR, WEBROOT_DIR, ...(input.method === "systemd" ? [REQUESTS_DIR] : [])];

  const reload =
    input.method === "systemd"
      ? [
          teeCommand(APPLY_SCRIPT_PATH, renderApplyScript(input.nginxPath)),
          `sudo chmod 0755 ${APPLY_SCRIPT_PATH}`,
          teeCommand(`/etc/systemd/system/${APPLY_SERVICE}`, renderApplyService()),
          ...REQUEST_ACTIONS.map((action) => teeCommand(`/etc/systemd/system/${pathUnit(action)}`, renderPathUnit(action))),
          `sudo systemctl daemon-reload && sudo systemctl enable --now ${REQUEST_ACTIONS.map(pathUnit).join(" ")}`,
        ]
      : input.method === "sudo"
        ? [
            `f=$(mktemp) && printf '%s' ${shellQuote(renderSudoers(input.user, input.nginxPath))} > "$f" && sudo visudo -cf "$f" && sudo install -o root -g root -m 0440 "$f" ${SUDOERS_PATH}; rm -f "$f"`,
          ]
        : [];

  return [
    `sudo install -d ${owner} -m 0755 ${dirs.join(" ")}`,
    `sudo install -d ${owner} -m 0700 ${LETSENCRYPT_DIR} ${CERTBOT_DIR}`,
    teeCommand(NGINX_INCLUDE_PATH, renderInclude()),
    ...reload,
    `sudo ${input.nginxPath} -t && sudo ${input.nginxPath} -s reload`,
  ];
}

/** Undoes `setupCommands`, whichever way it went. The certificates go too. */
export function teardownCommands(nginxPath: string): string[] {
  const units = [...REQUEST_ACTIONS.map(pathUnit)];
  return [
    `sudo systemctl disable --now ${units.join(" ")} 2>/dev/null; true`,
    `sudo rm -f ${NGINX_INCLUDE_PATH} ${SUDOERS_PATH} ${APPLY_SCRIPT_PATH} /etc/systemd/system/${APPLY_SERVICE} ${units.map((u) => `/etc/systemd/system/${u}`).join(" ")}`,
    `sudo ${nginxPath} -t && sudo ${nginxPath} -s reload`,
    `sudo rm -rf ${PROXY_ROOT} ${RESULTS_DIR}`,
  ];
}

/**
 * Read a verdict the apply script left: everything nginx said, then `exit=N`.
 * Null while it is not a whole one.
 */
export function parseVerdict(text: string): { ok: boolean; output: string } | null {
  const match = text.match(/exit=(\d+)\s*$/);
  if (!match) return null;
  return { ok: match[1] === "0", output: text.slice(0, match.index).trim() };
}

/** certbot's state, kept under the proxy's own directory so it never needs root. */
export function certbotDirs(): string[] {
  return ["--config-dir", LETSENCRYPT_DIR, "--work-dir", `${CERTBOT_DIR}/work`, "--logs-dir", `${CERTBOT_DIR}/logs`];
}

/**
 * How Let's Encrypt is shown the name is ours: a file it fetches over port 80,
 * or a TXT record the hook publishes through Cloudflare's API. The second needs
 * neither port 80 nor the name pointing straight at this server, which is what
 * a name behind Cloudflare's proxy is missing.
 */
export type Challenge = "http" | "cloudflare";

/**
 * The hook as certbot runs it, through a shell. `node` by name, found on the
 * PATH the panel gives certbot — which has the panel's own node on it — so an
 * upgraded Node does not leave a dead path behind in the renewal settings.
 */
export function cloudflareHookCommand(phase: "auth" | "cleanup"): string {
  return `node ${CLOUDFLARE_HOOK_PATH} ${phase}`;
}

export function certbotIssueArgs(hostname: string, email: string | null, challenge: Challenge = "http"): string[] {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido: ${hostname}`);
  const proof =
    challenge === "cloudflare"
      ? [
          "--manual",
          "--preferred-challenges",
          "dns",
          "--manual-auth-hook",
          cloudflareHookCommand("auth"),
          "--manual-cleanup-hook",
          cloudflareHookCommand("cleanup"),
        ]
      : ["--webroot", "-w", WEBROOT_DIR];
  return [
    "certonly",
    ...proof,
    "-d",
    hostname,
    "--cert-name",
    hostname,
    "--non-interactive",
    "--agree-tos",
    "--keep-until-expiring",
    ...(email ? ["--email", email, "--no-eff-email"] : ["--register-unsafely-without-email"]),
    ...certbotDirs(),
  ];
}

export function certbotRenewArgs(): string[] {
  // `--no-directory-hooks`: certbot would otherwise run whatever sits in
  // `renewal-hooks/` under its config dir, which the panel's user, and so
  // every native project, can write to.
  return ["renew", "--non-interactive", "--no-directory-hooks", ...certbotDirs()];
}

export function certbotDeleteArgs(hostname: string): string[] {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido: ${hostname}`);
  return ["delete", "--cert-name", hostname, "--non-interactive", ...certbotDirs()];
}

/** Where certbot keeps how a certificate is renewed. */
export function renewalConfPath(hostname: string): string {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido: ${hostname}`);
  return `${LETSENCRYPT_DIR}/renewal/${hostname}.conf`;
}

/** Which challenge a certificate's renewal settings repeat. */
export function renewalChallenge(conf: string): Challenge {
  return /^\s*authenticator\s*=\s*manual\s*$/m.test(conf) && conf.includes(CLOUDFLARE_HOOK_PATH) ? "cloudflare" : "http";
}

/**
 * The hook certbot runs for a domain on Cloudflare: `auth` publishes the TXT
 * record and waits until Cloudflare's own nameservers give it back, `cleanup`
 * removes it. Plain JavaScript for the node already on the machine, nothing to
 * install — and the panel writes it again before every run, so it is never
 * older than the panel.
 *
 * Its failures are printed after `RunPanel:`, which is what `certbotFailure`
 * looks for: certbot itself would only report Let's Encrypt not finding the
 * record, not why it was never there.
 */
export function renderCloudflareHook(): string {
  return String.raw`// Written by RunPanel before every certbot run, and run by certbot: the DNS-01
// challenge through Cloudflare's API. Do not edit, it is rewritten.
import { promises as dns } from "node:dns";

const CLOUDFLARE = "https://api.cloudflare.com/client/v4";
// Only the suite points this elsewhere, at a stand-in with no DNS behind it.
const api = process.env.RUNPANEL_CLOUDFLARE_API || CLOUDFLARE;
const token = process.env.${CLOUDFLARE_TOKEN_ENV};
const domain = process.env.CERTBOT_DOMAIN;
const value = process.env.CERTBOT_VALIDATION;
const record = "_acme-challenge." + domain;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CloudflareError extends Error {
  constructor(message, codes) {
    super(message);
    this.codes = codes;
  }
}

async function cloudflare(path, init) {
  let res;
  try {
    res = await fetch(api + path, {
      ...init,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new Error("Cloudflare non risponde (" + err.message + ")");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.success) {
    const errors = (body && body.errors) || [];
    const why = errors.map((e) => e.message).join("; ") || "HTTP " + res.status;
    throw new CloudflareError("Cloudflare ha rifiutato la richiesta: " + why, errors.map((e) => e.code));
  }
  return body.result;
}

// The zone holding the name: the name itself, or its closest parent the token sees.
async function findZone() {
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zones = await cloudflare("/zones?name=" + encodeURIComponent(labels.slice(i).join(".")));
    if (zones.length > 0) return zones[0];
  }
  throw new Error("il token Cloudflare non vede nessuna zona che contenga " + domain);
}

// Let's Encrypt asks Cloudflare's own nameservers, and an answer it gets too
// early is cached against us: wait until they give the value back, then a few
// seconds more for the rest of Cloudflare's network.
async function published(zone) {
  if (api !== CLOUDFLARE) return;
  const servers = [];
  for (const ns of zone.name_servers || []) servers.push(...(await dns.resolve4(ns).catch(() => [])));
  if (servers.length === 0) return sleep(30000);
  const resolver = new dns.Resolver({ timeout: 3000, tries: 1 });
  resolver.setServers(servers);
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const rows = await resolver.resolveTxt(record).catch(() => []);
    if (rows.some((chunks) => chunks.join("") === value)) break;
    await sleep(2000);
  }
  await sleep(10000);
}

async function auth() {
  const zone = await findZone();
  try {
    await cloudflare("/zones/" + zone.id + "/dns_records", {
      method: "POST",
      body: JSON.stringify({ type: "TXT", name: record, content: value, ttl: 60 }),
    });
  } catch (err) {
    // 81058: the identical record, left by a run that stopped before its cleanup.
    if (!(err instanceof CloudflareError && err.codes.includes(81058))) throw err;
  }
  await published(zone);
}

async function cleanup() {
  const zone = await findZone();
  const query = "?type=TXT&per_page=100&name=" + encodeURIComponent(record);
  for (const row of await cloudflare("/zones/" + zone.id + "/dns_records" + query)) {
    // Cloudflare may hand TXT content back quoted.
    if (String(row.content).replace(/^"(.*)"$/, "$1") === value) {
      await cloudflare("/zones/" + zone.id + "/dns_records/" + row.id, { method: "DELETE" });
    }
  }
}

try {
  if (!token) throw new Error("manca il token Cloudflare: ricollegalo dalla pagina Domini.");
  if (!domain || !value) throw new Error("certbot non ha passato il nome o il valore da pubblicare.");
  if (process.argv[2] === "auth") await auth();
  else if (process.argv[2] === "cleanup") await cleanup();
  else throw new Error("fase sconosciuta: " + process.argv[2]);
} catch (err) {
  console.error("RunPanel: " + (err instanceof Error ? err.message : String(err)));
  // exitCode, not exit(): exiting while fetch still holds its sockets aborts
  // Node on Windows with a libuv assertion instead of a clean 1.
  process.exitCode = 1;
}
`;
}

export function certificatePaths(hostname: string): { fullchain: string; privkey: string } {
  if (!HOSTNAME.test(hostname)) throw new Error(`Nome non valido: ${hostname}`);
  const dir = `${LETSENCRYPT_DIR}/live/${hostname}`;
  return { fullchain: `${dir}/fullchain.pem`, privkey: `${dir}/privkey.pem` };
}

/**
 * The names `nginx -t` says it ignored because another block already claims
 * them on the same port.
 *
 * Only a warning to nginx, which keeps the first block it read and serves that
 * one. The include sits in `conf.d`, read before `sites-enabled` on Debian, so
 * the first one would be ours: a project could quietly take over a name the
 * operator's own configuration serves — the panel's, for instance.
 */
export function conflictingNames(output: string): string[] {
  const names = new Set<string>();
  for (const match of output.matchAll(/conflicting server name "([^"]+)"/g)) {
    names.add(match[1].toLowerCase());
  }
  return [...names];
}

/**
 * The managed names a failed `nginx -t` points at: a block whose file it
 * quotes, or a certificate it could not load.
 *
 * Only `[emerg]` lines count — warnings quote file names too, and a warning
 * fails nothing. Without this one unreadable certificate would stop every name
 * on the server from being applied, the ones that have nothing wrong included.
 */
export function blamedNames(output: string): { blocks: string[]; certificates: string[] } {
  const blocks = new Set<string>();
  const certificates = new Set<string>();
  const block = new RegExp(`${SITES_DIR}/([a-z0-9.-]+)\\.conf`, "g");
  const certificate = new RegExp(`${LETSENCRYPT_DIR}/live/([a-z0-9.-]+)/`, "g");
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes("[emerg]")) continue;
    for (const match of line.matchAll(certificate)) certificates.add(match[1]);
    for (const match of line.matchAll(block)) if (!certificates.has(match[1])) blocks.add(match[1]);
  }
  return { blocks: [...blocks], certificates: [...certificates] };
}

/**
 * The lines of a failed certbot run worth showing.
 *
 * Its output is long and mostly progress; what the operator needs is the
 * `Detail:` line from Let's Encrypt ("DNS problem: NXDOMAIN looking up A for
 * ...") or, failing that, the last lines it printed. A failure of the
 * Cloudflare hook comes first: it is the cause, and Let's Encrypt's "no TXT
 * record found" only the consequence.
 */
export function certbotFailure(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Wherever certbot puts it: older versions print the hook's output inline.
  const hook = [
    ...new Set(lines.filter((line) => line.includes("RunPanel: ")).map((line) => line.slice(line.indexOf("RunPanel: ") + 10))),
  ];
  const detail = lines.filter((line) => /^(Detail|Type|Domain):/i.test(line));
  const picked = hook.length > 0 ? hook : detail.length > 0 ? detail : lines.slice(-4);
  return picked.join(" ").slice(0, 500) || "certbot non ha detto perché";
}
