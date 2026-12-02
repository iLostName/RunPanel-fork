import { createReporter } from "../harness.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * `runpanel`, the command line, without a panel: cli/runpanel.mjs imported as a
 * module runs nothing and hands out its pieces.
 *
 * The words of a command line, which project a word names on which server,
 * where the configuration lives on each system, the live stream cut anywhere,
 * a deploy followed through its events (queued and waiting for the CI too),
 * what `env push` sends, the `.env` it writes read back exactly, its parser
 * against the panel's own on the same files, the version check, and the
 * contract with the panel (protocol, build line, ETag, the token's header).
 */
export const meta = { name: "cli-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("cli-unit");
  const cli = await import(pathToFileURL(join(repoRoot, "cli", "runpanel.mjs")).href);
  const panelParser = await import(pathToFileURL(join(repoRoot, "lib", "dotenv-parse.ts")).href);
  const protocol = await import(pathToFileURL(join(repoRoot, "lib", "cli-protocol.ts")).href);
  const revision = await import(pathToFileURL(join(repoRoot, "lib", "env-revision.ts")).href);
  const via = await import(pathToFileURL(join(repoRoot, "lib", "via-token.ts")).href);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const usage = (argv) => {
    try {
      cli.parseCommandLine(argv);
      return null;
    } catch (error) {
      return error;
    }
  };

  // --- the command line ---------------------------------------------------------------------
  {
    const deploy = cli.parseCommandLine(["deploy", "negozio", "--wait", "--commit", "abc1234", "--server", "nodo-b"]);
    r.check("a command, its word and its options", deploy.command === "deploy" && same(deploy.args, ["negozio"]) && deploy.options.wait === true && deploy.options.commit === "abc1234" && deploy.options.server === "nodo-b", JSON.stringify(deploy));
    const logs = cli.parseCommandLine(["logs", "negozio", "-n", "50", "-f"]);
    r.check("short options", logs.options.lines === "50" && logs.options.follow === true);
    const pull = cli.parseCommandLine(["env", "pull", "negozio", "prod.env", "--resolved"]);
    r.check("env pull and env push are commands of their own", pull.command === "env pull" && same(pull.args, ["negozio", "prod.env"]));
    r.check("global options go anywhere", cli.parseCommandLine(["--panel", "casa", "projects", "--json"]).options.panel === "casa");
    r.check("--version and help need nothing else", cli.parseCommandLine(["--version"]).command === "version" && cli.parseCommandLine([]).command === "help" && cli.parseCommandLine(["deploy", "--help"]).command === "help");
    const wrong = usage(["projects", "--wait"]);
    r.check("an option of another command is refused, exit 2", wrong?.exitCode === 2 && /--wait non vale per runpanel projects/.test(wrong.message), wrong?.message);
    r.check("an unknown option is refused in Italian", /Opzione sconosciuta: --nope/.test(usage(["projects", "--nope"])?.message ?? ""));
    r.check("a missing word says how it is used", /Si usa così: runpanel deploy <progetto>/.test(usage(["deploy"])?.message ?? ""));
    r.check("too many words too", usage(["status", "a", "b"])?.exitCode === 2);
    r.check("env without pull or push", /pull o push/.test(usage(["env", "show", "x"])?.message ?? ""));
    r.check("an unknown command", /Comando sconosciuto: bogus/.test(usage(["bogus"])?.message ?? ""));
  }

  // --- which project, which server -------------------------------------------------------------------
  {
    const projects = [
      { id: "p1", slug: "negozio", name: "Negozio", memberId: "a", memberName: "pannello-a" },
      { id: "p2", slug: "blog", name: "Blog", memberId: "a", memberName: "pannello-a" },
      { id: "p3", slug: "blog", name: "Blog", memberId: "b", memberName: "nodo-b" },
      { id: "negozio-2", slug: "altro", name: "Altro", memberId: "b", memberName: "nodo-b" },
    ];
    r.check("by id", cli.pickProject(projects, "p2").project?.id === "p2");
    r.check("by slug", cli.pickProject(projects, "negozio").project?.id === "p1");
    r.check("by name, ignoring case", cli.pickProject(projects, "NEGOZIO").project?.id === "p1");
    r.check("an id wins over a name", cli.pickProject([...projects, { id: "x", slug: "x", name: "p1" }], "p1").project?.id === "p1");
    r.check("the same slug on two servers is ambiguous", cli.pickProject(projects, "blog").ambiguous?.length === 2);
    r.check("nothing is missing", cli.pickProject(projects, "nessuno").missing === true);

    const members = [
      { id: "a", name: "pannello-a", self: true, url: null },
      { id: "b", name: "nodo-b", self: false, url: "http://10.0.0.2:3000" },
    ];
    r.check("a server by name or id", cli.pickServer(members, "NODO-B").id === "b" && cli.pickServer(members, "a").id === "a");
    let missing = null;
    try {
      cli.pickServer(members, "c");
    } catch (error) {
      missing = error;
    }
    r.check("an unknown server names the others", /nodo-b/.test(missing?.message ?? ""));
    r.check("this server is the local API", cli.apiUrl("https://p.it", "/api/projects", members[0]) === "https://p.it/api/projects");
    r.check(
      "another one goes through the token forward",
      cli.apiUrl("https://p.it", "/api/projects/x/env?reveal=true", members[1]) === "https://p.it/api/cluster/forward/b/projects/x/env?reveal=true"
    );
  }

  // --- where things live -------------------------------------------------------------------------------
  {
    const env = {};
    r.check("Windows: %APPDATA%\\RunPanel", cli.configPath({ platform: "win32", env: { APPDATA: "C:\\Users\\m\\AppData\\Roaming" }, home: "C:\\Users\\m" }) === "C:\\Users\\m\\AppData\\Roaming\\RunPanel\\config.json");
    r.check("Linux and macOS: ~/.config/runpanel", cli.configPath({ platform: "linux", env, home: "/home/m" }) === "/home/m/.config/runpanel/config.json" && cli.configPath({ platform: "darwin", env, home: "/Users/m" }) === "/Users/m/.config/runpanel/config.json");
    r.check("XDG_CONFIG_HOME, when absolute", cli.configPath({ platform: "linux", env: { XDG_CONFIG_HOME: "/cfg" }, home: "/home/m" }) === "/cfg/runpanel/config.json" && cli.configPath({ platform: "linux", env: { XDG_CONFIG_HOME: "rel" }, home: "/home/m" }) === "/home/m/.config/runpanel/config.json");
    r.check("RUNPANEL_CONFIG moves it", cli.configPath({ platform: "linux", env: { RUNPANEL_CONFIG: join(tmpdir(), "x.json") }, home: "/home/m" }) === join(tmpdir(), "x.json"));
    const win = cli.installPaths({ platform: "win32", env: { LOCALAPPDATA: "C:\\L" }, home: "C:\\Users\\m" });
    r.check("install on Windows: %LOCALAPPDATA%\\RunPanel with bin\\runpanel.cmd", win.file === "C:\\L\\RunPanel\\runpanel.mjs" && win.launcher === "C:\\L\\RunPanel\\bin\\runpanel.cmd");
    const unix = cli.installPaths({ platform: "linux", env: {}, home: "/home/m" });
    r.check("install elsewhere: ~/.local/share/runpanel and ~/.local/bin/runpanel", unix.file === "/home/m/.local/share/runpanel/runpanel.mjs" && unix.launcher === "/home/m/.local/bin/runpanel");
    const sh = cli.launcherText("linux", "/opt/node's/bin/node", "/home/m/.local/share/runpanel/runpanel.mjs");
    r.check("the launcher runs the installing runtime, quoted", sh.startsWith("#!/bin/sh\n") && sh.includes(`exec '/opt/node'\\''s/bin/node' '/home/m/.local/share/runpanel/runpanel.mjs' "$@"`), sh);
    r.check("and a .cmd on Windows", cli.launcherText("win32", "C:\\Program Files\\nodejs\\node.exe", "C:\\L\\RunPanel\\runpanel.mjs") === '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\L\\RunPanel\\runpanel.mjs" %*\r\n');
    r.check("PATH entries compared as each system does", cli.pathHas("C:\\a;C:\\L\\RunPanel\\BIN\\", "C:\\L\\RunPanel\\bin", "win32") && !cli.pathHas("/usr/bin:/home/m/.local/BIN", "/home/m/.local/bin", "linux"));
  }

  // --- the configuration file ---------------------------------------------------------------------------
  {
    const dir = mkdtempSync(join(tmpdir(), "runpanel-cli-unit-"));
    try {
      const file = join(dir, "sub", "config.json");
      r.check("no file is an empty configuration", same(cli.readConfig(file), { version: 1, current: null, panels: {} }));
      cli.writeConfig(file, { version: 1, current: "casa", panels: { casa: { url: "https://p.it", token: "rpk_abcdefgh1234", hint: "1234", account: "m@e.it", access: "full" } } });
      const back = cli.readConfig(file);
      r.check("written whole and read back", back.current === "casa" && back.panels.casa.token === "rpk_abcdefgh1234");
      writeFileSync(file, "{ not json");
      let broken = null;
      try {
        cli.readConfig(file);
      } catch (error) {
        broken = error;
      }
      r.check("a broken file says what to do", /JSON valido/.test(broken?.message ?? ""));
      writeFileSync(file, JSON.stringify({ current: "gone", panels: { a: { url: "https://p.it" }, b: { url: "https://q.it", token: "rpk_x" } } }));
      const cleaned = cli.readConfig(file);
      r.check("entries without a token are dropped, a missing current is none", !cleaned.panels.a && cleaned.panels.b?.hint === "pk_x" && cleaned.current === null);

      const config = () => ({ version: 1, current: null, panels: { casa: { url: "https://p.it", token: "rpk_t", hint: "t", account: null, access: null } } });
      r.check("RUNPANEL_URL and RUNPANEL_TOKEN replace the file", cli.selectPanel(config, { RUNPANEL_URL: "https://ci.it/", RUNPANEL_TOKEN: "rpk_ci" }, null).fromEnv === true);
      r.check("--panel still wins over them", cli.selectPanel(config, { RUNPANEL_URL: "https://ci.it", RUNPANEL_TOKEN: "rpk_ci" }, "casa").url === "https://p.it");
      r.check("the only panel saved is the one in use", cli.selectPanel(config, {}, null).name === "casa");
      let half = null;
      try {
        cli.selectPanel(config, { RUNPANEL_TOKEN: "rpk_ci" }, null);
      } catch (error) {
        half = error;
      }
      r.check("one variable without the other is an error", /RUNPANEL_URL e RUNPANEL_TOKEN/.test(half?.message ?? ""));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    r.check("an address is kept as its origin, https by default", cli.normalizePanelUrl("pannello.it/mcp") === "https://pannello.it" && cli.normalizePanelUrl("http://10.0.0.2:3000/") === "http://10.0.0.2:3000");
    let creds = null;
    try {
      cli.normalizePanelUrl("https://u:p@pannello.it");
    } catch (error) {
      creds = error;
    }
    r.check("never with a password in it", creds?.exitCode === 2);
    r.check("private addresses", ["localhost", "10.1.2.3", "192.168.1.9", "172.20.0.1", "100.100.1.1", "nas.local", "[::1]", "fd00::1"].every(cli.isPrivateHost) && !cli.isPrivateHost("pannello.esempio.it") && !cli.isPrivateHost("8.8.8.8"));
    r.check("a token is shown by its last four characters only", cli.maskToken("rpk_SECRETSECRETabcd") === "rpk_…abcd");
    const err401 = cli.apiErrorText({ status: 401, headers: new Headers(), body: { error: "Token non valido" } }, { url: "https://p.it", fromEnv: false });
    r.check("a refused token says how to fix it", err401.startsWith("Token non valido: il token non vale più") && err401.includes("runpanel login https://p.it"), err401);
    r.check("other errors pass as they arrive", cli.apiErrorText({ status: 403, headers: new Headers(), body: { error: "Questo token è in sola lettura" } }, { url: "x" }) === "Questo token è in sola lettura");
  }

  // --- the live stream ----------------------------------------------------------------------------------
  {
    const events = [];
    const parser = cli.createSseParser((data) => events.push(data));
    parser.push('data: {"type":"ready"}\n\n: keepalive\n\ndata: {"type":"deploy:log","li');
    parser.push('ne":"a"}\r\n\r\ndata: one\ndata: two\n');
    parser.push("\n");
    r.check("events cut anywhere come out whole", same(events, ['{"type":"ready"}', '{"type":"deploy:log","line":"a"}', "one\ntwo"]), JSON.stringify(events));
    r.check("keepalives are not events", !events.some((e) => e.includes("keepalive")));
  }

  // --- following a deploy -------------------------------------------------------------------------------
  {
    const steps = (follower, events) => events.flatMap((e) => follower.handle(e));
    const started = cli.createDeployFollower({ deploymentId: "d2", known: ["d1"] });
    const seen = steps(started, [
      { type: "deploy:log", deploymentId: "d1", line: "old" },
      { type: "deploy:status", deploymentId: "d2", status: "building" },
      { type: "deploy:log", deploymentId: "d2", line: "npm ci" },
      { type: "deploy:status", deploymentId: "d2", status: "running" },
      { type: "deploy:log", deploymentId: "d2", line: "after" },
    ]);
    r.check("a started deploy: its lines, then success", same(seen, [{ kind: "line", text: "npm ci" }, { kind: "done", ok: true, status: "running", message: null }]), JSON.stringify(seen));

    const queued = cli.createDeployFollower({ deploymentId: null, known: ["d1"] });
    const q = steps(queued, [
      { type: "deploy:log", deploymentId: "d1", line: "the deploy in progress" },
      { type: "deploy:status", deploymentId: "w1", status: "waiting" },
      { type: "deploy:status", deploymentId: "d1", status: "running" },
      { type: "deploy:status", deploymentId: "d3", status: "building" },
      { type: "deploy:status", deploymentId: "w1", status: "building" },
      { type: "deploy:log", deploymentId: "d3", line: "mine" },
      { type: "deploy:status", deploymentId: "d3", status: "failed", message: "boom" },
    ]);
    r.check(
      "queued: the first deploy that starts after the request, not a push waiting for its CI",
      queued.target === "d3" && same(q, [{ kind: "started", deploymentId: "d3" }, { kind: "line", text: "mine" }, { kind: "done", ok: false, status: "failed", message: "boom" }]),
      JSON.stringify(q)
    );

    const ci = cli.createDeployFollower({ deploymentId: "c1" });
    const c = steps(ci, [
      { type: "deploy:status", deploymentId: "c1", status: "waiting" },
      { type: "deploy:status", deploymentId: "c1", status: "waiting" },
      { type: "deploy:status", deploymentId: "c1", status: "pending" },
      { type: "deploy:status", deploymentId: "c1", status: "superseded" },
    ]);
    r.check("waiting for the CI: said once, then it resumes", same(c.map((s) => s.kind), ["waiting", "resumed", "done"]) && c[2].ok === true, JSON.stringify(c));
    const red = cli.createDeployFollower({ deploymentId: "c2" });
    const skipped = steps(red, [{ type: "deploy:status", deploymentId: "c2", status: "skipped", message: "CI rossa: test" }]);
    r.check("skipped ends it, with the reason", skipped[0]?.ok === false && skipped[0]?.status === "skipped" && skipped[0]?.message === "CI rossa: test");
    r.check("nothing after the end", red.handle({ type: "deploy:status", deploymentId: "c2", status: "running" }).length === 0);

    const rows = [
      { id: "new2", status: "pending" },
      { id: "push", status: "waiting" },
      { id: "new1", status: "building" },
      { id: "old", status: "running" },
    ];
    r.check("polling finds the queued deploy: the oldest new one that is a deploy", cli.pickQueuedDeploy(rows, new Set(["old"]))?.id === "new1");
    r.check("and none while it has not started", cli.pickQueuedDeploy([{ id: "push", status: "waiting" }, { id: "old", status: "running" }], new Set(["old"])) === null);
  }

  // --- lines already printed --------------------------------------------------------------------------------
  {
    r.check("new lines after the overlap", same(cli.unseenLines(["a", "b", "c"], ["b", "c", "d", "e"]), { lines: ["d", "e"], gap: false }));
    r.check("nothing new", same(cli.unseenLines(["a", "b", "c"], ["a", "b", "c"]), { lines: [], gap: false }));
    r.check("the disk behind the stream is not printed twice", same(cli.unseenLines(["a", "b", "c", "d"], ["a", "b"]), { lines: [], gap: false }));
    r.check("too far ahead: everything, marked as a gap", same(cli.unseenLines(["a", "b"], ["x", "y"]), { lines: ["x", "y"], gap: true }));
    r.check("nothing printed yet: everything", same(cli.unseenLines([], ["x"]), { lines: ["x"], gap: false }));
    r.check("overlap counts the longest match", cli.overlapCount(["x", "a", "a"], ["a", "a", "b"]) === 2);
  }

  // --- what env push sends ---------------------------------------------------------------------------------
  {
    const current = [
      { key: "A", value: "1" },
      { key: "B", value: "2" },
      { key: "C", value: "${{ db.main.url }}" },
    ];
    const file = [
      { key: "B", value: "20" },
      { key: "C", value: "${{ db.main.url }}" },
      { key: "D", value: "4" },
    ];
    const merged = cli.envDiff(current, file, { prune: false });
    r.check("without --prune what the file lacks stays", same(merged.vars, [{ key: "A", value: "1" }, { key: "B", value: "20" }, { key: "C", value: "${{ db.main.url }}" }, { key: "D", value: "4" }]), JSON.stringify(merged.vars));
    r.check("names added, changed and kept, never values", same([merged.added, merged.changed, merged.removed, merged.kept], [["D"], ["B"], [], ["A"]]));
    const pruned = cli.envDiff(current, file, { prune: true });
    r.check("with --prune it goes", same(pruned.removed, ["A"]) && !pruned.vars.some((v) => v.key === "A"));
    r.check("the same list is no change", (() => {
      const d = cli.envDiff(current, current, { prune: true });
      return d.added.length + d.changed.length + d.removed.length === 0;
    })());
  }

  // --- .env files: the panel's parser, and a file read back exactly ------------------------------------------
  {
    const corpus = [
      "A=1\nB=two",
      "# c\n\n  # indented\nA=1\n",
      "export TOKEN=abc",
      "NAME = valore",
      "A=1\r\nB=2\r\n",
      "\uFEFFA=1",
      "A=1 # note",
      "COLOR=#ff0000\nU=a#b",
      'MSG="ciao # mondo"',
      'S="a\\nb\\t\\"c\\""',
      "S='a\nb'",
      'EMPTY=\nQ=""',
      'KEY="-----BEGIN-----\nabc\n-----END-----"\nNEXT=1',
      "JUST_A_WORD\n1BAD=x\n=x\nOK=1\nOPEN=\"never closed",
      'A="x" y',
      "A=1\nB=2\nA=3",
      "# Stripe\n# the key\nSTRIPE_KEY=\n\nPORT=3000 # where\n# DEBUG=x\nSMTP_URL=",
      "B=`tick ' \" quote`",
      `LONG=${"x".repeat(70_000)}`,
    ];
    const differ = corpus.filter((text) => JSON.stringify(cli.parseDotenv(text)) !== JSON.stringify(panelParser.parseDotenv(text)));
    r.check("the copy reads every file as the panel's own parser does", differ.length === 0, differ.map((t) => JSON.stringify(t.slice(0, 40))).join(" | "));

    const values = [
      "",
      "plain-value_1.2",
      "postgres://u:p@h:5432/db?sslmode=require&x=1",
      "with spaces",
      "  edges  ",
      "#notacomment",
      "a # b",
      "$HOME and ${VAR}",
      "${{ shared.smtp.HOST }}",
      "it's",
      'say "hi"',
      "it's \"both\" \\ and \\n literal",
      "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----",
      "crlf\r\ninside",
      "tab\there",
      "`backtick`",
      "'quoted'",
      "ünïcødé ✓",
      "trailing\\",
    ];
    const lost = values.filter((value) => {
      const parsed = cli.parseDotenv(`K=${cli.envValueText(value)}\nNEXT=1`);
      return parsed.invalid.length > 0 || parsed.vars[0]?.value !== value || parsed.vars[1]?.key !== "NEXT";
    });
    r.check("every value written to a .env reads back the same", lost.length === 0, lost.map((v) => JSON.stringify(v)).join(", "));
    r.check("plain values stay bare, the others quoted", cli.envValueText("abc") === "abc" && cli.envValueText("a b") === "'a b'" && cli.envValueText("it's") === '"it\'s"');

    const vars = values.map((value, i) => ({ key: `K${i}`, value }));
    const text = cli.envFileText(vars, { project: { id: "p1", name: "Negozio" }, member: null, panelUrl: "https://p.it", revision: '"rev-1"', resolved: false, now: new Date("2026-12-02T10:00:00Z") });
    r.check("a pulled file reads back as the list it came from", same(cli.parseDotenv(text).vars, vars));
    const marks = cli.envFileMarks(text);
    r.check("and remembers the revision and the project", marks.revision === '"rev-1"' && marks.project === "p1" && marks.resolved === false, JSON.stringify(marks));
    r.check("a push takes the new revision in", cli.envFileMarks(cli.withRevision(text, '"rev-2"')).revision === '"rev-2"' && same(cli.parseDotenv(cli.withRevision(text, '"rev-2"')).vars, vars));
    const resolved = cli.envFileText(vars.slice(0, 2), { project: { id: "p1", name: "Negozio" }, member: null, panelUrl: "https://p.it", revision: null, resolved: true });
    r.check("resolved values are marked so a push refuses them", cli.envFileMarks(resolved).resolved === true && cli.envFileMarks(resolved).revision === null);
  }

  // --- the version -----------------------------------------------------------------------------------------
  {
    const own = { protocol: 1, build: "b1" };
    r.check("under the panel's minimum: an error", Boolean(cli.versionVerdict(own, { protocol: 2, minProtocol: 2, build: "b2" }, {}).error));
    const first = cli.versionVerdict(own, { protocol: 1, minProtocol: 1, build: "b2" }, {});
    r.check("another build: a warning, remembered", first.warn === "Il pannello è stato aggiornato: runpanel upgrade" && first.warnedFor === "b2");
    r.check("once", !cli.versionVerdict(own, { protocol: 1, minProtocol: 1, build: "b2" }, { warnedFor: "b2" }).warn);
    r.check("the same build says nothing", same(cli.versionVerdict(own, { protocol: 1, minProtocol: 1, build: "b1" }, {}), {}));
    r.check("a copy from the repository never warns about builds", same(cli.versionVerdict({ protocol: 1, build: "dev" }, { protocol: 1, minProtocol: 1, build: "b9" }, {}), {}));
    r.check("a panel older than the copy: a warning", Boolean(cli.versionVerdict({ protocol: 2, build: "b1" }, { protocol: 1, minProtocol: 1, build: "b1" }, {}).warn));
  }

  // --- the contract with the panel ---------------------------------------------------------------------------------
  {
    r.check("the file speaks the panel's protocol", cli.PROTOCOL === protocol.CLI_PROTOCOL && protocol.CLI_MIN_PROTOCOL <= protocol.CLI_PROTOCOL);
    const source = readFileSync(join(repoRoot, "cli", "runpanel.mjs"), "utf8");
    r.check("the repository's file is the dev build", cli.BUILD === "dev");
    const stamped = protocol.stampBuild(source, "AbC-123_x");
    r.check("the panel writes its build into the build line only", stamped.includes('export const BUILD = "AbC-123_x"; // runpanel:build') && stamped.replace('"AbC-123_x"', '"dev"') === source);
    // The checkout may have either: Windows with core.autocrlf writes CRLF.
    const lf = source.replace(/\r\n/g, "\n");
    r.check(
      "with Unix and with Windows line endings",
      protocol.stampBuild(lf, "z").includes('export const BUILD = "z"; // runpanel:build\n') &&
        protocol.stampBuild(lf.replace(/\n/g, "\r\n"), "z").includes('export const BUILD = "z"; // runpanel:build\r\n')
    );
    let unstamped = null;
    try {
      protocol.stampBuild("export const BUILD = 1;", "x");
    } catch (error) {
      unstamped = error;
    }
    r.check("a file without the line is refused, not served", unstamped instanceof Error);
    const dir = mkdtempSync(join(tmpdir(), "runpanel-cli-stamp-"));
    try {
      const file = join(dir, "runpanel.mjs");
      writeFileSync(file, stamped);
      const loaded = await import(pathToFileURL(file).href);
      r.check("the stamped file still loads, with its build", loaded.BUILD === "AbC-123_x" && loaded.PROTOCOL === cli.PROTOCOL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // --- the ETag of a project's variables, and the token's header -----------------------------------------------------
  {
    const rows = [
      { key: "B", value: "cipher-b" },
      { key: "A", value: "cipher-a" },
    ];
    const byRows = revision.envRevision(null, rows);
    r.check("a list without history: a digest of names and ciphertexts, in any order", byRows === revision.envRevision(null, [...rows].reverse()) && byRows !== revision.envRevision(null, [{ key: "A", value: "cipher-a2" }, rows[0]]));
    r.check("with history: the newest version, whatever the rows", revision.envRevision({ id: "v1" }, rows) === revision.envRevision({ id: "v1" }, []) && revision.envRevision({ id: "v1" }, rows) !== revision.envRevision({ id: "v2" }, rows));
    r.check("opaque: no value, no id in it", !/cipher|v1/.test(revision.envRevision({ id: "v1" }, rows) + byRows));
    r.check("an ETag is a strong tag", revision.formatEtag("abc") === '"abc"');
    r.check("If-Match: absent, any, or the strong tags", revision.parseIfMatch(null) === null && revision.parseIfMatch(" * ") === "*" && same(revision.parseIfMatch('"a", W/"b", "c"'), ["a", "c"]));
    r.check("a weak tag never matches", !revision.ifMatchAllows(revision.parseIfMatch('W/"a"'), "a") && revision.ifMatchAllows(revision.parseIfMatch('"a"'), "a") && revision.ifMatchAllows("*", "zzz"));
    const header = via.viaTokenHeaders("Portatile «di Anna» (anna@esempio.it)");
    r.check("the token's name travels as ASCII and reads back", /^[\x20-\x7e]+$/.test(header[via.HDR_VIA_TOKEN]) && via.readViaToken(header[via.HDR_VIA_TOKEN]) === "Portatile «di Anna» (anna@esempio.it)");
    r.check("no name, no header; a broken one, no label", same(via.viaTokenHeaders(null), {}) && via.readViaToken("%E0%A4%A") === null);
  }

  return r.result();
}
