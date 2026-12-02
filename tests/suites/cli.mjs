import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { whichSync } from "../../services/toolchain.ts";

/**
 * `runpanel` against a real panel, run as a process the way a person or a CI
 * job runs it: RUNPANEL_URL and RUNPANEL_TOKEN, or a configuration written by
 * `login`, in a home of its own.
 *
 * Login with the token on stdin and the file it writes; projects, status and
 * the version; env pull then env push leaving the variables as they were, a
 * change pushed and its revision kept in the file, a change made on the panel
 * in between answered 412 with nothing written; no file for whoever cannot
 * read the values; a read-only token refused a deploy; the file served with
 * the build; a deploy followed until it fails, with the panel's explanation;
 * the values read with a token in the activity log; logout revoking the token.
 * With Bun as well when it is installed. A deploy that succeeds needs Docker
 * or PM2 and is not run here.
 */
export const meta = { name: "cli", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`;
const tail = (result) => `exit ${result.code}; ${(result.stderr || result.stdout).trim().split("\n").slice(-4).join(" | ")}`;

const VALUES = [
  { key: "API_URL", value: "https://api.esempio.it/v1?x=1&y=2" },
  { key: "GREETING", value: "ciao mondo # non un commento" },
  { key: "MULTI", value: "-----BEGIN KEY-----\nabc\n-----END KEY-----" },
  { key: "QUOTES", value: `it's "quoted" \\ here` },
  // `$${{` is how a value writes `${{` without being a reference.
  { key: "DOLLAR", value: "$HOME e $${{ letterale }}" },
  { key: "EMPTY", value: "" },
];

export async function run({ base, repoRoot }) {
  const r = createReporter("cli");
  const cliFile = join(repoRoot, "cli", "runpanel.mjs");
  const { parseDotenv } = await import(pathToFileURL(cliFile).href);
  const home = mkdtempSync(join(tmpdir(), "runpanel-cli-home-"));
  const work = mkdtempSync(join(tmpdir(), "runpanel-cli-work-"));

  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^RUNPANEL_(URL|TOKEN|CONFIG)$/.test(key)));
  const homeEnv = {
    ...clean,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    NO_COLOR: "1",
  };

  /** One run of the command line, as a process; the token never in its arguments. */
  const cli = (args, { env = {}, input = null, runtime = process.execPath, file = cliFile } = {}) =>
    new Promise((resolve) => {
      const child = spawn(runtime, [file, ...args], { cwd: work, env: { ...homeEnv, ...env }, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill(), 120_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(input ?? undefined);
    });

  try {
    const owner = client(base);
    await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "cli-owner-pw-1" }));
    await owner.call("/api/api-tokens", json("PATCH", { enabled: true }));
    let res = await owner.call("/api/api-tokens", json("POST", { name: "Portatile", access: "full", expiresInDays: 30 }));
    const full = res.body?.token;
    res = await owner.call("/api/api-tokens", json("POST", { name: "Sola lettura", access: "read", expiresInDays: null }));
    const read = res.body?.token;
    r.check("tokens to work with", typeof full === "string" && typeof read === "string", show(res));
    const asCi = (token) => ({ RUNPANEL_URL: base, RUNPANEL_TOKEN: token });

    res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
    const projectId = res.body?.id;
    const env = `/api/projects/${projectId}/env`;
    res = await owner.call(env, json("PUT", { vars: VALUES }));
    const panelValues = async () => (await owner.call(`${env}?reveal=true`)).body?.map((v) => ({ key: v.key, value: v.value })) ?? [];
    r.check("a project with tricky variables", res.status === 200 && (await panelValues()).length === VALUES.length, show(res));

    // --- version, login, listings ------------------------------------------------------------
    let out = await cli(["--version"]);
    r.check("--version", out.code === 0 && /protocollo 1/.test(out.stdout), tail(out));

    const config = join(home, "cfg", "config.json");
    out = await cli(["login", base, "--name", "prova", "--token-stdin"], { env: { RUNPANEL_CONFIG: config }, input: `${full}\n` });
    r.check("login --token-stdin saves the token", out.code === 0 && /Token salvato per .*owner@runpanel\.test, controllo completo/.test(out.stderr), tail(out));
    r.check("the token is never printed", !out.stdout.includes(full) && !out.stderr.includes(full));
    const saved = existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : null;
    r.check("in the configuration file, for that panel", saved?.current === "prova" && saved?.panels?.prova?.token === full && saved.panels.prova.url === base, JSON.stringify(saved)?.slice(0, 200));
    if (process.platform !== "win32") {
      r.check("readable by its user only", (statSync(config).mode & 0o777) === 0o600, (statSync(config).mode & 0o777).toString(8));
    }
    out = await cli(["login", base, "--token-stdin"], { env: { RUNPANEL_CONFIG: join(home, "x.json") }, input: "rpk_not-a-real-token\n" });
    r.check("a token the panel refuses is not saved", out.code === 1 && /non accetta il token/.test(out.stderr) && !existsSync(join(home, "x.json")), tail(out));

    out = await cli(["projects", "--json"], { env: { RUNPANEL_CONFIG: config } });
    let listed = null;
    try {
      listed = JSON.parse(out.stdout);
    } catch {
      listed = null;
    }
    r.check("projects --json is the API's answer", out.code === 0 && Array.isArray(listed) && listed.some((p) => p.id === projectId), tail(out));
    out = await cli(["projects"], { env: asCi(full) });
    r.check("projects as a table, with RUNPANEL_URL and RUNPANEL_TOKEN", out.code === 0 && /NOME\s+STATO\s+INDIRIZZO\s+ULTIMO DEPLOY/.test(out.stdout) && out.stdout.includes("Negozio"), tail(out));
    out = await cli(["status"], { env: asCi(full) });
    r.check("status of the server", out.code === 0 && /Questo server/.test(out.stdout), tail(out));
    out = await cli(["status", "negozio"], { env: asCi(full) });
    r.check("status of a project, found by its slug", out.code === 0 && /Negozio/.test(out.stdout) && /Ultimo deploy\s+mai/.test(out.stdout), tail(out));
    out = await cli(["status", "nessuno"], { env: asCi(full) });
    r.check("an unknown project", out.code === 1 && /Progetto non trovato: nessuno/.test(out.stderr), tail(out));
    out = await cli(["open", "Negozio"], { env: asCi(full) });
    r.check("open prints the project's page (no browser without a terminal)", out.code === 0 && out.stdout.trim() === `${base}/projects/${projectId}`, tail(out));

    // --- the file the panel serves -------------------------------------------------------------------
    const info = (await owner.call("/api/cli")).body;
    const served = await fetch(`${base}/cli/runpanel.mjs`);
    const text = await served.text();
    r.check(
      "/cli/runpanel.mjs is public, a script, with the build written in",
      served.status === 200 && /javascript/.test(served.headers.get("content-type") ?? "") && text.includes(`export const BUILD = ${JSON.stringify(info?.build)}; // runpanel:build`),
      `${served.status} ${info?.build}`
    );
    r.check("without a cookie, and never the version", !served.headers.get("set-cookie") && !text.includes(String(info?.label)));
    r.check("its fingerprint is the one the page shows", createHash("sha256").update(text).digest("hex") === info?.file?.sha256);
    r.check("/api/cli says the protocol and who is asking", info?.protocol === 1 && info?.minProtocol === 1 && info?.user?.email === "owner@runpanel.test" && info?.token === null, JSON.stringify(info));

    // --- env pull and env push -------------------------------------------------------------------
    const file = join(work, ".env");
    out = await cli(["env", "pull", "Negozio"], { env: { RUNPANEL_CONFIG: config } });
    r.check("env pull writes .env", out.code === 0 && existsSync(file) && /Scritte 6 variabili/.test(out.stderr), tail(out));
    const pulled = existsSync(file) ? readFileSync(file, "utf8") : "";
    r.check("with the values as they are stored", JSON.stringify(parseDotenv(pulled).vars) === JSON.stringify(await panelValues()), pulled.slice(0, 300));
    if (process.platform !== "win32") r.check("readable by its user only", (statSync(file).mode & 0o777) === 0o600);
    const historyBefore = (await owner.call(`${env}/history`)).body?.versions?.length ?? 0;
    out = await cli(["env", "push", "Negozio", "--yes"], { env: { RUNPANEL_CONFIG: config } });
    r.check("pull then push: nothing to change", out.code === 0 && /Niente da cambiare/.test(out.stderr), tail(out));
    r.check("the variables are as they were, with no new version", JSON.stringify(await panelValues()) === JSON.stringify(VALUES.slice().sort((a, b) => a.key.localeCompare(b.key))) && ((await owner.call(`${env}/history`)).body?.versions?.length ?? 0) === historyBefore);

    writeFileSync(file, pulled.replace("GREETING='ciao mondo # non un commento'", "GREETING=buongiorno") + "NUOVA='a b'\n");
    out = await cli(["env", "push", "Negozio", "--dry-run"], { env: { RUNPANEL_CONFIG: config } });
    r.check("--dry-run lists names, never values, and saves nothing", out.code === 0 && /\+ NUOVA/.test(out.stderr) && /~ GREETING/.test(out.stderr) && !out.stderr.includes("buongiorno") && !(await panelValues()).some((v) => v.key === "NUOVA"), tail(out));
    out = await cli(["env", "push", "Negozio"], { env: { RUNPANEL_CONFIG: config } });
    r.check("without a terminal it wants --yes", out.code === 2 && /--yes/.test(out.stderr), tail(out));
    out = await cli(["env", "push", "Negozio", "--yes"], { env: { RUNPANEL_CONFIG: config } });
    const afterPush = await panelValues();
    r.check("a push saves the change and keeps the rest", out.code === 0 && afterPush.find((v) => v.key === "GREETING")?.value === "buongiorno" && afterPush.find((v) => v.key === "NUOVA")?.value === "a b" && afterPush.length === VALUES.length + 1, tail(out));
    out = await cli(["env", "push", "Negozio", "--yes"], { env: { RUNPANEL_CONFIG: config } });
    r.check("the file took the new revision: pushing it again is no conflict", out.code === 0 && /Niente da cambiare/.test(out.stderr), tail(out));

    await owner.call(env, json("PUT", { vars: [...afterPush, { key: "DAL_PANNELLO", value: "1" }] }));
    writeFileSync(file, readFileSync(file, "utf8").replace("GREETING=buongiorno", "GREETING=buonasera"));
    out = await cli(["env", "push", "Negozio", "--yes"], { env: { RUNPANEL_CONFIG: config } });
    const afterConflict = await panelValues();
    r.check("a change on the panel since the pull: refused", out.code === 1 && /Le variabili sono cambiate sul pannello dopo il pull: rifai runpanel env pull/.test(out.stderr), tail(out));
    r.check("and nothing written", afterConflict.find((v) => v.key === "GREETING")?.value === "buongiorno" && afterConflict.some((v) => v.key === "DAL_PANNELLO"));

    // The same over HTTP: a stale If-Match is a 412 even when the client did not notice.
    const read1 = await fetch(`${base}${env}?reveal=true`, { headers: { authorization: `Bearer ${full}` } });
    const etag = read1.headers.get("etag");
    r.check("GET says the revision and that the values are in clear", /^"[A-Za-z0-9_-]+"$/.test(etag ?? "") && read1.headers.get("x-runpanel-revealed") === "1", `${etag}`);
    await owner.call(env, json("PUT", { vars: [...afterConflict, { key: "ANCORA", value: "2" }] }));
    const stale = await fetch(`${base}${env}`, { method: "PUT", headers: { authorization: `Bearer ${full}`, "content-type": "application/json", "if-match": etag }, body: JSON.stringify({ vars: [] }) });
    r.check("PUT with a stale If-Match: 412, code env_changed", stale.status === 412 && (await stale.json()).code === "env_changed", String(stale.status));
    r.check("and the list untouched", (await panelValues()).some((v) => v.key === "ANCORA"));
    const fresh = await fetch(`${base}${env}`, { headers: { authorization: `Bearer ${full}` } });
    const freshTag = fresh.headers.get("etag");
    const revealedTag = (await fetch(`${base}${env}?reveal=true`, { headers: { authorization: `Bearer ${full}` } })).headers.get("etag");
    r.check("a masked read has the same revision as a revealed one, a new one after a change", fresh.headers.get("x-runpanel-revealed") === "0" && freshTag === revealedTag && freshTag !== etag);
    const current = await panelValues();
    const ok = await fetch(`${base}${env}`, { method: "PUT", headers: { authorization: `Bearer ${full}`, "content-type": "application/json", "if-match": freshTag }, body: JSON.stringify({ vars: current }) });
    r.check("PUT with the current revision saves, and answers the new one", ok.status === 200 && /^"/.test(ok.headers.get("etag") ?? ""), String(ok.status));
    const plain = await owner.call(env, json("PUT", { vars: current }));
    r.check("without If-Match, as always", plain.status === 200 && plain.body?.success === true);

    // --- resolved values --------------------------------------------------------------------------
    const resolvedFile = join(work, "app.env");
    out = await cli(["env", "pull", "Negozio", resolvedFile, "--resolved"], { env: { RUNPANEL_CONFIG: config } });
    const resolvedText = existsSync(resolvedFile) ? readFileSync(resolvedFile, "utf8") : "";
    r.check("env pull --resolved writes what the app receives", out.code === 0 && /runpanel-resolved/.test(resolvedText) && parseDotenv(resolvedText).vars.some((v) => v.key === "NODE_ENV"), tail(out));
    out = await cli(["env", "push", "Negozio", resolvedFile, "--yes"], { env: { RUNPANEL_CONFIG: config } });
    r.check("and env push refuses such a file", out.code === 1 && /valori risolti/.test(out.stderr), tail(out));

    // --- the activity log ---------------------------------------------------------------------------------
    const reveals = async () => (await owner.call("/api/audit?action=project.env.reveal&limit=100")).body?.entries ?? [];
    const log = await reveals();
    r.check("values read with a token are in the activity log", log.length >= 3 && log.every((e) => e.scopeId === projectId && /Portatile \(owner@runpanel\.test\)/.test(e.detail ?? "")), JSON.stringify(log.slice(0, 2)));
    r.check("never a value in it", !JSON.stringify(log).includes("buongiorno") && !JSON.stringify(log).includes("api.esempio.it"));
    await owner.call(`${env}?reveal=true`);
    r.check("a browser reading them is not", (await reveals()).length === log.length);
    const rpc = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${full}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_project_env", arguments: { projectId, reveal: true } } }),
    });
    const answer = await rpc.json().catch(() => ({}));
    r.check(
      "get_project_env with reveal over MCP is recorded too",
      (answer.result?.content?.[0]?.text ?? "").startsWith("HTTP 200") && (await reveals()).length === log.length + 1,
      JSON.stringify(answer).slice(0, 200)
    );
    const merge = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${full}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "set_project_env", arguments: { projectId, set: { DA_MCP: "1" } } } }),
    });
    const merged = await merge.json().catch(() => ({}));
    r.check(
      "set_project_env reads the values only to merge, inside the panel: no reveal recorded",
      (merged.result?.content?.[0]?.text ?? "").startsWith("HTTP 200") && (await panelValues()).some((v) => v.key === "DA_MCP") && (await reveals()).length === log.length + 1,
      JSON.stringify(merged).slice(0, 200)
    );
    await fetch(`${base}${env}?reveal=true`, { headers: { authorization: `Bearer ${full}`, "x-runpanel-internal-read": "0".repeat(64) } });
    r.check("a client cannot pass its own read for one", (await reveals()).length === log.length + 2);

    // --- who may not ----------------------------------------------------------------------------------
    res = await owner.call("/api/users", json("POST", { email: "lettore@runpanel.test", hours: 1 }));
    const readerId = res.body?.user?.id;
    const reader = client(base);
    await reader.call("/api/auth/invite", json("POST", { token: res.body?.invitePath?.split("/").pop(), password: "cli-reader-pw-1" }));
    await reader.call("/api/auth/login", json("POST", { email: "lettore@runpanel.test", password: "cli-reader-pw-1" }));
    await owner.call(`/api/users/${readerId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
    res = await reader.call("/api/api-tokens", json("POST", { name: "Lettore", access: "full", expiresInDays: 30 }));
    const readerToken = res.body?.token;
    const readerFile = join(work, "lettore.env");
    out = await cli(["env", "pull", "Negozio", readerFile], { env: asCi(readerToken) });
    r.check("whoever cannot read the values gets no file", out.code === 1 && /Non puoi leggere i valori/.test(out.stderr) && !existsSync(readerFile), tail(out));

    out = await cli(["deploy", "Negozio"], { env: asCi(read) });
    r.check("a read-only token cannot deploy", out.code === 1 && /sola lettura/.test(out.stderr), tail(out));

    // --- a deploy followed to its end -------------------------------------------------------------------
    out = await cli(["deploy", "Negozio", "--wait"], { env: asCi(full) });
    r.check(
      "deploy --wait follows it and fails with the panel's explanation, exit 1",
      out.code === 1 && /Deploy di «Negozio» avviato/.test(out.stderr) && /✗ Deploy fallito: Manca il codice dell'app — /.test(out.stderr),
      tail(out)
    );
    r.check("printing the deploy's log as it went", /=== Deploy started ===/.test(out.stdout) && /No source on disk/.test(out.stdout), out.stdout.slice(0, 300));
    out = await cli(["logs", "Negozio", "--deploy"], { env: asCi(full) });
    r.check("logs --deploy shows the last deploy's log", out.code === 0 && /No source on disk/.test(out.stdout) && /Fallito/.test(out.stderr), tail(out));
    out = await cli(["logs", "Negozio", "-n", "20"], { env: asCi(full) });
    r.check("logs reads the app's saved output", out.code === 0, tail(out));
    const following = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cliFile, "logs", "Negozio", "-f", "--verbose"], { cwd: work, env: { ...homeEnv, ...asCi(full) } });
      let stderr = "";
      let exited = false;
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => {
        exited = true;
        resolve({ code, stderr, stayed: false });
      });
      setTimeout(() => {
        if (exited) return;
        child.kill();
        resolve({ code: null, stderr, stayed: true });
      }, 5_000);
    });
    r.check(
      "logs -f opens the live stream and stays on it",
      following.stayed && /stream, rpk_…/.test(following.stderr) && !following.stderr.includes("✗"),
      following.stderr.split("\n").slice(-3).join(" | ")
    );
    r.check("--verbose shows the token only by its end", following.stderr.includes(`rpk_…${full.slice(-4)}`) && !following.stderr.includes(full));

    // --- Bun -------------------------------------------------------------------------------------------
    const bun = whichSync("bun");
    if (bun) {
      out = await cli(["--version"], { runtime: bun });
      r.check("Bun: --version", out.code === 0 && /Bun /.test(out.stdout), tail(out));
      out = await cli(["projects", "--json"], { runtime: bun, env: { RUNPANEL_CONFIG: config } });
      r.check("Bun: projects --json", out.code === 0 && out.stdout.includes(projectId), tail(out));
      out = await cli(["deploy", "Negozio", "--wait"], { runtime: bun, env: asCi(full) });
      r.check("Bun: deploy --wait", out.code === 1 && /Manca il codice dell'app/.test(out.stderr), tail(out));
    } else {
      r.note("bun not on PATH: the Bun runs are skipped");
    }

    // --- install, a panel updated since, upgrade ---------------------------------------------------------
    // A copy from an older build of the panel: it warns once, `upgrade` puts the panel's in its place.
    const older = join(work, "scaricato", "runpanel.mjs");
    mkdirSync(join(work, "scaricato"));
    writeFileSync(older, readFileSync(cliFile, "utf8").replace('export const BUILD = "dev"; // runpanel:build', 'export const BUILD = "vecchia"; // runpanel:build'));
    out = await cli(["install"], { file: older });
    const installed =
      process.platform === "win32"
        ? { file: join(home, "AppData", "Local", "RunPanel", "runpanel.mjs"), launcher: join(home, "AppData", "Local", "RunPanel", "bin", "runpanel.cmd") }
        : { file: join(home, ".local", "share", "runpanel", "runpanel.mjs"), launcher: join(home, ".local", "bin", "runpanel") };
    r.check("install copies the file and writes the command", out.code === 0 && existsSync(installed.file) && existsSync(installed.launcher), tail(out));
    r.check("and, with no terminal to ask, only says how to put it on the PATH", /PATH/.test(out.stderr), tail(out));
    const launched = await new Promise((resolve) => {
      const child =
        process.platform === "win32"
          ? spawn("cmd.exe", ["/d", "/c", installed.launcher, "--version"], { env: homeEnv })
          : spawn(installed.launcher, ["--version"], { env: homeEnv });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.on("close", (code) => resolve({ code, text }));
    });
    r.check("the command runs the installed copy", launched.code === 0 && /runpanel build vecchia/.test(launched.text), `${launched.code} ${launched.text}`);

    const olderConfig = join(home, "vecchia.json");
    writeFileSync(olderConfig, JSON.stringify({ version: 1, current: "p", panels: { p: { url: base, token: full, hint: full.slice(-4), account: null, access: "full" } } }));
    out = await cli(["projects", "--json"], { file: installed.file, env: { RUNPANEL_CONFIG: olderConfig } });
    r.check("after an update of the panel a command says so", out.code === 0 && /Il pannello è stato aggiornato: runpanel upgrade/.test(out.stderr), tail(out));
    const remembered = JSON.parse(readFileSync(olderConfig, "utf8"));
    delete remembered.panels.p.checkedAt;
    writeFileSync(olderConfig, JSON.stringify(remembered));
    out = await cli(["projects", "--json"], { file: installed.file, env: { RUNPANEL_CONFIG: olderConfig } });
    r.check("once", out.code === 0 && !/aggiornato/.test(out.stderr), tail(out));
    out = await cli(["upgrade"], { file: installed.file, env: { RUNPANEL_CONFIG: olderConfig } });
    r.check("upgrade takes the panel's file, tried before it replaces anything", out.code === 0 && /runpanel aggiornato: build vecchia/.test(out.stderr), tail(out));
    r.check("which carries the panel's build", readFileSync(installed.file, "utf8").includes(`export const BUILD = ${JSON.stringify(info?.build)}; // runpanel:build`));
    out = await cli(["upgrade"], { file: installed.file, env: { RUNPANEL_CONFIG: olderConfig } });
    r.check("and a second upgrade has nothing to do", out.code === 0 && /già alla versione del pannello/.test(out.stderr), tail(out));

    // --- logout ---------------------------------------------------------------------------------------
    out = await cli(["logout"], { env: { RUNPANEL_CONFIG: config } });
    r.check("logout revokes the token", out.code === 0 && /Il token «Portatile» è revocato/.test(out.stderr), tail(out));
    r.check("which stops working", (await fetch(`${base}/api/projects`, { headers: { authorization: `Bearer ${full}` } })).status === 401);
    r.check("and leaves this computer", !JSON.stringify(JSON.parse(readFileSync(config, "utf8"))).includes(full));
    r.check("the read-only one still works", (await fetch(`${base}/api/projects`, { headers: { authorization: `Bearer ${read}` } })).status === 200);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
  return r.result();
}
