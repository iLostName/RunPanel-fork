import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

/**
 * Domains as nginx sees them: which names are accepted, and the exact
 * configuration and commands that come out.
 *
 * This is the boundary between operator text and a file a root process loads,
 * so most checks here are refusals — a name, a rule or a path that would
 * become a directive must never reach the output. The rest pins what a block
 * must contain for a certificate to renew and a restriction to hold.
 *
 * Standalone: `lib/proxy-names.ts` and `services/proxy/render.ts` have no
 * imports, so this runs with no nginx, no certbot and no Linux.
 */
export const meta = { name: "proxy-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("proxy-unit");
  const names = await import(pathToFileURL(join(repoRoot, "lib", "proxy-names.ts")).href);
  const render = await import(pathToFileURL(join(repoRoot, "services", "proxy", "render.ts")).href);
  const { normalizeDomain, normalizeSubdomain, hostnameFor, isHostname, zoneFor, wwwTwin } = names;

  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };

  // --- names -------------------------------------------------------------------
  r.check("a domain is lowercased and loses its trailing dot", normalizeDomain(" Esempio.IT. ") === "esempio.it", String(normalizeDomain(" Esempio.IT. ")));
  r.check("a domain of several labels is accepted", normalizeDomain("clienti.esempio.co.uk") === "clienti.esempio.co.uk");
  r.check("a punycode domain is accepted", normalizeDomain("xn--bcher-kva.it") === "xn--bcher-kva.it");
  for (const bad of ["localhost", "esempio", "*.esempio.it", "http://esempio.it", "esempio.it/x", "es_empio.it", "-esempio.it", "esempio-.it", "esem pio.it", "1.2.3.4", "esempio.it;", "", `${"a".repeat(64)}.it`]) {
    r.check(`the domain ${JSON.stringify(bad)} is refused`, normalizeDomain(bad) === null, String(normalizeDomain(bad)));
  }

  r.check("a subdomain is lowercased", normalizeSubdomain(" App ") === "app");
  r.check("a subdomain may hold hyphens and digits", normalizeSubdomain("api-v2") === "api-v2");
  r.check("an empty subdomain means the domain itself", normalizeSubdomain("  ") === "" && hostnameFor("", "esempio.it") === "esempio.it");
  for (const bad of ["a.b", "-app", "app-", "*", "ap p", "app;", "_app"]) {
    r.check(`the subdomain ${JSON.stringify(bad)} is refused`, normalizeSubdomain(bad) === null, String(normalizeSubdomain(bad)));
  }

  r.check("the full name is the two joined", hostnameFor("app", "esempio.it") === "app.esempio.it");
  r.check("a full name past 253 characters is refused", hostnameFor("a".repeat(63), `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.it`) === null);
  r.check("a stored hostname passes the renderer's check", isHostname("app.esempio.it") === true);
  r.check("the domain itself is a hostname too", isHostname("esempio.it") === true);

  r.check("a domain is in its own zone", zoneFor("esempio.it", ["altro.it", "esempio.it"]) === "esempio.it");
  r.check("a domain under a zone is in it", zoneFor("clienti.esempio.it", ["esempio.it"]) === "esempio.it");
  r.check("the closest zone wins", zoneFor("a.clienti.esempio.it", ["esempio.it", "clienti.esempio.it"]) === "clienti.esempio.it");
  r.check("a name that only ends the same way is not in the zone", zoneFor("altroesempio.it", ["esempio.it"]) === null);
  r.check("no zones, no zone", zoneFor("esempio.it", []) === null);

  r.check("the domain's twin is its www", JSON.stringify(wwwTwin("", "esempio.it")) === JSON.stringify({ subdomain: "www", hostname: "www.esempio.it" }));
  r.check("www's twin is the domain itself", JSON.stringify(wwwTwin("www", "esempio.it")) === JSON.stringify({ subdomain: "", hostname: "esempio.it" }));
  r.check("a domain under another has its own www", wwwTwin("", "clienti.esempio.it")?.hostname === "www.clienti.esempio.it");
  r.check("any other subdomain has no twin", wwwTwin("app", "esempio.it") === null);
  r.check("a twin too long for DNS is none", wwwTwin("", `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(60)}`) === null);

  // --- HTTP/2 syntax by nginx version ------------------------------------------------
  const { http2Syntax } = render;
  r.check("Ubuntu 24.04's 1.24 uses the listen parameter", http2Syntax("nginx version: nginx/1.24.0 (Ubuntu)") === "listen");
  r.check("1.25.1 switches to the directive", http2Syntax("nginx version: nginx/1.25.1") === "directive");
  r.check("1.27 uses the directive", http2Syntax("nginx version: nginx/1.27.3") === "directive");
  r.check("an nginx older than HTTP/2 gets none", http2Syntax("nginx version: nginx/1.9.4") === "none");
  r.check("an unreadable version gets none", http2Syntax(null) === "none" && http2Syntax("boh") === "none");

  // --- a block over HTTP ------------------------------------------------------------
  const token = "abcdefghijklmnopqrstuvwx";
  const base = {
    hostname: "app.esempio.it",
    upstreamPort: 3001,
    allow: null,
    certificate: null,
    checkToken: token,
    ipv6: true,
    http2: "directive",
    cloudflare: false,
    auth: null,
  };
  const plain = render.renderSite(base);
  r.check("it listens on 80, both families", plain.includes("    listen 80;") && plain.includes("    listen [::]:80;"));
  r.check("it names the host", plain.includes("server_name app.esempio.it;"));
  r.check("the challenge is served from the webroot", plain.includes(`root ${render.WEBROOT_DIR};`) && plain.includes("location ^~ /.well-known/acme-challenge/"));
  r.check("the routing check answers the token", plain.includes(`return 200 "${token}";`) && plain.includes(`location = ${render.CHECK_PATH}`));
  r.check("without a certificate the app is served on 80", plain.includes("proxy_pass http://127.0.0.1:3001;"));
  r.check("without a certificate there is no 443", !plain.includes("443"));
  r.check("an open name has no allow list", !plain.includes("allow ") && !plain.includes("deny all"));
  r.check("WebSockets go through", plain.includes("proxy_set_header Upgrade $http_upgrade;") && plain.includes("$runpanel_connection_upgrade"));
  r.check("the forwarded headers are set", plain.includes("X-Forwarded-Proto $scheme") && plain.includes("X-Forwarded-For $proxy_add_x_forwarded_for"));
  r.check("without IPv6 there is no [::] listen", !render.renderSite({ ...base, ipv6: false }).includes("[::]"));

  // --- with a certificate --------------------------------------------------------------
  const certificate = render.certificatePaths("app.esempio.it");
  const tls = render.renderSite({ ...base, certificate });
  // The managed-file comment comes first, then one block per port.
  const [port80, port443] = tls.split("\nserver {").slice(1);
  r.check("the certificate lives under the proxy's own directory", certificate.fullchain.startsWith(`${render.LETSENCRYPT_DIR}/live/app.esempio.it/`));
  r.check("port 80 then only redirects", port80.includes("return 301 https://$host$request_uri;") && !port80.includes("proxy_pass"));
  r.check("port 80 still serves the challenge, so renewals work", port80.includes("/.well-known/acme-challenge/"));
  r.check("443 carries the certificate", port443?.includes(`ssl_certificate ${certificate.fullchain};`) && port443.includes(`ssl_certificate_key ${certificate.privkey};`));
  r.check("443 proxies to the app", port443?.includes("proxy_pass http://127.0.0.1:3001;"));
  r.check("a recent nginx gets http2 on;", tls.includes("    http2 on;") && tls.includes("    listen 443 ssl;"));
  const old = render.renderSite({ ...base, certificate, http2: "listen" });
  r.check("an older nginx gets the listen parameter", old.includes("listen 443 ssl http2;") && !old.includes("http2 on;"));
  const none = render.renderSite({ ...base, certificate, http2: "none" });
  r.check("without HTTP/2 neither appears", !none.includes("http2"));

  // --- restricted ---------------------------------------------------------------------
  const limited = render.renderSite({ ...base, certificate, allow: ["192.168.1.0/24", "fd7a:115c:a1e0::/48"] });
  const [limited80, limited443] = limited.split("\nserver {").slice(1);
  r.check("the allow list is applied on 443", limited443?.includes("allow 192.168.1.0/24;") && limited443.includes("allow fd7a:115c:a1e0::/48;") && limited443.includes("deny all;"));
  r.check("this machine is always allowed", limited443?.includes("allow 127.0.0.1;") && limited443.includes("allow ::1;"));
  r.check("the challenge on 80 is not behind the list", !limited80.includes("deny all;"));
  const onlyHere = render.renderSite({ ...base, allow: [] });
  r.check("an empty list means this machine only", onlyHere.includes("allow 127.0.0.1;") && onlyHere.includes("deny all;") && !/allow \d+\.\d+\.\d+\.\d+\/\d+/.test(onlyHere));

  // --- behind Cloudflare's proxy ---------------------------------------------------------
  const proxied = render.renderSite({ ...base, certificate, cloudflare: true, allow: ["192.168.1.0/24"] });
  const [proxied80, proxied443] = proxied.split("\nserver {").slice(1);
  const believes = (block) => render.CLOUDFLARE_RANGES.every((range) => block.includes(`    set_real_ip_from ${range};`));
  r.check("both blocks read the visitor from CF-Connecting-IP", proxied80.includes("real_ip_header CF-Connecting-IP;") && proxied443?.includes("real_ip_header CF-Connecting-IP;"));
  r.check("and believe it only from Cloudflare's ranges", believes(proxied80) && believes(proxied443) && proxied.match(/set_real_ip_from /g).length === 2 * render.CLOUDFLARE_RANGES.length);
  r.check("the allow list still applies, to the visitor", proxied443.includes("allow 192.168.1.0/24;") && proxied443.includes("deny all;"));
  r.check("a name not on Cloudflare believes no header", !plain.includes("real_ip") && !tls.includes("real_ip"));
  r.check("Cloudflare's ranges are all plain CIDR", render.CLOUDFLARE_RANGES.every((range) => /^[0-9a-f.:]+\/\d{1,3}$/.test(range)));

  // --- behind a password -------------------------------------------------------------------
  const password = await import(pathToFileURL(join(repoRoot, "services", "proxy", "password.ts")).href);
  r.check(
    "SHA-512 crypt matches the reference vector",
    password.sha512Crypt("Hello world!", "saltstring") ===
      "$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1"
  );
  const hash = password.hashPassword("una-password-lunga");
  r.check("a hash is $6$ with a fresh 16-character salt", /^\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/.test(hash) && hash !== password.hashPassword("una-password-lunga"), hash);
  r.check("and checks against its own salt", password.sha512Crypt("una-password-lunga", hash.split("$")[2]) === hash);

  const auth = { user: "admin", hash };
  const locked = render.renderSite({ ...base, certificate, auth });
  const [locked80, locked443] = locked.split("\nserver {").slice(1);
  const usersFile = `${render.SITES_DIR}/${render.htpasswdFileName("app.esempio.it")}`;
  r.check("443 asks for the password", locked443?.includes('auth_basic "app.esempio.it";') && locked443.includes(`auth_basic_user_file ${usersFile};`));
  r.check("the app never gets the credentials", locked443?.includes('proxy_set_header Authorization "";'));
  r.check("port 80 only redirects, with no password", !locked80.includes("auth_basic"));
  const lockedPlain = render.renderSite({ ...base, auth });
  r.check("without a certificate it is asked on 80, for the app only", (lockedPlain.match(/auth_basic /g) ?? []).length === 1 && lockedPlain.indexOf("auth_basic ") > lockedPlain.indexOf(render.CHECK_PATH));
  r.check("an open name asks for nothing", !plain.includes("auth_basic") && !tls.includes("Authorization"));
  r.check("the users file is not a .conf the include would read", !render.htpasswdFileName("app.esempio.it").endsWith(".conf"));
  r.check("the users file is one line, user:hash", render.renderHtpasswd(auth) === `admin:${hash}\n`);
  for (const bad of ["ad:min", "ad min", "admin\nroot", "", "a".repeat(65)]) {
    r.check(`the user ${JSON.stringify(bad)} is refused`, throws(() => render.renderSite({ ...base, auth: { user: bad, hash } })) && throws(() => render.renderHtpasswd({ user: bad, hash })));
  }
  for (const bad of ["plain-password", "$apr1$abc$def", `${hash}\nroot:${hash}`, "$2b$10$abcdefghijklmnopqrstuuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012"]) {
    r.check(`the hash ${JSON.stringify(bad.slice(0, 20))} is refused`, throws(() => render.renderSite({ ...base, auth: { user: "admin", hash: bad } })));
  }

  // --- a twin that only redirects ------------------------------------------------------------
  const twin = { ...base, hostname: "www.esempio.it", checkToken: "zyxwvutsrqponmlkjihgfedc" };
  const toApex = render.renderSite({ ...twin, redirect: { hostname: "esempio.it", https: true } });
  r.check("a twin sends visitors on, keeping the path", toApex.includes("return 301 https://esempio.it$request_uri;"));
  r.check("a twin serves no app", !toApex.includes("proxy_pass"));
  r.check("a twin still answers its own challenge and routing check", toApex.includes("/.well-known/acme-challenge/") && toApex.includes(`return 200 "${twin.checkToken}";`));
  r.check("without its own certificate a twin has no 443", !toApex.includes("443"));
  const toPlain = render.renderSite({ ...twin, redirect: { hostname: "esempio.it", https: false } });
  r.check("a twin of a name without its certificate yet sends to http", toPlain.includes("return 301 http://esempio.it$request_uri;") && !toPlain.includes("https://esempio.it"));

  const twinCertificate = render.certificatePaths("www.esempio.it");
  const twinTls = render.renderSite({ ...twin, certificate: twinCertificate, redirect: { hostname: "esempio.it", https: true } });
  const [twin80, twin443] = twinTls.split("\nserver {").slice(1);
  r.check("with its certificate, port 80 goes straight to the other name", twin80.includes("return 301 https://esempio.it$request_uri;") && !twin80.includes("https://$host"));
  r.check("and 443 too, with its own certificate", twin443?.includes(`ssl_certificate ${twinCertificate.fullchain};`) && twin443.includes("return 301 https://esempio.it$request_uri;"));
  r.check("neither block of a twin proxies", !twinTls.includes("proxy_pass"));
  const guardedTwin = render.renderSite({ ...twin, allow: [], auth: null, redirect: { hostname: "esempio.it", https: true } });
  r.check("a twin given an allow list still only redirects", !guardedTwin.includes("proxy_pass") && guardedTwin.includes("return 301 https://esempio.it$request_uri;"));
  const proxiedTwin = render.renderSite({ ...twin, cloudflare: true, redirect: { hostname: "esempio.it", https: true } });
  r.check("a twin behind Cloudflare still reads the visitor's address", proxiedTwin.includes("real_ip_header CF-Connecting-IP;"));
  r.check("a twin without redirect renders as before", render.renderSite({ ...base, redirect: null }) === plain && render.renderSite({ ...base, certificate, redirect: null }) === tls);
  r.check("a redirect to an invalid name is refused", throws(() => render.renderSite({ ...twin, redirect: { hostname: "esempio.it; return 200", https: true } })));
  r.check("a redirect to itself is refused", throws(() => render.renderSite({ ...twin, redirect: { hostname: "www.esempio.it", https: true } })));

  // --- refusals -------------------------------------------------------------------------
  r.check("a hostname with a semicolon is refused", throws(() => render.renderSite({ ...base, hostname: "app.esempio.it; include /etc/shadow" })));
  r.check("a hostname with a space is refused", throws(() => render.renderSite({ ...base, hostname: "app esempio.it" })));
  r.check("port 0 is refused", throws(() => render.renderSite({ ...base, upstreamPort: 0 })));
  r.check("port 70000 is refused", throws(() => render.renderSite({ ...base, upstreamPort: 70000 })));
  r.check("a fractional port is refused", throws(() => render.renderSite({ ...base, upstreamPort: 1.5 })));
  r.check("a rule with a directive in it is refused", throws(() => render.renderSite({ ...base, allow: ["1.2.3.4/32; allow all"] })));
  r.check("a short token is refused", throws(() => render.renderSite({ ...base, checkToken: "abc" })));
  r.check("a token with a quote is refused", throws(() => render.renderSite({ ...base, checkToken: 'abcdefghijklmnop"; x' })));
  r.check(
    "a certificate outside the proxy's directory is refused",
    throws(() => render.renderSite({ ...base, certificate: { fullchain: "/etc/shadow", privkey: "/etc/shadow" } }))
  );
  r.check("a file name is only made from a valid hostname", throws(() => render.siteFileName("../../etc/x")));
  r.check("the site file is the hostname", render.siteFileName("app.esempio.it") === "app.esempio.it.conf");

  // --- the traffic statistics' logs -------------------------------------------------------
  // Off — absent or null — every block is what it was before they existed.
  const page = { planned: false, bypassToken: null };
  const variants = [
    base,
    { ...base, certificate },
    { ...base, certificate, allow: ["192.168.1.0/24"], auth, cloudflare: true },
    { ...base, maintenance: page },
    { ...twin, certificate: twinCertificate, redirect: { hostname: "esempio.it", https: true } },
  ];
  r.check(
    "without traffic every block is identical, byte for byte",
    variants.every((input) => render.renderSite({ ...input, traffic: null }) === render.renderSite(input) && !render.renderSite(input).includes("access_log") && !render.renderSite(input).includes("log_format"))
  );
  const logged = render.renderSite({ ...base, traffic: { copyToNginxLog: false } });
  const logFile = `${render.LOGS_DIR}/${render.accessLogFileName("app.esempio.it")}`;
  r.check("with traffic the name declares its own format at the top", logged.split("\n")[1] === render.trafficLogFormat("app.esempio.it") && logged.split("\n")[1].startsWith("log_format runpanel_app.esempio.it escape=json '{"));
  r.check(
    "and logs to its file with it, buffered",
    logged.includes(`    access_log ${logFile} runpanel_app.esempio.it buffer=32k flush=${render.TRAFFIC_LOG_FLUSH};`)
  );
  r.check("without a certificate, on the port 80 that serves the app", logged.match(/access_log /g)?.length === 1 && logged.indexOf("access_log") < logged.indexOf("proxy_pass"));
  r.check("adding the logs changes nothing else", logged.replace(/^log_format .*\n\n/m, "").replace(/^ {4}access_log .*\n\n/m, "") === plain, "the block differs beyond the two log lines");
  const loggedTls = render.renderSite({ ...base, certificate, traffic: { copyToNginxLog: false } });
  const [logged80, logged443] = loggedTls.split("\nserver {").slice(1);
  r.check("with a certificate, only on 443", !logged80.includes("access_log") && logged443?.includes(`access_log ${logFile} `));
  const copied = render.renderSite({ ...base, certificate, traffic: { copyToNginxLog: true } });
  r.check("the expert copy keeps a line in nginx's own log", copied.includes(`    access_log ${render.NGINX_ACCESS_LOG} combined;`) && !loggedTls.includes(render.NGINX_ACCESS_LOG));
  const twinLogged = render.renderSite({ ...twin, certificate: twinCertificate, redirect: { hostname: "esempio.it", https: true }, traffic: { copyToNginxLog: true } });
  r.check("a twin that only redirects logs as before", twinLogged === twinTls);
  const formats = ["app.esempio.it", "www.esempio.it", "esempio.it", "a-b.esempio.it"].map((name) => render.logFormatName(name));
  r.check("every name has a format name of its own", new Set(formats).size === formats.length);
  r.check("the logs live outside the swapped sites, in the proxy's directory", render.LOGS_DIR.startsWith(`${render.PROXY_ROOT}/`) && !render.LOGS_DIR.startsWith(render.SITES_DIR) && logFile.startsWith(`${render.LOGS_DIR}/`));
  r.check("the log file is never a .conf the include would read", !render.accessLogFileName("app.esempio.it").endsWith(".conf"));
  r.check("a log file is only made from a valid hostname", throws(() => render.accessLogFileName("../x")) && throws(() => render.logFormatName("a b")));

  // What nginx would write with that format, read back by the collector's parser.
  const traffic = await import(pathToFileURL(join(repoRoot, "lib", "traffic.ts")).href);
  const sample = {
    msec: "1764681234.123",
    request_method: "GET",
    request_uri: "/a?b=1",
    status: "200",
    bytes_sent: "321",
    upstream_response_time: "0.020",
    sent_http_content_type: "text/html",
    [`sent_http_${render.MAINTENANCE_HEADER.toLowerCase().replace(/-/g, "_")}`]: "",
    http_referer: "https://altro.it/x",
    http_user_agent: 'agente "con" virgolette',
    remote_addr: "198.51.100.4",
  };
  const template = render.trafficLogFormat("app.esempio.it").match(/'(.*)'/)[1];
  const written = template.replace(/\$([a-z_]+)/g, (_, name) => JSON.stringify(sample[name] ?? "").slice(1, -1));
  const read = traffic.parseLine(written);
  r.check(
    "the collector reads every field of the format",
    read?.at === 1764681234123 && read.status === 200 && read.bytes === 321 && read.upstreamMs === 20 && read.uri === "/a?b=1" && read.agent === 'agente "con" virgolette' && read.pageServed === false,
    written
  );
  r.check("the maintenance page's header is the one the format reads", template.includes(`$sent_http_${render.MAINTENANCE_HEADER.toLowerCase().replace(/-/g, "_")}`));

  r.check("JSON logs need nginx 1.11.8", render.jsonLogSupported("nginx version: nginx/1.11.8") && !render.jsonLogSupported("nginx version: nginx/1.11.7") && !render.jsonLogSupported("nginx/1.10.3"));
  r.check("every recent nginx has them", render.jsonLogSupported("nginx version: nginx/1.24.0 (Ubuntu)") && render.jsonLogSupported("nginx/1.27.3") && render.jsonLogSupported("nginx/2.0.0"));
  r.check("an unreadable version has none", !render.jsonLogSupported(null) && !render.jsonLogSupported("boh"));
  const selinux = `nginx: [emerg] open() "${logFile}" failed (13: Permission denied)\nnginx: configuration file /etc/nginx/nginx.conf test failed`;
  r.check("a refused log file is the logs' fault", render.logPathBlamed(selinux));
  r.check("which blames no name, so it would stop every apply", render.blamedNames(selinux).blocks.length === 0 && render.blamedNames(selinux).certificates.length === 0);
  r.check("a warning about the logs fails nothing", !render.logPathBlamed(`nginx: [warn] something about ${logFile}`));
  r.check("a broken block is not the logs' fault", !render.logPathBlamed(`nginx: [emerg] unknown directive "x" in ${render.SITES_DIR}/app.esempio.it.conf:3`));

  // --- an app that sleeps -------------------------------------------------------------------
  // Off — absent or null — every block is what it was before apps could sleep.
  const wakeToken = "Zx9_wQ-3kLmN8pRtVb2YcD4f";
  const sleep = { panelPort: 3000, token: wakeToken };
  const sleepVariants = [...variants, { ...base, certificate, traffic: { copyToNginxLog: true } }, { ...base, maintenance: { planned: true, bypassToken: "Bp7_kQ2mWv9xR4tZ8yL1nC5d" } }];
  r.check(
    "without the sleep every block is identical, byte for byte",
    sleepVariants.every((input) => render.renderSite({ ...input, sleep: null }) === render.renderSite(input) && !render.renderSite(input).includes(render.WAKE_PATH) && !render.renderSite(input).includes("recursive_error_pages"))
  );
  const asleep = render.renderSite({ ...base, sleep });
  const wakeBlock = asleep.slice(asleep.indexOf(`location = ${render.WAKE_PATH} {`));
  const appBlock = asleep.slice(asleep.indexOf("    location / {"), asleep.indexOf(`location = ${render.WAKE_PATH} {`));
  r.check("nginx's own 502 and 504 go to the wake, keeping the panel's status", appBlock.includes(`        error_page 502 504 = ${render.WAKE_PATH};`));
  r.check("the second hop is allowed at the first", appBlock.includes("        recursive_error_pages on;"));
  r.check("without a maintenance page, no 503 page and no interception", !asleep.includes(render.MAINTENANCE_PATH) && !wakeBlock.includes("proxy_intercept_errors"));
  r.check("the wake is an exact, internal location", wakeBlock.startsWith(`location = ${render.WAKE_PATH} {\n        internal;`));
  r.check("it goes to the panel on loopback, at the wake's route", wakeBlock.includes(`        proxy_pass http://127.0.0.1:3000${render.WAKE_ROUTE};`) && render.WAKE_ROUTE === "/api/webhooks/wake");
  r.check("with the project's token", wakeBlock.includes(`        proxy_set_header ${render.WAKE_HEADER} "${wakeToken}";`));
  r.check("and the address the visitor asked for", wakeBlock.includes(`        proxy_set_header ${render.WAKE_URI_HEADER} $request_uri;`));
  r.check("neither the body nor its length reach the panel", wakeBlock.includes("        proxy_pass_request_body off;") && wakeBlock.includes('        proxy_set_header Content-Length "";'));
  r.check("nor the app's cookies, nor the password", wakeBlock.includes('        proxy_set_header Cookie "";') && wakeBlock.includes('        proxy_set_header Authorization "";'));
  r.check("the panel's HSTS never reaches the app's domain", wakeBlock.includes("        proxy_hide_header Strict-Transport-Security;"));
  r.check("nor its framing rules", wakeBlock.includes("        proxy_hide_header X-Frame-Options;") && wakeBlock.includes("        proxy_hide_header Content-Security-Policy;"));
  r.check("nginx waits for the panel's 25 seconds, a little more", wakeBlock.includes(`        proxy_read_timeout ${render.WAKE_READ_TIMEOUT};`) && render.WAKE_READ_TIMEOUT === "30s");
  r.check("an upload to a sleeping app is not a 413 there", wakeBlock.includes("        client_max_body_size 100m;"));
  r.check("the app itself is still proxied as before", appBlock.includes("proxy_pass http://127.0.0.1:3001;") && asleep.replace(/\n {8}recursive_error_pages on;\n {8}error_page 502 504 = \/\.well-known\/runpanel-wake;/, "").replace(/\n\n {4}location = \/\.well-known\/runpanel-wake \{[\s\S]*?\n {4}\}/, "") === plain);

  const asleepWithPage = render.renderSite({ ...base, maintenance: page, sleep });
  const pagedWake = asleepWithPage.slice(asleepWithPage.indexOf(`location = ${render.WAKE_PATH} {`));
  const pagedApp = asleepWithPage.slice(asleepWithPage.indexOf("    location / {"), asleepWithPage.indexOf(`location = ${render.MAINTENANCE_PATH} {`));
  r.check("with a page, its 503 still goes to the page", pagedApp.includes(`        error_page 503 =503 ${render.MAINTENANCE_PATH};`) && !pagedApp.includes("error_page 502 503 504"));
  r.check("and the panel not answering is the page too", pagedWake.includes("        proxy_intercept_errors on;") && pagedWake.includes(`        error_page 502 504 =503 ${render.MAINTENANCE_PATH};`));
  r.check("the panel's own 503, the waking page, is never intercepted", !/error_page[^;]*\b503\b[^;]*;/.test(pagedWake.replace(`=503 ${render.MAINTENANCE_PATH}`, "")));
  r.check("the page's location is unchanged", asleepWithPage.includes(`alias ${render.SITES_DIR}/app.esempio.it.maintenance.html;`));

  const guardedSleep = render.renderSite({ ...base, certificate, allow: ["192.168.1.0/24"], auth, sleep });
  const [, guarded443] = guardedSleep.split("\nserver {").slice(1);
  const guardedWake = guarded443.slice(guarded443.indexOf(`location = ${render.WAKE_PATH} {`));
  r.check("the wake repeats the allow list", guardedWake.includes("allow 192.168.1.0/24;") && guardedWake.includes("allow 127.0.0.1;") && guardedWake.includes("deny all;"));
  r.check("and the password", guardedWake.includes('auth_basic "app.esempio.it";') && guardedWake.includes(`auth_basic_user_file ${usersFile};`));
  r.check("with a certificate, the wake is on 443 and port 80 only redirects", !guardedSleep.split("\nserver {")[1].includes(render.WAKE_PATH) && guarded443.includes(render.WAKE_PATH));
  const closedAsleep = render.renderSite({ ...base, maintenance: { planned: true, bypassToken: "Bp7_kQ2mWv9xR4tZ8yL1nC5d" }, sleep });
  r.check("a planned maintenance still closes the site first", closedAsleep.indexOf("return 503;") < closedAsleep.indexOf("error_page 502 504") && closedAsleep.includes(`error_page 503 =503 ${render.MAINTENANCE_PATH};`));
  r.check("a twin that only redirects has no wake", render.renderSite({ ...twin, redirect: { hostname: "esempio.it", https: false }, sleep }) === toPlain);
  r.check("a deploy without downtime moves the app, never the panel", render.retargetUpstream(asleep, 21007).includes("proxy_pass http://127.0.0.1:21007;") && render.retargetUpstream(asleep, 21007).includes(`proxy_pass http://127.0.0.1:3000${render.WAKE_ROUTE};`));
  r.check("the wake path is the panel's, never traffic", render.WAKE_PATH.startsWith("/.well-known/runpanel-") && traffic.isExcludedPath(render.WAKE_PATH));
  for (const bad of ["short", `${wakeToken}";`, `${wakeToken} x`, "a".repeat(65), ""]) {
    r.check(`the token ${JSON.stringify(bad.slice(0, 24))} is refused`, throws(() => render.renderSite({ ...base, sleep: { panelPort: 3000, token: bad } })));
  }
  for (const bad of [0, 70000, 1.5, Number.NaN]) {
    r.check(`the panel's port ${bad} is refused`, throws(() => render.renderSite({ ...base, sleep: { panelPort: bad, token: wakeToken } })));
  }

  // --- the tunnel of the apps' errors ---------------------------------------------------------
  // Off — absent or null — every block is what it was before.
  {
    const envelopeLib = await import(pathToFileURL(join(repoRoot, "lib", "error-envelope.ts")).href);
    const tunnel = { panelPort: 3000 };
    r.check(
      "without the tunnel every block is identical, byte for byte",
      sleepVariants.every((input) => render.renderSite({ ...input, errorsTunnel: null }) === render.renderSite(input) && !render.renderSite(input).includes(render.ERRORS_TUNNEL_PATH))
    );
    const tunnelled = render.renderSite({ ...base, errorsTunnel: tunnel });
    const tunnelBlock = tunnelled.slice(tunnelled.indexOf(`location = ${render.ERRORS_TUNNEL_PATH} {`));
    r.check("the tunnel is an exact location, where the browser's SDK posts", tunnelBlock.startsWith(`location = ${render.ERRORS_TUNNEL_PATH} {`) && render.ERRORS_TUNNEL_PATH === envelopeLib.APP_TUNNEL_PATH);
    r.check("to the panel on loopback, at the tunnel's route", tunnelBlock.includes(`        proxy_pass http://127.0.0.1:3000${render.ERRORS_TUNNEL_ROUTE};`) && render.ERRORS_TUNNEL_ROUTE === envelopeLib.TUNNEL_PATH);
    r.check("neither the app's cookies nor the password reach the panel", tunnelBlock.includes('        proxy_set_header Cookie "";') && tunnelBlock.includes('        proxy_set_header Authorization "";'));
    r.check("nor go the panel's HSTS and framing rules back to the app's name", tunnelBlock.includes("        proxy_hide_header Strict-Transport-Security;"));
    r.check("1 MB, the panel's own limit", tunnelBlock.includes("        client_max_body_size 1m;"));
    r.check("the app itself is proxied as before", tunnelled.replace(/\n\n {4}location = \/_runpanel\/errors \{[\s\S]*?\n {4}\}/, "") === plain);
    r.check(
      "a deploy without downtime moves the app, never the tunnel",
      render.retargetUpstream(tunnelled, 21007).includes("proxy_pass http://127.0.0.1:21007;") && render.retargetUpstream(tunnelled, 21007).includes(`proxy_pass http://127.0.0.1:3000${render.ERRORS_TUNNEL_ROUTE};`)
    );
    r.check("the tunnel is never traffic", traffic.isExcludedPath(render.ERRORS_TUNNEL_PATH));
    const guardedTunnel = render.renderSite({ ...base, certificate, allow: ["192.168.1.0/24"], auth, errorsTunnel: tunnel });
    const [, guardedTls] = guardedTunnel.split("\nserver {").slice(1);
    const guardedBlock = guardedTls.slice(guardedTls.indexOf(`location = ${render.ERRORS_TUNNEL_PATH} {`));
    r.check("it repeats the allow list and the password", guardedBlock.includes("allow 192.168.1.0/24;") && guardedBlock.includes("deny all;") && guardedBlock.includes('auth_basic "app.esempio.it";'));
    r.check("a twin that only redirects has no tunnel", render.renderSite({ ...twin, redirect: { hostname: "esempio.it", https: false }, errorsTunnel: tunnel }) === toPlain);
    for (const bad of [0, 70000, 1.5]) {
      r.check(`the tunnel's panel port ${bad} is refused`, throws(() => render.renderSite({ ...base, errorsTunnel: { panelPort: bad } })));
    }
  }
  const sleepLib = await import(pathToFileURL(join(repoRoot, "lib", "sleep.ts")).href);
  r.check("the renderer and the store agree on a token", sleepLib.isWakeToken(wakeToken) && !sleepLib.isWakeToken(`${wakeToken}";`));

  // --- the panel's own name ------------------------------------------------------------------
  // In front of the panel itself, so a mistake here is the owner's way in: every
  // directive the project page's live events, an upload or the sign-in depend
  // on is pinned, and so is what the block must never do.
  const panelBase = {
    hostname: "pannello.esempio.it",
    upstreamPort: 3000,
    certificate: null,
    checkToken: token,
    ipv6: true,
    http2: "directive",
    cloudflare: false,
    hstsMaxAge: null,
  };
  const panelWaiting = render.renderPanelSite(panelBase);
  r.check("the panel's block names the host on 80, both families", panelWaiting.includes("server_name pannello.esempio.it;") && panelWaiting.includes("    listen 80;") && panelWaiting.includes("    listen [::]:80;"));
  r.check("before its certificate it answers the challenge and the check", panelWaiting.includes("/.well-known/acme-challenge/") && panelWaiting.includes(`return 200 "${token}";`));
  r.check("before its certificate the panel is never served over plain HTTP", !panelWaiting.includes("proxy_pass") && !panelWaiting.includes("443"));
  r.check("anyone else is told the certificate is on its way", /return 503 "RunPanel: [^"$;]+";/.test(panelWaiting));
  r.check("the block says the panel's port stays open", panelWaiting.includes("its own port 3000 stays open"));

  const panelCertificate = render.certificatePaths("pannello.esempio.it");
  const panelTls = render.renderPanelSite({ ...panelBase, certificate: panelCertificate });
  const [panel80, panel443] = panelTls.split("\nserver {").slice(1);
  const panelApp = panel443?.slice(panel443.indexOf("    location / {")) ?? "";
  r.check("with it, port 80 redirects and still answers the challenge", panel80.includes("return 301 https://$host$request_uri;") && panel80.includes("/.well-known/acme-challenge/") && !panel80.includes("proxy_pass"));
  r.check("443 carries the panel's certificate", panel443?.includes(`ssl_certificate ${panelCertificate.fullchain};`) && panel443.includes(`ssl_certificate_key ${panelCertificate.privkey};`));
  r.check("443 proxies to the panel's port on loopback", panelApp.includes("proxy_pass http://127.0.0.1:3000;") && panelApp.includes("proxy_http_version 1.1;"));
  r.check("WebSockets go through to the panel", panelApp.includes("proxy_set_header Upgrade $http_upgrade;") && panelApp.includes("proxy_set_header Connection $runpanel_connection_upgrade;"));
  r.check("the live events are never held back: buffering and gzip off", panelApp.includes("proxy_buffering off;") && panelApp.includes("gzip off;"));
  r.check("an upload streams through instead of waiting on nginx's disk", panelApp.includes("proxy_request_buffering off;"));
  r.check("long-lived answers get an hour between reads", panelApp.includes(`proxy_read_timeout ${render.PANEL_READ_TIMEOUT};`) && panelApp.includes(`proxy_send_timeout ${render.PANEL_READ_TIMEOUT};`) && render.PANEL_READ_TIMEOUT === "3600s");
  r.check("the panel's own body limits are the only ones", panelApp.includes("client_max_body_size 0;"));
  r.check("Host and the forwarded scheme and host are nginx's", panelApp.includes("proxy_set_header Host $host;") && panelApp.includes("proxy_set_header X-Forwarded-Proto $scheme;") && panelApp.includes("proxy_set_header X-Forwarded-Host $host;"));
  r.check("X-Forwarded-For is set to the peer, never appended to what the visitor sent", panelApp.includes("proxy_set_header X-Forwarded-For $remote_addr;") && !panelTls.includes("$proxy_add_x_forwarded_for"));
  r.check("the panel's own HSTS is never passed on", panelApp.includes("proxy_hide_header Strict-Transport-Security;"));
  r.check("HSTS stays off until the name is the public address", !panelTls.includes("add_header Strict-Transport-Security"));
  const panelAdopted = render.renderPanelSite({ ...panelBase, certificate: panelCertificate, hstsMaxAge: render.PANEL_HSTS_FIRST });
  r.check("once adopted, HSTS goes on", panelAdopted.includes(`add_header Strict-Transport-Security "max-age=${render.PANEL_HSTS_FIRST}" always;`));
  r.check("and never for the domain's other names", !panelAdopted.includes("includeSubDomains"));
  r.check("an HSTS past two years, or not a whole number, is refused", throws(() => render.renderPanelSite({ ...panelBase, hstsMaxAge: render.PANEL_HSTS_FULL + 1 })) && throws(() => render.renderPanelSite({ ...panelBase, hstsMaxAge: 1.5 })));
  const day = 24 * 60 * 60 * 1000;
  const adoptedAt = "2026-11-01T00:00:00.000Z";
  r.check("no HSTS while the name is not the public address", render.panelHstsMaxAge(false, adoptedAt) === null);
  r.check("a day of HSTS in the first week after adoption", render.panelHstsMaxAge(true, adoptedAt, Date.parse(adoptedAt) + 6 * day) === 86_400 && render.PANEL_HSTS_FIRST === 86_400);
  r.check("two years once the week is over", render.panelHstsMaxAge(true, adoptedAt, Date.parse(adoptedAt) + 7 * day) === 63_072_000 && render.PANEL_HSTS_FULL === 63_072_000);
  r.check("adopted with no date counts as adopted now", render.panelHstsMaxAge(true, null) === render.PANEL_HSTS_FIRST && render.panelHstsMaxAge(true, "boh") === render.PANEL_HSTS_FIRST);
  r.check("443 answers only for the panel's own name", panel443?.includes('if ($host != "pannello.esempio.it") {') && panel443.includes("return 421;") && panel443.indexOf("return 421;") < panel443.indexOf("    location / {"));
  r.check("port 80 keeps answering the challenge for anyone", !panel80.includes("return 421;"));
  r.check("the check answers on 443 too, readable by the owner's browser", panel443?.includes(`return 200 "${token}";`) && panel443.includes('add_header Access-Control-Allow-Origin "*" always;'));
  r.check("CORS is opened on the check alone, never on the panel", !panelApp.includes("Access-Control-Allow-Origin"));
  r.check("the panel's name has no allow list and no password", !panelTls.includes("deny all") && !panelTls.includes("auth_basic"));
  r.check("a recent nginx gets http2 on the panel too", panelTls.includes("    http2 on;"));
  r.check("an older one the listen parameter", render.renderPanelSite({ ...panelBase, certificate: panelCertificate, http2: "listen" }).includes("listen 443 ssl http2;"));
  r.check("without IPv6 the panel's block has no [::] listen", !render.renderPanelSite({ ...panelBase, certificate: panelCertificate, ipv6: false }).includes("[::]"));
  const panelProxied = render.renderPanelSite({ ...panelBase, certificate: panelCertificate, cloudflare: true });
  r.check("behind Cloudflare the panel reads the visitor from CF-Connecting-IP, only from its ranges", panelProxied.includes("real_ip_header CF-Connecting-IP;") && panelProxied.match(/set_real_ip_from /g).length === 2 * render.CLOUDFLARE_RANGES.length);
  r.check("the panel's block uses the same file name as any name", render.siteFileName("pannello.esempio.it") === "pannello.esempio.it.conf");
  r.check("a panel name with a directive in it is refused", throws(() => render.renderPanelSite({ ...panelBase, hostname: "pannello.esempio.it; return 200" })));
  r.check("a panel port out of range is refused", throws(() => render.renderPanelSite({ ...panelBase, upstreamPort: 0 })) && throws(() => render.renderPanelSite({ ...panelBase, upstreamPort: 65536 })));
  r.check("a panel token with a quote is refused", throws(() => render.renderPanelSite({ ...panelBase, checkToken: 'abcdefghijklmnop"; x' })));
  r.check("a panel certificate outside the proxy's directory is refused", throws(() => render.renderPanelSite({ ...panelBase, certificate: { fullchain: "/etc/shadow", privkey: "/etc/shadow" } })));

  // --- reading the panel's checks --------------------------------------------------------------
  const checks = await import(pathToFileURL(join(repoRoot, "services", "proxy", "panel-checks.ts")).href);
  r.check("the sign-in check of a RunPanel is recognised by its shape", checks.isPanelCheckAnswer(200, JSON.stringify({ authenticated: false, firstRun: false, emailRequired: false, role: null })));
  r.check("nginx's error page is not the panel", !checks.isPanelCheckAnswer(502, "<html>Bad Gateway</html>") && !checks.isPanelCheckAnswer(200, "<html>Welcome to nginx!</html>"));
  r.check("another app's JSON is not the panel", !checks.isPanelCheckAnswer(200, JSON.stringify({ ok: true })));
  r.check("an expired certificate is said so", checks.explainTlsFailure("CERT_HAS_EXPIRED", "pannello.esempio.it").includes("scaduto"));
  r.check("another name's certificate is said so", checks.explainTlsFailure("ERR_TLS_CERT_ALTNAME_INVALID", "pannello.esempio.it").includes("pannello.esempio.it"));
  r.check("an unknown failure keeps its code", checks.explainTlsFailure("EWHATEVER", "x.it").includes("EWHATEVER"));
  r.check("a 502 through nginx names the panel's port", checks.explainProxiedAnswer(502, 3000).includes("127.0.0.1:3000"));

  // --- instant addresses, and the panel's public address --------------------------------------
  r.check("an IPv4 makes a dashed instant domain", names.instantDomainFor("203.0.113.7") === "203-0-113-7.sslip.io");
  r.check("an IPv6 too, with its double colon as two dashes", names.instantDomainFor("2001:db8::1") === "2001-db8--1.sslip.io");
  r.check("an IPv6 ending in :: cannot be a label", names.instantDomainFor("2001:db8::") === null);
  for (const bad of ["", "sslip.io", "1.2.3", "256.1.1.1", "example.com", "1.2.3.4; x"]) {
    r.check(`no instant domain for ${JSON.stringify(bad)}`, names.instantDomainFor(bad) === null);
  }
  r.check("an instant domain reads back as its address", names.instantDomainAddress("203-0-113-7.sslip.io") === "203.0.113.7" && names.instantDomainAddress("2001-db8--1.sslip.io") === "2001:db8::1");
  r.check("nip.io reads the same", names.instantDomainAddress("8-8-8-8.nip.io") === "8.8.8.8");
  r.check("a real domain is not an instant one", names.instantDomainAddress("esempio.it") === null && names.instantDomainAddress("app.sslip.io") === null && names.instantDomainAddress("abcd.sslip.io") === null);
  r.check("an instant domain is a domain the store accepts", normalizeDomain("203-0-113-7.sslip.io") === "203-0-113-7.sslip.io" && normalizeDomain("2001-db8--1.sslip.io") === "2001-db8--1.sslip.io");
  r.check("any name under those services is instant", names.isInstantHostname("app.203-0-113-7.sslip.io") && names.isInstantHostname("x.nip.io") && names.isInstantHostname("SSLIP.IO."));
  r.check("a name that only ends alike is not", !names.isInstantHostname("notsslip.io") && !names.isInstantHostname("app.esempio.it"));
  r.check("a label is made from a project's name", names.labelFrom("Il Mio Sito!") === "il-mio-sito" && names.labelFrom("Caffè") === "caffe");
  r.check("and is never empty or too long", names.labelFrom("!!!") === "app" && names.labelFrom("a".repeat(80)).length === 40 && names.labelFrom(`${"a".repeat(39)}-b`) === "a".repeat(39));
  r.check("the panel's public address is its HTTPS name", names.isPanelAddress("https://pannello.esempio.it", "pannello.esempio.it") && names.isPanelAddress(" https://pannello.esempio.it:443/ ", "pannello.esempio.it"));
  r.check("over http, on another port or another name it is not", !names.isPanelAddress("http://pannello.esempio.it", "pannello.esempio.it") && !names.isPanelAddress("https://pannello.esempio.it:8443", "pannello.esempio.it") && !names.isPanelAddress("https://altro.esempio.it", "pannello.esempio.it") && !names.isPanelAddress("", "pannello.esempio.it") && !names.isPanelAddress(null, "pannello.esempio.it"));

  // --- shared files ------------------------------------------------------------------------
  const include = render.renderInclude();
  r.check("the include defines the map under RunPanel's own name", include.includes("map $http_upgrade $runpanel_connection_upgrade"));
  r.check("the include points at the sites", include.includes(`include ${render.SITES_DIR}/*.conf;`));
  r.check("the map comes before any block that uses it", include.indexOf("map $http_upgrade") < include.indexOf("include "));

  // --- sudo ---------------------------------------------------------------------------------
  r.check(
    "sudoers allows exactly test and reload",
    render.renderSudoers("runpanel", "/usr/sbin/nginx") === "runpanel ALL=(root) NOPASSWD: /usr/sbin/nginx -t, /usr/sbin/nginx -s reload\n"
  );
  r.check("a user name with punctuation is refused", throws(() => render.renderSudoers("op,root", "/usr/sbin/nginx")));
  r.check("an nginx path with a space is refused", throws(() => render.renderSudoers("op", "/usr/sbin/nginx -s stop")));

  const setup = (method) => render.setupCommands({ user: "op", uid: 1000, gid: 1000, nginxPath: "/usr/sbin/nginx", method });
  const commands = setup("sudo");
  const sudoersLine = commands.find((c) => c.includes(render.SUDOERS_PATH)) ?? "";
  r.check("the directories belong to the panel's user", commands[0].includes("-o 1000 -g 1000") && commands[0].includes(render.SITES_DIR));
  r.check("the key directory is private", commands[1].includes("-m 0700") && commands[1].includes(render.LETSENCRYPT_DIR));
  r.check("the include goes in through a quoted heredoc", commands.some((c) => c.startsWith(`sudo tee ${render.NGINX_INCLUDE_PATH}`) && c.includes("<<'RUNPANEL_EOF'")));
  r.check("the sudoers file is staged with mktemp", sudoersLine.includes("f=$(mktemp)") && !sudoersLine.includes("/tmp/runpanel"));
  r.check(
    "visudo checks it before it is installed",
    sudoersLine.indexOf("visudo -cf") > -1 && sudoersLine.indexOf("visudo -cf") < sudoersLine.indexOf("install -o root")
  );
  r.check("it is installed 0440 as root", sudoersLine.includes("install -o root -g root -m 0440"));
  r.check("the last step tests before it reloads", commands[commands.length - 1] === "sudo /usr/sbin/nginx -t && sudo /usr/sbin/nginx -s reload");

  // --- systemd, for a panel under its own NoNewPrivileges unit ------------------------------------------
  const viaSystemd = setup("systemd");
  const joined = viaSystemd.join("\n");
  r.check("systemd needs no sudoers rule", !joined.includes(render.SUDOERS_PATH));
  r.check("the requests directory belongs to the panel", viaSystemd[0].includes(render.REQUESTS_DIR) && viaSystemd[0].includes("-o 1000 -g 1000"));
  r.check("the script is installed and made executable", joined.includes(`sudo tee ${render.APPLY_SCRIPT_PATH}`) && joined.includes(`sudo chmod 0755 ${render.APPLY_SCRIPT_PATH}`));
  r.check(
    "both path units are installed and enabled",
    joined.includes("runpanel-nginx-test.path") && joined.includes("enable --now runpanel-nginx-test.path runpanel-nginx-reload.path")
  );
  const direct = setup("direct");
  r.check("a root panel's commands carry no reload plumbing", !direct.join("\n").includes("systemctl") && !direct.join("\n").includes("visudo"));

  const script = render.renderApplyScript("/usr/sbin/nginx");
  r.check("the script tests on test", script.includes('test) { /usr/sbin/nginx -t; echo "exit=$?"; }'));
  r.check("and tests again before it reloads", script.includes("/usr/sbin/nginx -t && /usr/sbin/nginx -s reload"));
  r.check("the verdict lands whole, through a rename", script.includes('mv -f "$dir/reload.tmp" "$dir/reload"') && script.includes(`dir=${render.RESULTS_DIR}`));
  r.check("the script never reads the request file", !script.includes(render.REQUESTS_DIR));
  r.check("any other action is refused", script.includes("*) exit 2 ;;"));
  r.check("a script for an odd nginx path is refused", throws(() => render.renderApplyScript("/usr/sbin/nginx; rm -rf /")));

  const service = render.renderApplyService();
  r.check("the service keeps its verdict after it stops", service.includes("RuntimeDirectoryPreserve=yes") && service.includes("RuntimeDirectory=runpanel-proxy"));
  r.check("the service passes the action through", service.includes(`ExecStart=${render.APPLY_SCRIPT_PATH} %i`) && service.includes("Type=oneshot"));
  const reloadPath = render.renderPathUnit("reload");
  r.check("the path unit watches its own request", reloadPath.includes(`PathChanged=${render.REQUESTS_DIR}/reload`) && reloadPath.includes("Unit=runpanel-nginx@reload.service"));

  r.check("a whole verdict is read", JSON.stringify(render.parseVerdict("nginx: test is successful\nexit=0\n")) === JSON.stringify({ ok: true, output: "nginx: test is successful" }));
  r.check("a failing one says so", render.parseVerdict("nginx: [emerg] unknown directive\nexit=1")?.ok === false);
  r.check("half a verdict is not one", render.parseVerdict("nginx: the configuration") === null);

  const teardown = render.teardownCommands("/usr/sbin/nginx").join("\n");
  r.check("teardown removes what setup added", teardown.includes(render.NGINX_INCLUDE_PATH) && teardown.includes(render.APPLY_SCRIPT_PATH) && teardown.includes(`rm -rf ${render.PROXY_ROOT}`));

  // --- certbot -------------------------------------------------------------------------------
  const issue = render.certbotIssueArgs("app.esempio.it", "op@esempio.it");
  const at = (flag) => issue[issue.indexOf(flag) + 1];
  r.check("certbot uses the webroot", issue[0] === "certonly" && issue.includes("--webroot") && at("-w") === render.WEBROOT_DIR);
  r.check("the certificate is named after the host", at("-d") === "app.esempio.it" && at("--cert-name") === "app.esempio.it");
  r.check("certbot never asks a question", issue.includes("--non-interactive") && issue.includes("--agree-tos"));
  r.check("the email is passed when there is one", at("--email") === "op@esempio.it" && issue.includes("--no-eff-email"));
  r.check("certbot keeps to the proxy's directories", at("--config-dir") === render.LETSENCRYPT_DIR);
  const noEmail = render.certbotIssueArgs("app.esempio.it", null);
  r.check("without an email certbot is told so", noEmail.includes("--register-unsafely-without-email") && !noEmail.includes("--email"));
  r.check("certbot is never given an invalid name", throws(() => render.certbotIssueArgs("--help", null)));
  r.check("renew is non-interactive", render.certbotRenewArgs().slice(0, 2).join(" ") === "renew --non-interactive");
  r.check("renew skips the hook directories a project could write to", render.certbotRenewArgs().includes("--no-directory-hooks"));
  r.check("delete names the certificate", render.certbotDeleteArgs("app.esempio.it").slice(0, 3).join(" ") === "delete --cert-name app.esempio.it");

  const viaDns = render.certbotIssueArgs("app.esempio.it", null, "cloudflare");
  const dnsAt = (flag) => viaDns[viaDns.indexOf(flag) + 1];
  r.check("through Cloudflare certbot answers on DNS, with no webroot", viaDns.includes("--manual") && dnsAt("--preferred-challenges") === "dns" && !viaDns.includes("--webroot"));
  r.check(
    "the hooks are the panel's, run by node",
    dnsAt("--manual-auth-hook") === `node ${render.CLOUDFLARE_HOOK_PATH} auth` && dnsAt("--manual-cleanup-hook") === `node ${render.CLOUDFLARE_HOOK_PATH} cleanup`
  );
  r.check("the hook lives in certbot's private directory", render.CLOUDFLARE_HOOK_PATH.startsWith(`${render.CERTBOT_DIR}/`));
  r.check("the name and its certificate are the same either way", dnsAt("-d") === "app.esempio.it" && dnsAt("--cert-name") === "app.esempio.it" && viaDns.includes("--keep-until-expiring"));

  r.check("the renewal settings are named after the host", render.renewalConfPath("app.esempio.it") === `${render.LETSENCRYPT_DIR}/renewal/app.esempio.it.conf`);
  r.check(
    "a renewal through the hook reads as Cloudflare",
    render.renewalChallenge(`[renewalparams]\nauthenticator = manual\nmanual_auth_hook = node ${render.CLOUDFLARE_HOOK_PATH} auth\n`) === "cloudflare"
  );
  r.check("a webroot renewal reads as HTTP", render.renewalChallenge("[renewalparams]\nauthenticator = webroot\n") === "http");
  r.check("someone else's manual hook is not ours", render.renewalChallenge("authenticator = manual\nmanual_auth_hook = /root/other.sh\n") === "http");

  // --- reading the tools' output ------------------------------------------------------------------
  const nginxOutput = [
    'nginx: [warn] conflicting server name "App.esempio.it" on 0.0.0.0:80, ignored',
    'nginx: [warn] conflicting server name "app.esempio.it" on [::]:80, ignored',
    "nginx: the configuration file /etc/nginx/nginx.conf syntax is ok",
  ].join("\n");
  const conflicts = render.conflictingNames(nginxOutput);
  r.check("a conflict is read once, lowercased", conflicts.length === 1 && conflicts[0] === "app.esempio.it", JSON.stringify(conflicts));
  r.check("clean output has no conflicts", render.conflictingNames("nginx: configuration file test is successful").length === 0);

  // The shapes a real nginx (1.28) prints, with the paths it would have on Linux.
  const brokenCert = render.blamedNames(
    `nginx: [emerg] cannot load certificate "${render.LETSENCRYPT_DIR}/live/app.esempio.it/fullchain.pem": PEM_read_bio_X509_AUX() failed (SSL: error:0480006C:PEM routines::no start line)\nnginx: configuration file /etc/nginx/nginx.conf test failed`
  );
  r.check("an unreadable certificate blames its name", brokenCert.certificates.join() === "app.esempio.it" && brokenCert.blocks.length === 0, JSON.stringify(brokenCert));
  const brokenBlock = render.blamedNames(
    `nginx: [emerg] unknown directive "bogus" in ${render.SITES_DIR}/api.esempio.it.conf:4\nnginx: configuration file /etc/nginx/nginx.conf test failed`
  );
  r.check("a broken block blames its name", brokenBlock.blocks.join() === "api.esempio.it" && brokenBlock.certificates.length === 0, JSON.stringify(brokenBlock));
  const theirs = render.blamedNames('nginx: [emerg] unknown directive "bogus" in /etc/nginx/sites-enabled/default:12');
  r.check("an error in the operator's own file blames nothing of ours", theirs.blocks.length === 0 && theirs.certificates.length === 0);
  const warned = render.blamedNames(`nginx: [warn] the "listen ... http2" directive is deprecated in ${render.SITES_DIR}/app.esempio.it.conf:24`);
  r.check("a warning blames nothing", warned.blocks.length === 0);

  const certbotOutput = [
    "Saving debug log to /var/lib/runpanel-proxy/certbot/logs/letsencrypt.log",
    "Requesting a certificate for app.esempio.it",
    "Certbot failed to authenticate some domains (authenticator: webroot).",
    "  Domain: app.esempio.it",
    "  Type:   dns",
    "  Detail: DNS problem: NXDOMAIN looking up A for app.esempio.it",
  ].join("\n");
  const failure = render.certbotFailure(certbotOutput);
  r.check("a certbot failure keeps Let's Encrypt's detail", failure.includes("NXDOMAIN") && !failure.includes("Saving debug log"), failure);
  r.check("without a detail the last lines are kept", render.certbotFailure("a\nb\nc\nd\ne").startsWith("b"));

  const hookFailure = render.certbotFailure(
    [
      "Hook '--manual-auth-hook' for app.esempio.it ran with error output:",
      " RunPanel: il token Cloudflare non vede nessuna zona che contenga app.esempio.it",
      "Certbot failed to authenticate some domains (authenticator: manual).",
      "  Domain: app.esempio.it",
      "  Type:   unauthorized",
      "  Detail: No TXT record found at _acme-challenge.app.esempio.it",
    ].join("\n")
  );
  r.check("a hook failure is the reason shown, not the record it left missing", hookFailure.startsWith("il token Cloudflare") && !hookFailure.includes("No TXT"), hookFailure);

  await checkCloudflareHook(r, render);
  return r.result();
}

/**
 * The hook certbot runs, as certbot runs it — a node process with the token in
 * its environment — against a stand-in for Cloudflare's API that keeps the
 * records it is given. The stand-in answers TXT content quoted, as Cloudflare
 * may, and only to the right bearer token.
 */
async function checkCloudflareHook(r, render) {
  const dir = mkdtempSync(join(tmpdir(), "runpanel-hook-"));
  const hook = join(dir, "cloudflare-hook.mjs");
  writeFileSync(hook, render.renderCloudflareHook());

  const records = new Map();
  const asked = [];
  let nextId = 1;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      asked.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, "http://stand-in");
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== "Bearer good-token") {
        return send(403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }] });
      }
      if (req.method === "GET" && url.pathname === "/zones") {
        const found = url.searchParams.get("name") === "esempio.it";
        return send(200, { success: true, result: found ? [{ id: "z1", name: "esempio.it", name_servers: [] }] : [] });
      }
      if (req.method === "POST" && url.pathname === "/zones/z1/dns_records") {
        const record = JSON.parse(body);
        const id = `r${nextId++}`;
        records.set(id, { ...record, id, content: `"${record.content}"` });
        return send(200, { success: true, result: { id } });
      }
      if (req.method === "GET" && url.pathname === "/zones/z1/dns_records") {
        const named = [...records.values()].filter((record) => record.name === url.searchParams.get("name"));
        return send(200, { success: true, result: named });
      }
      const one = url.pathname.match(/^\/zones\/z1\/dns_records\/(\w+)$/);
      if (req.method === "DELETE" && one) {
        records.delete(one[1]);
        return send(200, { success: true, result: { id: one[1] } });
      }
      send(404, { success: false, errors: [{ code: 7003, message: "No route for that URI" }] });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const run = (phase, env) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [hook, phase], {
        env: {
          ...process.env,
          RUNPANEL_CLOUDFLARE_API: `http://127.0.0.1:${server.address().port}`,
          CERTBOT_DOMAIN: "app.esempio.it",
          CERTBOT_VALIDATION: "the-validation",
          [render.CLOUDFLARE_TOKEN_ENV]: "good-token",
          ...env,
        },
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (code) => resolve({ code, output }));
    });

  try {
    let ran = await run("auth");
    const [published] = records.values();
    r.check(
      "the hook publishes the challenge as a TXT record",
      ran.code === 0 && records.size === 1 && published.type === "TXT" && published.name === "_acme-challenge.app.esempio.it",
      ran.output
    );
    r.check("it finds the zone through the name's parent", asked.includes("GET /zones?name=app.esempio.it") && asked.includes("GET /zones?name=esempio.it"));
    ran = await run("cleanup");
    r.check("cleanup removes it, quoted as it came back", ran.code === 0 && records.size === 0, ran.output);
    ran = await run("auth", { [render.CLOUDFLARE_TOKEN_ENV]: "bad-token" });
    r.check("a refused token fails it with Cloudflare's reason", ran.code === 1 && ran.output.includes("RunPanel: ") && ran.output.includes("Invalid access token"), ran.output);
    ran = await run("auth", { [render.CLOUDFLARE_TOKEN_ENV]: "" });
    r.check("without a token it says where to put one", ran.code === 1 && ran.output.includes("RunPanel: manca il token"), ran.output);
    ran = await run("auth", { CERTBOT_DOMAIN: "app.altro.it" });
    r.check("a name outside the account is named", ran.code === 1 && ran.output.includes("app.altro.it") && records.size === 0, ran.output);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
