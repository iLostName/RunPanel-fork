import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * The maintenance page and the nginx lines that serve it.
 *
 * The page is public, on the owner's own domain, and built from text typed in
 * the panel: most checks here are about what must never reach it — markup in
 * a title, a `javascript:` link, a style that closes its own element, a
 * project's name or port. The rest pins what nginx must say for the page to
 * replace only nginx's own errors, as a 503, and for a planned maintenance to
 * keep a restricted project restricted.
 *
 * Standalone: `lib/maintenance-page.ts` and `services/proxy/render.ts` have no
 * imports, so this runs with no server, no nginx and no Linux.
 */
export const meta = { name: "maintenance-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("maintenance-unit");
  const page = await import(pathToFileURL(join(repoRoot, "lib", "maintenance-page.ts")).href);
  const render = await import(pathToFileURL(join(repoRoot, "services", "proxy", "render.ts")).href);
  const { normalizeDesign, parseDesign, renderMaintenancePage, DEFAULT_DESIGN, PRESETS, STRINGS } = page;

  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const design = (patch = {}) => normalizeDesign({ ...DEFAULT_DESIGN, ...patch });
  const down = (patch) => renderMaintenancePage(design(patch), { planned: null });
  const scripts = (html) => (html.match(/<script/gi) ?? []).length;

  // --- the default page ------------------------------------------------------------
  const plain = down();
  r.check("the default page is a whole document", plain.startsWith("<!doctype html>") && plain.includes("</html>"));
  r.check("it is never indexed", plain.includes('<meta name="robots" content="noindex, nofollow">'));
  r.check("it fits a phone, notch included", plain.includes("viewport-fit=cover") && plain.includes("env(safe-area-inset-top)"));
  r.check("it says the generic title and the outage message", plain.includes(STRINGS.it.title) && plain.includes(STRINGS.it.downMessage));
  r.check("the generic words can be swapped in the browser", plain.includes('data-t="title"') && plain.includes('data-t="downMessage"'));
  r.check("it fetches nothing from anywhere", !/\s(src|href)="https?:/.test(plain) && !plain.includes("@import") && !plain.includes("url("));
  r.check("its only scripts are the config and the behaviour", scripts(plain) === 2);
  r.check("it checks again by itself by default", plain.includes('id="rp-retry"') && plain.includes('"retry":20'));
  r.check("motion stops for whoever asked for less", plain.includes("prefers-reduced-motion:reduce"));
  r.check("the default follows the visitor's dark mode", plain.includes("@media (prefers-color-scheme:dark)"));
  r.check("auto language ships both languages", plain.includes('"lang":"auto"') && plain.includes(JSON.stringify(STRINGS.en.title).slice(1, -1)));
  r.check("auto starts in Italian for a browser without script", plain.includes('<html lang="it"'));
  r.check("the page's check looks for nginx's header", plain.includes(`"header":"${page.MAINTENANCE_HEADER.toLowerCase()}"`));
  r.check("the page and nginx agree on that header", page.MAINTENANCE_HEADER === render.MAINTENANCE_HEADER);

  // --- planned ---------------------------------------------------------------------
  const until = "2026-11-22T17:00:00.000Z";
  const planned = renderMaintenancePage(design(), { planned: { note: "Aggiorniamo il catalogo.\n\nA dopo!", until } });
  r.check("a planned maintenance has its own message", planned.includes('data-t="forcedMessage"') && !planned.includes('data-t="downMessage"'));
  r.check("its note is shown, paragraphs kept", planned.includes('class="note"') && planned.includes("<p>Aggiorniamo il catalogo.</p><p>A dopo!</p>"));
  r.check("its expected end is a machine-readable time", planned.includes(`<time datetime="${until}">`) && planned.includes(`"until":"${until}"`));
  r.check("without a note or an end, neither box", !down().includes('class="note"') && !down().includes('id="rp-eta"'));
  r.check("an end that is not a date is left out", !renderMaintenancePage(design(), { planned: { note: "", until: "domani" } }).includes('id="rp-eta"'));

  // --- what typed text cannot do -----------------------------------------------------
  const nasty = down({ title: "<script>alert(1)</script>", message: 'Ciao <img src=x onerror="alert(1)">', footer: "</footer><b>x</b>" });
  r.check("a title is text, never markup", nasty.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && scripts(nasty) === 2);
  r.check("a message is text, never markup", nasty.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && !nasty.includes("<img src=x"));
  r.check("a footer is text, never markup", nasty.includes("&lt;/footer&gt;&lt;b&gt;x&lt;/b&gt;"));
  const noteNasty = renderMaintenancePage(design(), { planned: { note: "</div><script>alert(1)</script>", until: null } });
  r.check("a note is text, never markup", noteNasty.includes("&lt;/div&gt;&lt;script&gt;") && scripts(noteNasty) === 2);
  const styled = down({ customCss: "h1{color:red}</style><script>alert(1)</script><style>" });
  r.check("a custom style cannot close its own element", !/<\/style><script>alert/i.test(styled) && scripts(styled) === 2 && styled.includes("h1{color:red}"));
  r.check("a custom style goes after the template's", styled.indexOf("h1{color:red}") > styled.indexOf(".box{"));
  r.check("nothing about the project reaches the page by itself", !plain.includes("127.0.0.1") && !/:\d{4,5}\b/.test(plain.replace(/\d{4}-\d{2}-\d{2}/g, "")));

  // --- links -------------------------------------------------------------------------
  const linked = down({
    links: [
      { label: "Scrivici", url: "mailto:ciao@esempio.it" },
      { label: "Sito", url: "https://esempio.it/blog?x=1" },
      { label: "Chiama", url: "tel:+390212345678" },
    ],
  });
  r.check("the first link is the prominent one", linked.includes('<a class="btn primary" href="mailto:ciao@esempio.it">Scrivici</a>'));
  r.check("a web link opens apart, without the opener", linked.includes('href="https://esempio.it/blog?x=1" target="_blank" rel="noopener noreferrer"'));
  r.check("a phone link stays a phone link", linked.includes('href="tel:+390212345678"'));
  const bad = normalizeDesign({ ...DEFAULT_DESIGN, links: [{ label: "x", url: "javascript:alert(1)" }, { label: "y", url: "data:text/html,hi" }, { label: "", url: "https://ok.it" }] });
  r.check("javascript:, data: and unnamed links are dropped", bad.links.length === 0);
  r.check("no more than three links", normalizeDesign({ ...DEFAULT_DESIGN, links: Array.from({ length: 5 }, (_, i) => ({ label: `L${i}`, url: "https://ok.it" })) }).links.length === page.LINKS_MAX);
  for (const [input, expected] of [
    ["ciao@esempio.it", "mailto:ciao@esempio.it"],
    ["+39 333 1234567", "tel:+393331234567"],
    ["instagram.com/pizzeria", "https://instagram.com/pizzeria"],
    ["https://esempio.it", "https://esempio.it"],
  ]) {
    r.check(`"${input}" becomes ${expected}`, page.linkFromInput(input) === expected, String(page.linkFromInput(input)));
  }
  for (const input of ["javascript:alert(1)", "https://es empio.it", 'https://esempio.it/"onmouseover=alert(1)', "ftp://esempio.it", "vbscript:x", "mailto:nobody"]) {
    r.check(`"${input}" is no link`, page.safeLinkUrl(input) === null && (page.linkFromInput(input) === null || page.linkFromInput(input).startsWith("https://")) && !String(page.linkFromInput(input)).includes('"'));
  }

  // --- logo ----------------------------------------------------------------------------
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  r.check("a PNG logo is kept", design({ logo: png }).logo === png && down({ logo: png }).includes(`<img class="logo" src="${png}" alt="">`));
  r.check("an SVG logo in base64 is kept", page.isValidLogo("data:image/svg+xml;base64,PHN2Zy8+"));
  for (const logo of ["data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml;utf8,<svg onload=alert(1)>", "https://esempio.it/logo.png", `data:image/png;base64,${"A".repeat(page.LOGO_MAX)}`, 'data:image/png;base64,AAAA" onerror="x']) {
    r.check(`the logo ${JSON.stringify(logo.slice(0, 40))} is refused`, !page.isValidLogo(logo) && design({ logo }).logo === null);
  }

  // --- custom page ---------------------------------------------------------------------
  const own = "<!doctype html><title>Mia</title><p>Torno subito</p>";
  r.check("a custom page is served exactly as typed", renderMaintenancePage(design({ mode: "html", customHtml: own }), { planned: null }) === own);
  r.check("an empty custom page falls back to the template", renderMaintenancePage(design({ mode: "html", customHtml: "   " }), { planned: null }).includes(STRINGS.it.title));
  r.check("a custom page is not used unless chosen", !renderMaintenancePage(design({ mode: "template", customHtml: own }), { planned: null }).includes("Torno subito"));

  // --- the waking page of an app that sleeps ------------------------------------------------
  const waking = (patch = {}) => renderMaintenancePage(design(patch), { planned: null, wake: true });
  const wokenUp = waking();
  r.check("the waking page says the app is waking up", wokenUp.includes(page.WAKE_STRINGS.it.title.replace("'", "&#39;")) && wokenUp.includes(page.WAKE_STRINGS.it.message));
  r.check("in English too, for an English page", waking({ language: "en" }).includes(page.WAKE_STRINGS.en.title) && waking({ language: "en" }).includes('<html lang="en"'));
  r.check("auto ships the waking words of both languages", wokenUp.includes(JSON.stringify(page.WAKE_STRINGS.en.title).slice(1, -1)) && !wokenUp.includes(JSON.stringify(STRINGS.en.downMessage).slice(1, -1)));
  r.check("the page's title is the waking one, swapped in the browser like the rest", wokenUp.includes(`<title>${page.WAKE_STRINGS.it.title.replace("'", "&#39;")}</title>`) && wokenUp.includes('data-t="title"') && wokenUp.includes('data-t="downMessage"'));
  r.check("it checks every three seconds", wokenUp.includes(`"retry":${page.WAKE_RETRY_SECONDS}`) && page.WAKE_RETRY_SECONDS === 3);
  r.check("even when the owner switched the check off", waking({ autoRetry: false }).includes('id="rp-retry"') && waking({ autoRetry: false }).includes('"retry":3'));
  r.check("whatever interval the owner chose", waking({ retrySeconds: 60 }).includes('"retry":3'));
  r.check("the outage words of the owner are not the waking ones", !waking({ title: "Torniamo subito, promesso", message: "Siamo giù" }).includes("promesso") && !waking({ message: "Siamo giù" }).includes("Siamo giù"));
  r.check("its own words say it reloads when the app is ready", wokenUp.includes(page.WAKE_STRINGS.it.auto.replace("'", "&#39;")));
  const ownPage = "<!doctype html><title>Mia</title><p>Torno subito</p>";
  const fromOwn = waking({ mode: "html", customHtml: ownPage, palette: { background: "#101820", text: "#f2f2f2", accent: "#ff6f61" }, logo: png });
  r.check("an owner's page, which may never reload, gives way to the template", !fromOwn.includes("Torno subito") && fromOwn.includes('id="rp-retry"'));
  r.check("with the owner's colours and logo", fromOwn.includes("--bg:#101820") && fromOwn.includes(`<img class="logo" src="${png}" alt="">`));
  r.check("a waking page has no planned maintenance in it", !renderMaintenancePage(design(), { planned: { note: "nota segreta", until: null }, wake: true }).includes("nota segreta"));
  r.check("the waking page still looks for nginx's header", wokenUp.includes(`"header":"${page.MAINTENANCE_HEADER.toLowerCase()}"`));
  r.check("without wake, the page is exactly the outage page", renderMaintenancePage(design(), { planned: null, wake: false }) === plain && renderMaintenancePage(design({ mode: "html", customHtml: ownPage }), { planned: null, wake: false }) === ownPage);

  // --- colours and preview -------------------------------------------------------------
  const light = down({ darkPalette: null });
  r.check("without a dark version there is no dark media query", !light.includes("prefers-color-scheme:dark"));
  const dark = PRESETS.find((preset) => preset.id === "aurora").dark;
  const previewDark = renderMaintenancePage(design(), { planned: null, preview: { scheme: "dark" } });
  r.check("the dark preview shows the dark palette as the only one", previewDark.includes(`--bg:${dark.background}`) && !previewDark.includes("prefers-color-scheme:dark"));
  r.check("the preview checks nothing and reloads nothing", previewDark.includes('"preview":true') && plain.includes('"preview":false'));
  r.check("the card style is a class on the page", down({ card: true }).includes('<html lang="it" class="card">'));
  r.check("English is English", down({ language: "en" }).includes('<html lang="en"') && down({ language: "en" }).includes(STRINGS.en.title.replace("'", "&#39;")));
  r.check("without the retry there is no retry", !down({ autoRetry: false }).includes('id="rp-retry"') && down({ autoRetry: false }).includes('"retry":0'));
  r.check("no illustration, no illustration", !down({ icon: "none" }).includes('class="art'));
  r.check("each illustration has its motion", page.ICONS.every((icon) => down({ icon: icon.id }).includes(`class="art m-${icon.motion}"`)));

  r.check("black on white is 21:1", Math.abs(page.contrastRatio("#000000", "#ffffff") - 21) < 0.01);
  r.check("grey on grey is flagged", page.paletteProblems({ background: "#777777", text: "#888888", accent: "#6c5ce7" }).length > 0);
  for (const preset of PRESETS) {
    for (const [name, palette] of [["light", preset.palette], ["dark", preset.dark]]) {
      if (!palette) continue;
      r.check(`${preset.id} (${name}) reads well`, page.paletteProblems(palette).length === 0, page.paletteProblems(palette).join(" "));
      const on = page.readableOn(palette.accent);
      r.check(`${preset.id} (${name}) buttons read well`, page.contrastRatio(on, palette.accent) >= 4.5, `${on} on ${palette.accent}: ${page.contrastRatio(on, palette.accent).toFixed(2)}`);
    }
  }
  r.check("a hue turned by 360° is the same colour", page.rotateHue("#6c5ce7", 360) === "#6c5ce7");
  r.check("#ABC reads as #aabbcc", page.normalizeHex("#ABC") === "#aabbcc" && page.normalizeHex("red") === null && page.normalizeHex("#12345") === null);

  // --- reading what is stored ------------------------------------------------------------
  r.check("nothing stored is every default", JSON.stringify(parseDesign(null)) === JSON.stringify(normalizeDesign({})));
  r.check("unreadable JSON is every default", JSON.stringify(parseDesign("{nope")) === JSON.stringify(normalizeDesign({})));
  const odd = normalizeDesign({ palette: { background: "red", text: "#000", accent: 12 }, icon: "skull", font: "comic", retrySeconds: 1, title: "x".repeat(500), message: "a\r\nb\u0000c", enabled: "yes" });
  r.check("a colour that is not one falls back, field by field", odd.palette.background === DEFAULT_DESIGN.palette.background && odd.palette.text === "#000000" && odd.palette.accent === DEFAULT_DESIGN.palette.accent);
  r.check("unknown choices fall back", odd.icon === DEFAULT_DESIGN.icon && odd.font === DEFAULT_DESIGN.font && odd.enabled === true);
  r.check("the check interval is clamped", odd.retrySeconds === page.RETRY_MIN && normalizeDesign({ retrySeconds: 99999 }).retrySeconds === page.RETRY_MAX);
  r.check("a title is cut to its limit", odd.title.length === page.TITLE_MAX);
  r.check("a message keeps its lines and loses control characters", odd.message === "a\nbc");
  r.check("an explicit null dark palette stays null", normalizeDesign({ darkPalette: null }).darkPalette === null);
  r.check("an end date is read as an instant", page.normalizeUntil("2026-11-22T18:00:00+01:00") === "2026-11-22T17:00:00.000Z" && page.normalizeUntil("boh") === null && page.normalizeUntil(null) === null);

  // --- nginx: the page in place of an app that does not answer -----------------------------
  const token = "abcdefghijklmnopqrstuvwx";
  const bypass = "Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4";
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
  const before = render.renderSite(base);
  r.check("without a page the block is as it always was", render.renderSite({ ...base, maintenance: null }) === before && !before.includes("error_page") && !before.includes(render.MAINTENANCE_PATH));

  const served = render.renderSite({ ...base, maintenance: { planned: false, bypassToken: null } });
  const app = served.slice(served.indexOf("    location / {"), served.indexOf("    }", served.indexOf("    location / {")));
  r.check("nginx's own errors become the page, as 503", app.includes(`error_page 502 503 504 =503 ${render.MAINTENANCE_PATH};`));
  r.check("the app's own errors go through untouched", !served.includes("proxy_intercept_errors"));
  r.check("the page has a location only an error reaches", served.includes(`    location = ${render.MAINTENANCE_PATH} {\n        internal;`));
  r.check("it is the file beside the block", served.includes(`alias ${render.SITES_DIR}/app.esempio.it.maintenance.html;`) && render.maintenanceFileName("app.esempio.it") === "app.esempio.it.maintenance.html");
  r.check("it is HTML whatever nginx's types say", served.includes('default_type "text/html";'));
  r.check("it is never cached and says when to come back", served.includes('add_header Cache-Control "no-store" always;') && served.includes(`add_header Retry-After "${render.MAINTENANCE_RETRY_AFTER}" always;`));
  r.check("it carries the header the page looks for", served.includes(`add_header ${render.MAINTENANCE_HEADER} "1" always;`));
  r.check("outside a planned maintenance nothing is closed and there is no link", !served.includes("$cookie_") && !served.includes("return 503") && !served.includes("Set-Cookie"));
  r.check("the page file is never read as configuration", !render.maintenanceFileName("app.esempio.it").endsWith(".conf"));
  r.check("a page file is only made from a valid hostname", throws(() => render.maintenanceFileName("../../etc/passwd")));

  // --- nginx: planned ----------------------------------------------------------------------
  const closed = render.renderSite({ ...base, maintenance: { planned: true, bypassToken: bypass } });
  const closedApp = closed.slice(closed.indexOf("    location / {"), closed.indexOf("proxy_pass"));
  r.check("everyone gets the page, except the link's cookie", closedApp.includes(`if ($cookie_${render.BYPASS_COOKIE} != "${bypass}") {\n            return 503;\n        }`));
  r.check("the secret link sets the cookie and goes home", closed.includes(`    location = ${render.MAINTENANCE_PATH}/${bypass} {`) && closed.includes("        return 302 /;"));
  r.check("the cookie is out of the page's scripts' reach and lasts a week", closed.includes(`Set-Cookie "${render.BYPASS_COOKIE}=${bypass}; Path=/; Max-Age=${7 * 24 * 3600}; HttpOnly; SameSite=Lax" always;`));
  r.check("over HTTP the cookie is not Secure, or it would never come back", !closed.includes("; Secure"));
  const certificate = render.certificatePaths("app.esempio.it");
  const closedTls = render.renderSite({ ...base, certificate, maintenance: { planned: true, bypassToken: bypass } });
  const [closed80, closed443] = closedTls.split("\nserver {").slice(1);
  r.check("with a certificate the link lives on 443, Secure", closed443.includes(`${render.MAINTENANCE_PATH}/${bypass}`) && closed443.includes("SameSite=Lax; Secure"));
  r.check("port 80 still only redirects", !closed80.includes(render.MAINTENANCE_PATH) && closed80.includes("return 301 https://$host$request_uri;"));

  const guarded = render.renderSite({
    ...base,
    certificate,
    allow: ["192.168.1.0/24"],
    auth: { user: "admin", hash: `$6$saltsaltsaltsalt$${"a".repeat(86)}` },
    maintenance: { planned: true, bypassToken: bypass },
  });
  const pageLocation = guarded.slice(guarded.indexOf(`    location = ${render.MAINTENANCE_PATH} {`));
  r.check("a restricted project's page is behind its allow list", pageLocation.includes("allow 192.168.1.0/24;") && pageLocation.includes("deny all;"));
  r.check("and behind its password", pageLocation.includes('auth_basic "app.esempio.it";'));
  const guardedApp = guarded.slice(guarded.indexOf("    location / {"));
  r.check("the closing comes first, the checks after, as nginx runs them anyway", guardedApp.indexOf("return 503;") < guardedApp.indexOf("allow 192.168.1.0/24;"));
  r.check("the app still never sees the password", guardedApp.includes('proxy_set_header Authorization "";'));

  const twin = render.renderSite({ ...base, hostname: "www.esempio.it", redirect: { hostname: "esempio.it", https: false }, maintenance: { planned: true, bypassToken: bypass } });
  r.check("a twin only redirects, page or not", !twin.includes(render.MAINTENANCE_PATH) && !twin.includes("$cookie_"));

  r.check("a planned maintenance without its link is refused", throws(() => render.renderSite({ ...base, maintenance: { planned: true, bypassToken: null } })));
  for (const badToken of ["short", `${"a".repeat(30)}"; return 200 "x`, `${"a".repeat(30)} x`, `${"a".repeat(30)};`, "a".repeat(65)]) {
    r.check(`the link ${JSON.stringify(badToken.slice(0, 24))} is refused`, throws(() => render.renderSite({ ...base, maintenance: { planned: true, bypassToken: badToken } })));
  }

  const moved = render.retargetUpstream(closed, 21007);
  r.check("a deploy without downtime moves the app and leaves the page alone", moved.includes("proxy_pass http://127.0.0.1:21007;") && !moved.includes(":3001;") && moved.includes(`alias ${render.SITES_DIR}/app.esempio.it.maintenance.html;`));

  return r.result();
}
