import { createReporter } from "../harness.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A monorepo, without a server: the app's folder as it may be stored, the
 * watched folders as globs, which files a push or a comparison changed, and
 * whether that deploys — with every case of "not known" deploying.
 *
 * The pipeline building from the folder, the skipped row from a real push
 * and the poller are the `monorepo` suite.
 */
export const meta = { name: "watch-paths-unit", needsDocker: false, drivers: [], standalone: true };

const A = "a".repeat(40);
const B = "b".repeat(40);

export async function run({ repoRoot }) {
  const r = createReporter("watch-paths-unit");
  const w = await import(pathToFileURL(join(repoRoot, "lib", "watch-paths.ts")).href);

  // --- the app's folder -------------------------------------------------------------------
  r.check("nothing, or the root, is the root", w.normalizeRoot(undefined) === "" && w.normalizeRoot("") === "" && w.normalizeRoot("/") === "" && w.normalizeRoot("./") === "" && w.normalizeRoot(" . ") === "");
  r.check("a folder is kept as written, without the slashes around it", w.normalizeRoot("apps/web") === "apps/web" && w.normalizeRoot("/apps/web/") === "apps/web" && w.normalizeRoot("./apps//web") === "apps/web");
  r.check("going up is refused", w.normalizeRoot("../other") === null && w.normalizeRoot("apps/../../etc") === null);
  r.check("backslashes are refused", w.normalizeRoot("apps\\web") === null);
  r.check("the git folder is refused, in any case", w.normalizeRoot(".git") === null && w.normalizeRoot("apps/.GIT/hooks") === null);
  r.check("a part git would read as an option is refused", w.normalizeRoot("-rf") === null && w.normalizeRoot("apps/--upload-pack=x") === null);
  r.check("characters a folder does not need are refused", w.normalizeRoot("apps/we b") === null && w.normalizeRoot("apps/$(id)") === null && w.normalizeRoot("a\0b") === null);
  r.check("a dot inside a name is fine", w.normalizeRoot("apps/web.v2") === "apps/web.v2" && w.normalizeRoot("@scope/pkg") === "@scope/pkg");
  r.check("too long is refused", w.normalizeRoot("a/".repeat(150)) === null);
  r.check("something that is not text is refused", w.normalizeRoot(7) === null);

  // --- a Docker build in a monorepo -----------------------------------------------------------
  const docker = (root, panelSet, context = ".", dockerfile = undefined) => w.dockerBuildPaths({ root, panelSet, context, dockerfile });
  const none = { context: false, dockerfile: false };
  r.check("no folder: the contract's context and Dockerfile, as always", JSON.stringify(docker("", none, ".", "Dockerfile.prod")) === JSON.stringify({ context: ".", dockerfile: "Dockerfile.prod" }));
  r.check("a folder: its own context and Dockerfile", JSON.stringify(docker("apps/web", none)) === JSON.stringify({ context: "apps/web", dockerfile: "apps/web/Dockerfile" }));
  r.check(
    "what the panel set stays relative to the root, and wins",
    JSON.stringify(docker("apps/web", { context: true, dockerfile: true }, ".", "apps/web/Dockerfile.monorepo")) === JSON.stringify({ context: ".", dockerfile: "apps/web/Dockerfile.monorepo" })
  );
  r.check("one set, the other follows the folder", JSON.stringify(docker("apps/web", { context: true, dockerfile: false }, ".")) === JSON.stringify({ context: ".", dockerfile: "apps/web/Dockerfile" }));

  // --- the rules ----------------------------------------------------------------------------
  const watched = (rules, file) => w.isWatched(w.compileWatch(rules).rules, file);
  r.check("** matches any depth", watched(["apps/web/**"], "apps/web/src/a/b.ts") && watched(["apps/web/**"], "apps/web/package.json"));
  r.check("and not a neighbour", !watched(["apps/web/**"], "apps/admin/x.ts") && !watched(["apps/web/**"], "apps/webby/x.ts"));
  r.check("a folder written without a glob is the folder and all under it", watched(["packages/ui"], "packages/ui/button.tsx") && !watched(["packages/ui"], "packages/uikit/x.ts"));
  r.check("a file written without a glob is that file", watched(["pnpm-lock.yaml"], "pnpm-lock.yaml") && !watched(["pnpm-lock.yaml"], "apps/pnpm-lock.yaml"));
  r.check("a trailing slash is a folder", watched(["apps/web/"], "apps/web/x") && !watched(["apps/web/"], "apps/website/x"));
  r.check("* stays inside a folder", watched(["apps/*/package.json"], "apps/web/package.json") && !watched(["apps/*/package.json"], "apps/web/sub/package.json"));
  r.check("? is one character", watched(["v?.txt"], "v1.txt") && !watched(["v?.txt"], "v10.txt"));
  r.check("**/ at the start matches at the root too", watched(["**/*.md"], "README.md") && watched(["**/*.md"], "docs/a/b.md"));
  r.check("a leading slash or ./ is the root", watched(["/apps/web/**"], "apps/web/x") && watched(["./apps/web/**"], "apps/web/x"));
  r.check("regex characters are only characters", watched(["a+b(c)/**"], "a+b(c)/x") && !watched(["a.b"], "axb"));
  r.check("! leaves something out", !watched(["apps/web/**", "!**/*.md"], "apps/web/README.md") && watched(["apps/web/**", "!**/*.md"], "apps/web/x.ts"));
  r.check("the last rule that matches decides", watched(["apps/web/**", "!**/*.md", "apps/web/CHANGELOG.md"], "apps/web/CHANGELOG.md"));
  r.check("only exclusions: everything else is watched", watched(["!docs/**"], "src/x.ts") && !watched(["!docs/**"], "docs/a.md"));
  const compiled = w.compileWatch("apps/web/**\n\n# a comment\n../etc\n!**/*.md\napps/web/**");
  r.check("rules are read one per line, without blanks, comments and repeats", compiled.rules.length === 2, JSON.stringify(compiled.rules.map((x) => x.pattern)));
  r.check("a rule that leaves the repository is refused and said", compiled.errors.length === 1 && /esce dal repository/.test(compiled.errors[0]), JSON.stringify(compiled.errors));
  r.check("the errors for the route", w.watchRuleError("!") !== null && w.watchRuleError("a\\b") !== null && w.watchRuleError("x".repeat(201)) !== null && w.watchRuleError("apps/web/**") === null);
  r.check("at most fifty rules are compiled", w.compileWatch(Array.from({ length: 80 }, (_, i) => `d${i}/**`)).rules.length === 50);
  r.check("** inside a name is one more *, as in a .gitignore", watched(["apps/**.ts"], "apps/x.ts") && !watched(["apps/**.ts"], "apps/a/x.ts"));

  // A rule is typed by a person and the paths arrive with a push: a glob that
  // a regular expression would backtrack on for ever has to stay quick.
  const started = Date.now();
  const nasty = [`${"*a".repeat(40)}*b`, `${"**/".repeat(60)}x`, `${"a*".repeat(60)}`];
  const longName = "a".repeat(250);
  const deep = Array.from({ length: 200 }, () => "a").join("/");
  const answers = nasty.flatMap((rule) => [watched([rule], longName), watched([rule], `${deep}/y`)]);
  r.check("a glob made of stars against long paths answers at once", answers.length === 6 && Date.now() - started < 2000, `${Date.now() - started} ms`);

  // --- «Prova un percorso» ---------------------------------------------------------------------
  const tried = w.testPath("apps/web/**\n!**/*.md", "apps/web/README.md");
  r.check("a path tried says which rule decides", tried.deploy === false && tried.rule === "!**/*.md", JSON.stringify(tried));
  r.check("no rules: every path deploys", w.testPath("", "anything").deploy === true && w.testPath("", "anything").rule === null);
  r.check("a path nothing matches does not deploy", w.testPath("apps/web/**", "apps/admin/x.ts").deploy === false && w.testPath("apps/web/**", "apps/admin/x.ts").rule === null);

  // --- the files of a push ------------------------------------------------------------------------
  const push = (over = {}) => ({
    before: A,
    forced: false,
    commits: [
      { added: ["apps/admin/new.ts"], modified: ["apps/admin/src/x.ts"], removed: [] },
      { added: [], modified: ["apps/admin/src/x.ts"], removed: ["apps/admin/old.ts"] },
    ],
    ...over,
  });
  const fromPush = w.filesFromPush(push(), A);
  r.check("the files of every commit, once each", "files" in fromPush && fromPush.files.length === 3 && fromPush.files.includes("apps/admin/old.ts"), JSON.stringify(fromPush));
  r.check("only when the push starts from the version online", "unknown" in w.filesFromPush(push(), B) && "unknown" in w.filesFromPush(push(), null));
  r.check("not for a forced push", /forzato/.test(w.filesFromPush(push({ forced: true }), A).unknown ?? ""));
  r.check("not with 2048 commits, the most a push lists", /2048/.test(w.filesFromPush(push({ commits: Array.from({ length: 2048 }, () => ({ added: ["a"] })) }), A).unknown ?? ""));
  r.check("not when it lists no commit", "unknown" in w.filesFromPush(push({ commits: [] }), A));
  r.check("nothing for what is not a push", "unknown" in w.filesFromPush(null, A));

  // --- the files of a comparison ---------------------------------------------------------------------
  const compare = (status, files) => ({ status, files });
  const ahead = w.filesFromCompare(compare("ahead", [{ filename: "apps/web/a.ts" }, { filename: "apps/web/new.ts", previous_filename: "apps/admin/old.ts", status: "renamed" }]));
  r.check("a branch ahead of the version online gives its files", "files" in ahead && ahead.files.length === 3, JSON.stringify(ahead));
  r.check("a renamed file counts with both its names", "files" in ahead && ahead.files.includes("apps/admin/old.ts") && ahead.files.includes("apps/web/new.ts"));
  r.check("identical is no file changed", JSON.stringify(w.filesFromCompare(compare("identical", []))) === JSON.stringify({ files: [] }));
  r.check("a history that diverged is not known", /storia/.test(w.filesFromCompare(compare("diverged", [{ filename: "a" }])).unknown ?? ""));
  r.check("nor one that went back", /più vecchio/.test(w.filesFromCompare(compare("behind", [])).unknown ?? ""));
  r.check("300 files may be cut by GitHub: not known", /300/.test(w.filesFromCompare(compare("ahead", Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` })))).unknown ?? ""));
  r.check("a pull request takes any status", "files" in w.filesFromCompare(compare("diverged", [{ filename: "a" }]), { anyStatus: true }));
  r.check("no list at all is not known", "unknown" in w.filesFromCompare({ status: "ahead" }) && "unknown" in w.filesFromCompare("nope"));

  // --- the decision ----------------------------------------------------------------------------------
  const rules = w.compileWatch(["apps/web/**"]).rules;
  const skip = w.decideByPaths(rules, { files: ["apps/admin/src/x.ts", "apps/admin/new.ts"] });
  r.check("a push that touches no watched file does not deploy", skip.deploy === false, JSON.stringify(skip));
  r.check("and says why, with how many files and an example", skip.reason === "Il push non tocca apps/web/** (2 file cambiati, es. apps/admin/src/x.ts)", skip.reason);
  const go = w.decideByPaths(rules, { files: ["apps/admin/x.ts", "apps/web/page.tsx"] });
  r.check("one that touches one deploys, naming it", go.deploy === true && go.matched.join() === "apps/web/page.tsx" && /apps\/web\/page\.tsx/.test(go.reason), JSON.stringify(go));
  for (const why of ["push forzato", "la storia del branch non segue più la versione online", "300 file o più: GitHub non li elenca tutti", "2048 commit o più: GitHub non li elenca tutti", "GitHub ha risposto 502 al confronto", "nessuna versione online da confrontare"]) {
    const doubt = w.decideByPaths(rules, { unknown: why });
    r.check(`not known (${why}): it deploys, saying why`, doubt.deploy === true && doubt.reason.includes(why), doubt.reason);
  }
  r.check("no rules: every push deploys, as before", w.decideByPaths([], { files: [] }).deploy === true);
  r.check("nothing changed is no deploy", w.decideByPaths(rules, { files: [] }).deploy === false);

  const lines = w.pathLogLines({ rules, commit: B, decision: skip, source: "dal webhook" });
  r.check("the log has the rules, the commit, the count and its source, and the files", lines[1] === "Regole: apps/web/**" && lines[2] === "Commit bbbbbbb: 2 file cambiati, dal webhook" && lines.includes("  apps/admin/new.ts"), JSON.stringify(lines));
  const many = w.decideByPaths(rules, { files: Array.from({ length: 14 }, (_, i) => `apps/admin/f${i}.ts`) });
  const manyLines = w.pathLogLines({ rules, commit: B, decision: many, source: null });
  r.check("at most ten files, and how many more", manyLines.filter((l) => l.startsWith("  apps/")).length === 10 && manyLines.includes("  … e altri 4"), JSON.stringify(manyLines));
  r.check("the rules a sentence names are the watched ones", w.describeRules(w.compileWatch(["a/**", "!**/*.md", "b/**", "c/**", "d/**"]).rules) === "a/**, b/**, c/**…");

  return r.result();
}
