import { createReporter } from "../harness.mjs";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * README badges and the «Deploy su RunPanel» link, without a server.
 *
 * A badge is a picture anyone with its address can fetch, so what it may say
 * is pinned here: fixed words and a number, escaped all the same, in colours
 * white text can be read on; the newest deploy that is a deploy; the same
 * thresholds as the status page. And the link: what it accepts, what it
 * refuses, and that the wizard's address it leads to survives the sign-in.
 *
 * Standalone: lib/badge.ts and lib/safe-path.ts import nothing, and
 * lib/deploy-link.ts only lib/git-ref.ts, which a hook resolves while it loads.
 */
export const meta = { name: "badges-unit", needsDocker: false, drivers: [], standalone: true };

/** WCAG's contrast of white text on a colour. */
function contrastWithWhite(hex) {
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((i) => channel(Number.parseInt(hex.slice(i, i + 2), 16)));
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05);
}

export async function run({ repoRoot }) {
  const r = createReporter("badges-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const read = (...parts) => readFileSync(join(repoRoot, ...parts), "utf8");

  const badge = await load("lib", "badge.ts");
  const { safeNextPath } = await load("lib", "safe-path.ts");
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const extensionless = specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier);
      return nextResolve(extensionless && context.parentURL?.endsWith(".ts") ? `${specifier}.ts` : specifier, context);
    },
  });
  let link;
  try {
    link = await load("lib", "deploy-link.ts");
  } finally {
    hook.deregister();
  }

  // --- the last deploy -----------------------------------------------------------------
  {
    const { deployBadgeState, NOT_A_DEPLOY } = badge;
    r.check("pending is under way", deployBadgeState("pending") === "running");
    r.check("building too", deployBadgeState("building") === "running");
    r.check("the live one worked", deployBadgeState("running") === "passing");
    r.check("and so did one replaced since", deployBadgeState("superseded") === "passing");
    r.check("failed failed", deployBadgeState("failed") === "failing");
    r.check("no deploy is none", deployBadgeState(undefined) === "none" && deployBadgeState(null) === "none");
    r.check("a push waiting for its CI is no deploy", deployBadgeState("waiting") === "none");
    r.check("nor is one skipped", deployBadgeState("skipped") === "none");
    r.check("and the store is asked past both", NOT_A_DEPLOY.join(",") === "waiting,skipped");
    const serve = read("services", "badges", "serve.ts");
    r.check(
      "the badge reads the newest row that is a deploy",
      /\.where\("status", "not in", \[\.\.\.NOT_A_DEPLOY\]\)\s*\.orderBy\("started_at", "desc"\)\s*\.limit\(1\)/.test(serve)
    );
  }

  // --- the words --------------------------------------------------------------------------
  {
    const { deployBadgeText, uptimeBadgeText, badgePercent, uptimeTone } = badge;
    r.check("italian deploy words", ["running", "passing", "failing", "none"].map((s) => deployBadgeText(s, "it").message).join("|") === "in corso|riuscito|fallito|nessuno");
    r.check("english deploy words", ["running", "passing", "failing", "none"].map((s) => deployBadgeText(s, "en").message).join("|") === "running|passing|failing|none");
    r.check("the label is fixed", deployBadgeText("passing", "it").label === "deploy" && deployBadgeText("passing", "en").label === "deploy");
    r.check("uptime over 30 days, in Italian", uptimeBadgeText(0.9995, "30d", "it").label === "uptime 30g" && uptimeBadgeText(0.9995, "30d", "it").message === "99,95%");
    r.check("and in English", uptimeBadgeText(0.9995, "30d", "en").label === "uptime 30d" && uptimeBadgeText(0.9995, "30d", "en").message === "99.95%");
    r.check("over 24 hours", uptimeBadgeText(1, "24h", "it").label === "uptime 24h" && uptimeBadgeText(1, "24h", "it").message === "100%");
    r.check("no data is said so", uptimeBadgeText(null, "30d", "it").message === "n/d" && uptimeBadgeText(null, "30d", "en").message === "n/a");
    r.check("and is grey", uptimeBadgeText(null, "30d", "it").tone === "neutral");
    r.check("a percentage is cut, never rounded up to 100", badgePercent(0.99999, "it") === "99,99%");
    r.check("0.9995 is 99,95, floating point notwithstanding", badgePercent(0.9995, "it") === "99,95%");
    r.check("two decimals always", badgePercent(0.5, "en") === "50.00%");
    r.check("green from 99,95%", uptimeTone(0.9995) === "success" && uptimeTone(1) === "success");
    r.check("yellow below it", uptimeTone(0.99949) === "warning" && uptimeTone(0.99) === "warning");
    r.check("red below 99%", uptimeTone(0.98999) === "danger" && uptimeTone(0) === "danger");
    r.check("grey without data", uptimeTone(null) === "neutral" && uptimeTone(Number.NaN) === "neutral");
    r.check("the status page's thresholds", read("lib", "status-page.ts").includes("ratio >= 0.9995") && read("lib", "status-page.ts").includes("ratio >= 0.99"));
  }

  // --- the picture --------------------------------------------------------------------------
  {
    const { renderBadge, textWidth, escapeXml, BADGE_COLORS, UNAVAILABLE_TEXT } = badge;
    for (const [tone, color] of Object.entries(BADGE_COLORS)) {
      r.check(`${tone}: white text reads at 4.5:1 or more`, contrastWithWhite(color) >= 4.5, contrastWithWhite(color).toFixed(2));
    }
    r.check("a longer text is wider", textWidth("riuscito") < textWidth("non disponibile") && textWidth("") === 0);
    const narrow = renderBadge({ label: "deploy", message: "none", tone: "neutral" });
    const wide = renderBadge({ label: "deploy", message: "in corso da un po'", tone: "accent" });
    const widthOf = (svg) => Number(/<svg[^>]* width="(\d+)"/.exec(svg)?.[1]);
    r.check("and so is its badge", widthOf(wide) > widthOf(narrow), `${widthOf(narrow)} < ${widthOf(wide)}`);
    r.check("each half holds its text to the table's width", narrow.includes(`textLength="${textWidth("deploy")}"`) && narrow.includes(`textLength="${textWidth("none")}"`));
    r.check("the tone's colour is the one drawn", wide.includes(`fill="${BADGE_COLORS.accent}"`) && narrow.includes(`fill="${BADGE_COLORS.neutral}"`));
    r.check("no font is loaded, no script, no link", !/@import|<script|href=|xlink|url\((?!#r\))/i.test(wide), wide);

    const hostile = renderBadge({ label: '<a href="x">&', message: "'</text><script>", tone: "success" });
    r.check("text is escaped", !hostile.includes("<script>") && !hostile.includes('<a href') && hostile.includes("&lt;a href=&quot;x&quot;&gt;&amp;"), hostile);
    r.check("the five XML characters", escapeXml(`&<>"'`) === "&amp;&lt;&gt;&quot;&#39;");

    const missing = renderBadge(UNAVAILABLE_TEXT);
    r.check("no badge is a grey «non disponibile»", missing.includes("non disponibile") && missing.includes(BADGE_COLORS.neutral));
    r.check("drawn the same every time", renderBadge(UNAVAILABLE_TEXT) === missing);
  }

  // --- the static button ----------------------------------------------------------------------
  {
    const { renderBadge, deployButtonText, deployButtonFile } = badge;
    for (const lang of ["it", "en"]) {
      const file = deployButtonFile(lang);
      // A checkout may turn the file's line ends into CRLF; the file served on a server keeps LF.
      const stored = read("public", file).replace(/\r\n/g, "\n");
      r.check(`public/${file} is renderBadge's`, stored === renderBadge(deployButtonText(lang)), file);
    }
    r.check("the buttons say it in each language", deployButtonText("it").label === "Deploy su" && deployButtonText("en").label === "Deploy on");
  }

  // --- what another server sends -----------------------------------------------------------------
  {
    const { readBadgeValue } = badge;
    const deploy = readBadgeValue({ state: "passing", lang: "en", name: "Shop", commit: "abc" }, "deploy.svg");
    r.check("a deploy value is rebuilt field by field", JSON.stringify(deploy) === JSON.stringify({ file: "deploy.svg", state: "passing", lang: "en" }), JSON.stringify(deploy));
    const uptime = readBadgeValue({ ratio: 1.7, period: "24h", lang: "it" }, "uptime.svg");
    r.check("a ratio is held to 0-1", uptime?.ratio === 1 && uptime.period === "24h");
    r.check("no data stays no data", readBadgeValue({ ratio: null, period: "30d", lang: "it" }, "uptime.svg")?.ratio === null);
    r.check("an unknown state is no badge", readBadgeValue({ state: "<b>", lang: "it" }, "deploy.svg") === null);
    r.check("an unknown language is no badge", readBadgeValue({ state: "passing", lang: "fr" }, "deploy.svg") === null);
    r.check("a ratio that is not a number is no badge", readBadgeValue({ ratio: "99%", period: "30d", lang: "it" }, "uptime.svg") === null);
    r.check("nor is an unknown period", readBadgeValue({ ratio: 0.5, period: "1y", lang: "it" }, "uptime.svg") === null);
    r.check("nor is nothing at all", readBadgeValue(null, "deploy.svg") === null && readBadgeValue("x", "uptime.svg") === null);
  }

  // --- in a configuration backup ------------------------------------------------------------------
  // The settings travel, the secret never: an archive must not hand out an
  // address that works, and a restore that switches the badges on makes one.
  {
    const { badgeSettingsOf, readBadgeSettings, restoreNeedsFreshToken, DEFAULT_BADGE_SETTINGS } = badge;
    const row = { project_id: "p1", token_hash: "ab".repeat(32), token_sealed: "sealed-secret", deploy: 1, uptime: 0, uptime_period: "24h", lang: "en", created_at: "x", updated_at: "x" };
    const exported = badgeSettingsOf(row);
    r.check(
      "a row's settings are its four fields and nothing else",
      JSON.stringify(exported) === JSON.stringify({ deploy: true, uptime: false, uptimePeriod: "24h", lang: "en" }),
      JSON.stringify(exported)
    );
    r.check("never the secret or its hash", !JSON.stringify(exported).includes("sealed-secret") && !JSON.stringify(exported).includes("abab"));
    r.check("no row is every badge off", JSON.stringify(badgeSettingsOf(null)) === JSON.stringify(DEFAULT_BADGE_SETTINGS) && !DEFAULT_BADGE_SETTINGS.deploy && !DEFAULT_BADGE_SETTINGS.uptime);
    r.check("an archive's settings read back as they were written", JSON.stringify(readBadgeSettings(JSON.parse(JSON.stringify(exported)))) === JSON.stringify(exported));
    r.check(
      "rebuilt field by field: a secret in the archive goes nowhere",
      JSON.stringify(readBadgeSettings({ ...exported, token: "x".repeat(22), token_hash: "y" })) === JSON.stringify(exported)
    );
    r.check("anything else is no settings", readBadgeSettings({ deploy: 1, uptime: false, uptimePeriod: "30d", lang: "it" }) === null && readBadgeSettings({ ...exported, lang: "fr" }) === null && readBadgeSettings(null) === null);

    const off = { deploy: false, uptime: false };
    const on = { deploy: true, uptime: false };
    r.check("switched on where there were none: a fresh address", restoreNeedsFreshToken(null, on));
    r.check("switched on from all off: a fresh address, the retired one stays retired", restoreNeedsFreshToken(off, on));
    r.check("a badge already on keeps the address its README has", !restoreNeedsFreshToken(on, { deploy: true, uptime: true }) && !restoreNeedsFreshToken({ deploy: false, uptime: true }, on));
    r.check("all off needs no address", !restoreNeedsFreshToken(null, off) && !restoreNeedsFreshToken(on, off));

    const exporter = read("services", "backup", "project-export.ts");
    r.check("the configuration's export carries the settings", exporter.includes("badges: await exportedBadges(project.id)"));
    r.check("built from the row's four fields", /exportedBadges[\s\S]{0,300}return row \? badgeSettingsOf\(row\) : null/.test(read("services", "badges", "store.ts")));
    r.check("and a restore reads them back field by field", read("services", "backup", "restore.ts").includes("readBadgeSettings(payload.badges)"));
  }

  // --- the address -----------------------------------------------------------------------------
  {
    const { isBadgeTokenShape, isBadgeFile, badgePath, readmeSnippets, badgeUrls } = badge;
    r.check("a secret is 22 characters of base64url", isBadgeTokenShape("A".repeat(22)) && !isBadgeTokenShape("A".repeat(21)) && !isBadgeTokenShape(`${"A".repeat(21)}/`));
    r.check("two files, nothing else", isBadgeFile("deploy.svg") && isBadgeFile("uptime.svg") && !isBadgeFile("deploy.png") && !isBadgeFile("../x"));
    r.check("a badge of this panel", badgePath("t".repeat(22), "deploy.svg") === `/badge/${"t".repeat(22)}/deploy.svg`);
    r.check("one of another server names it", badgePath("t".repeat(22), "uptime.svg", "m1") === `/badge/m1/${"t".repeat(22)}/uptime.svg`);
    const paths = { "deploy.svg": "/badge/T/deploy.svg", "uptime.svg": "/badge/T/uptime.svg" };
    const snippets = readmeSnippets({ base: "https://panel.example/", paths, statusPageUrl: "https://panel.example/status/abc" });
    r.check(
      "the README gets both, the uptime leading to the status page",
      snippets.markdown ===
        "![deploy](https://panel.example/badge/T/deploy.svg) [![uptime](https://panel.example/badge/T/uptime.svg)](https://panel.example/status/abc)",
      snippets.markdown
    );
    r.check("and as HTML", snippets.html.startsWith('<img src="https://panel.example/badge/T/deploy.svg" alt="deploy">'), snippets.html);
    r.check("only the badges that are on", readmeSnippets({ base: "https://p", paths: { "uptime.svg": "/u" }, statusPageUrl: null }).markdown === "![uptime](https://p/u)");
    r.check("none on, nothing to paste", readmeSnippets({ base: "https://p", paths: {}, statusPageUrl: null }).markdown === "" && Object.keys(badgeUrls({ base: "x", paths: {} })).length === 0);
  }

  // --- the «Deploy su RunPanel» link ---------------------------------------------------------------
  {
    const { parseDeployLink, wizardPath, signInPath, deployLinkPath, repoOfSourceUrl } = link;
    const q = (text) => parseDeployLink(new URLSearchParams(text));
    r.check("owner/name, a branch and a runtime", JSON.stringify(q("repo=owner/nome&branch=main&runtime=node")) === JSON.stringify({ repo: "owner/nome", branch: "main", runtime: "node" }));
    r.check("the repository alone", JSON.stringify(q("repo=o/r")) === JSON.stringify({ repo: "o/r", branch: null, runtime: null }));
    r.check("a branch with a slash", q("repo=o/r&branch=feature/x")?.branch === "feature/x");
    r.check("anything else is ignored", q("repo=o/r&utm_source=x&name=pwn")?.repo === "o/r");
    r.check("an object of parameters reads the same", parseDeployLink({ repo: "o/r", branch: "dev" })?.branch === "dev");
    for (const [label, text] of [
      ["no repository", "branch=main"],
      ["an empty one", "repo="],
      ["a whole address", "repo=https://github.com/o/r"],
      ["a scheme of another kind", "repo=javascript:alert(1)"],
      ["a host", "repo=github.com/o/r"],
      ["a double slash", "repo=o//r"],
      ["a third part", "repo=o/r/x"],
      ["a leading slash", "repo=/o/r"],
      ["dot-dot as the name", "repo=o/.."],
      ["dot as the name", "repo=o/."],
      ["dot-dot in the branch", "repo=o/r&branch=a/../b"],
      ["a branch starting with a dash", "repo=o/r&branch=-x"],
      ["a branch with a space", "repo=o/r&branch=a%20b"],
      ["an owner too long", `repo=${"a".repeat(40)}/r`],
      ["an owner ending with a dash", "repo=o-/r"],
      ["a name too long", `repo=o/${"r".repeat(101)}`],
      ["a branch too long", `repo=o/r&branch=${"b".repeat(256)}`],
      ["an unknown runtime", "repo=o/r&runtime=php"],
      ["a runtime in capitals", "repo=o/r&runtime=Node"],
      ["a parameter given twice", "repo=o/r&repo=x/y"],
      ["a backslash", "repo=o\\r"],
    ]) {
      r.check(`refused: ${label}`, q(text) === null, text);
    }

    const valid = q("repo=owner/nome&branch=feature/x&runtime=static");
    r.check("the wizard's address keeps its slashes", wizardPath(valid) === "/projects/new?repo=owner/nome&branch=feature/x&runtime=static", wizardPath(valid));
    const login = signInPath(valid);
    const next = new URLSearchParams(login.slice(login.indexOf("?") + 1)).get("next");
    r.check("through the sign-in, it comes back whole", login.startsWith("/login?next=") && next === wizardPath(valid), login);
    r.check("and the sign-in follows it", safeNextPath(next) === wizardPath(valid), String(safeNextPath(next)));
    r.check("a long link too, under the sign-in's limit", safeNextPath(wizardPath(q(`repo=${"a".repeat(39)}/${"r".repeat(100)}&branch=${"b".repeat(255)}&runtime=compose`))) !== null);
    r.check("the README's link", deployLinkPath(valid) === "/deploy?repo=owner/nome&branch=feature/x&runtime=static");
    r.check("the link reads back what it says", JSON.stringify(parseDeployLink(new URLSearchParams(deployLinkPath(valid).split("?")[1]))) === JSON.stringify(valid));

    r.check("a project's repository, from its clone URL", repoOfSourceUrl("https://github.com/me/app.git") === "me/app");
    r.check("or its SSH one", repoOfSourceUrl("git@github.com:me/app.git") === "me/app");
    r.check("not from another host", repoOfSourceUrl("https://gitlab.com/me/app") === null && repoOfSourceUrl(null) === null);
  }

  // --- what only the source can show ---------------------------------------------------------------
  {
    const route = read("app", "(public)", "badge", "[...path]", "route.ts");
    const deploy = read("app", "(public)", "deploy", "route.ts");
    const serve = read("services", "badges", "serve.ts");
    r.check("the badges are outside app/api, where proxy.ts does not ask for a session", !read("proxy.ts").includes("/badge"));
    r.check("nothing counts a request in the store", ![route, deploy, serve].some((text) => /consumeRateLimit\(|\.insertInto\(|\.updateTable\(|\.deleteFrom\(/.test(text)));
    r.check("every miss is the one 404", route.includes("missResponse()") && serve.includes("if (!value) return missResponse();"));
    r.check("the answers a badge carries", ["public, max-age=300", "public, max-age=60", "nosniff", "default-src 'none'; style-src 'unsafe-inline'", "image/svg+xml"].every((s) => serve.includes(s)));
    r.check("answers are kept a minute, at most 500 of them", serve.includes("TTL_MS = 60_000") && serve.includes("MAX_ENTRIES = 500"));
    r.check(
      "the panel's own headers give a badge its policy, which a route's would not survive",
      read("next.config.ts").includes('source: "/badge/:path*"') && read("next.config.ts").includes("default-src 'none'; style-src 'unsafe-inline'")
    );
    r.check("a deleted project's badges go from the cache with it", read("services", "project-delete.ts").includes("invalidateBadges()"));

    // What the public address may cost: misses per reader, calls per server.
    r.check(
      "60 answers a minute the cache did not have, per address; 8 calls at once to one server; the cluster's list kept half a minute",
      badge.BADGE_MISS_RATE.max === 60 && badge.BADGE_MISS_RATE.windowMs === 60_000 && badge.BADGE_MEMBER_IN_FLIGHT_MAX === 8 && badge.BADGE_MEMBERS_TTL_MS === 30_000
    );
    r.check(
      "the public route counts per address only what the cache does not have",
      route.includes("trustedClientIp(request)") && route.includes("admitMiss(ip, now)") && serve.indexOf("if (admit && !admit()) return Promise.resolve(null);") > serve.indexOf("if (hit && now - hit.at < TTL_MS")
    );
    r.check("another panel asking for its reader is not counted", read("app", "api", "cluster", "badge", "route.ts").includes("localBadge(token, file);"));
    const remote = serve.slice(serve.indexOf("export async function remoteBadge"));
    r.check(
      "a server that is not in the cluster is refused before the cache, from the list kept half a minute",
      remote.indexOf("await knownMembers(now)") > 0 && remote.indexOf("if (!member) return null;") < remote.indexOf("remember(key, () => askMember") && !serve.includes("getMember(")
    );
    const ask = serve.slice(serve.indexOf("async function askMember"));
    r.check(
      "calls to one server are capped, a place given back whatever happens, and past the cap the grey badge kept nowhere",
      ask.indexOf("if (!limit.enter(member.id)) throw new MemberBusy();") < ask.indexOf("signedFetch(") && /finally \{\s*limit\.leave\(member\.id\);/.test(ask)
    );
    r.check("a server that does not answer is a miss kept the minute, not asked again at every request", /\} catch \{\s*return null;\s*\} finally/.test(ask));
    r.check("the link answers with a path of this panel, never cached", deploy.includes("Location: location") && deploy.includes('"Cache-Control": "no-store"') && !/new URL\(|redirect\(/.test(deploy));
  }

  return r.result();
}
