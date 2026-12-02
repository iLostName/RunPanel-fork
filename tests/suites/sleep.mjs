import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTs } from "../ts-modules.mjs";

/**
 * Apps that sleep, on a real server with no nginx, Docker or PM2: the
 * traffic suite's stand-in directory stands in for nginx, so the switch can
 * go on, and the app's status is written by hand where a deploy would.
 *
 * What must hold: migration 059 runs twice over the server's own store; the
 * switch is refused, with the reason, for a static site and for an app
 * without a name; the wake route answers a token nobody has with a bare 404
 * and never shows a name; "Addormenta ora" leaves the app `stopped` with
 * `asleepSince`, and a dry run of the autostart says it sleeps; a request to
 * an app asleep gets the waking page or "try again", and a wake that cannot
 * start backs off; a stop by hand is a real stop. On Postgres too when it is
 * configured.
 *
 * The wake that brings an app back for real, and the 307 an API gets once it
 * answers, is `sleep-native`, with PM2.
 */
let logsDir = null;

export const meta = {
  name: "sleep",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  env: () => {
    logsDir = mkdtempSync(join(tmpdir(), "runpanel-sleep-"));
    return { RUNPANEL_TEST_TRAFFIC_DIR: logsDir, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;
const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

/** A statement on the server's store, whichever driver it runs. */
async function storeHandle(dataDir) {
  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  if (existsSync(file)) {
    const { Kysely, SqliteDialect } = require("kysely");
    const sqlite = new (require("better-sqlite3"))(file);
    sqlite.pragma("busy_timeout = 5000");
    return { db: new Kysely({ dialect: new SqliteDialect({ database: sqlite }) }) };
  }
  const url = process.env.RUNPANEL_TEST_PG_URL;
  if (!url) return null;
  const { Kysely, PostgresDialect } = require("kysely");
  const { Pool } = require("pg");
  return { db: new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 2 }) }) }) };
}

/** The wake route as nginx calls it: no cookie, the token in its header. */
async function wake(base, token, { method = "GET", accept = BROWSER_ACCEPT, uri = "/ordini?id=12" } = {}) {
  const headers = { accept };
  if (token !== null) headers["x-runpanel-wake"] = token;
  if (uri !== null) headers["x-runpanel-uri"] = uri;
  const res = await fetch(`${base}/api/webhooks/wake`, { method, headers, redirect: "manual" });
  return { status: res.status, headers: res.headers, text: method === "HEAD" ? "" : await res.text() };
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("sleep");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "sleep-suite-pw" }));

  // --- migration 059, again, over the server's own store ------------------------------------
  const store = await storeHandle(dataDir);
  if (!store) {
    r.note("no handle on the store: the checks that read it are skipped");
    return r.result();
  }
  const m059 = await loadTs(repoRoot, "lib", "db", "migrations", "059-sleep.ts");
  let again = true;
  try {
    await m059.up(store.db);
  } catch (err) {
    again = false;
    r.note(String(err));
  }
  r.check("migration 059 runs twice over the server's store", again);

  // --- what keeps the switch off ---------------------------------------------------------------
  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body.id;
  await owner.call(`/api/projects/${projectId}`, json("PATCH", { port: 3456 }));
  const sleepApi = (init) => owner.call(`/api/projects/${projectId}/sleep`, init);

  res = await sleepApi();
  r.check("off by default, after 30 minutes", res.status === 200 && res.body.settings?.enabled === false && res.body.settings.idleMinutes === 30, show(res));
  r.check("it says why it cannot go on", res.body.blockers?.some((b) => b.code === "no-names") && res.body.blockers.some((b) => b.code === "traffic-off"), show(res));
  r.check("an app that never slept has nothing to tell", res.body.state?.asleep === false && res.body.state.failures === 0 && res.body.state.wakesToday === 0, show(res));

  res = await sleepApi(json("PUT", { enabled: true, idleMinutes: 30 }));
  r.check("no name: 409 with the reason", res.status === 409 && res.body.code === "no-names" && /indirizzo/.test(res.body.error), show(res));
  res = await sleepApi(json("PUT", { enabled: true, idleMinutes: 7 }));
  r.check("minutes the settings do not offer are a 400", res.status === 400, show(res));

  res = await owner.call("/api/projects", json("POST", { name: "Vetrina" }));
  const staticId = res.body.id;
  await owner.call(`/api/projects/${staticId}`, json("PATCH", { runtimeType: "static", port: 3457 }));
  res = await owner.call(`/api/projects/${staticId}/sleep`, json("PUT", { enabled: true, idleMinutes: 30 }));
  r.check("a static site: 409, it costs nothing", res.status === 409 && res.body.code === "static", show(res));

  // --- on, once it has a name and the statistics ---------------------------------------------------
  res = await owner.call("/api/domains", json("POST", { name: "esempio.it" }));
  const domainId = res.body.id;
  res = await owner.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId, subdomain: "negozio" }));
  r.check("a name to visit", res.status === 201, show(res));
  res = await sleepApi(json("PUT", { enabled: true, idleMinutes: 30 }));
  r.check("statistics off: 409 with the reason", res.status === 409 && res.body.code === "traffic-off", show(res));
  res = await owner.call("/api/domains/traffic", json("PUT", { enabled: true }));
  r.check("statistics on", res.status === 200 && res.body.settings?.enabled === true, show(res));
  res = await sleepApi(json("PUT", { enabled: true, idleMinutes: 15 }));
  r.check("now it goes on", res.status === 200 && res.body.settings?.enabled === true && res.body.settings.idleMinutes === 15 && res.body.blockers?.length === 0, show(res));
  const audit = await owner.call(`/api/audit?scope=project&scopeId=${projectId}`);
  r.check("the switch is in the activity log", JSON.stringify(audit.body).includes("project.sleep.settings"), show(audit));

  const row = await store.db.selectFrom("project_sleep").selectAll().where("project_id", "=", projectId).executeTakeFirst();
  const token = row?.wake_token ?? "";
  r.check("it has a wake token nginx can carry", /^[A-Za-z0-9_-]{22,64}$/.test(token), String(token));
  r.check("and the token never leaves the panel", !JSON.stringify((await sleepApi()).body).includes(token) && !JSON.stringify((await owner.call(`/api/projects/${projectId}`)).body).includes(token));

  res = await owner.call(`/api/projects/${projectId}/duplicate`, json("POST", { name: "Negozio copia" }));
  const copyId = res.body?.id;
  r.check("the project is duplicated", res.status === 201 && typeof copyId === "string", show(res));
  res = await owner.call(`/api/projects/${copyId}/sleep`);
  const copyRow = await store.db.selectFrom("project_sleep").select("project_id").where("project_id", "=", copyId ?? "").executeTakeFirst();
  r.check("a copy does not inherit the sleep, nor its token", res.status === 200 && res.body.settings?.enabled === false && !copyRow, show(res));
  await owner.call(`/api/projects/${copyId}`, { method: "DELETE" });

  // --- the wake route, as nginx calls it ---------------------------------------------------------------
  let woken = await wake(base, "x".repeat(32));
  r.check("a token nobody has: 404", woken.status === 404 && woken.text.trim() === "Not found", `${woken.status} ${woken.text.slice(0, 80)}`);
  woken = await wake(base, null);
  r.check("no token: the same 404", woken.status === 404 && woken.text.trim() === "Not found");
  woken = await wake(base, `${token}"; x`);
  r.check("a token that is not one: the same 404", woken.status === 404);
  woken = await wake(base, token);
  r.check("an app stopped by hand is not woken: nginx's 502, for the maintenance page", woken.status === 502 && !woken.text.includes("Negozio") && !woken.text.includes(projectId), `${woken.status} ${woken.text.slice(0, 120)}`);
  r.check("and no cookie is ever set", !woken.headers.get("set-cookie"));

  // --- "Addormenta ora" -----------------------------------------------------------------------------------
  res = await sleepApi(json("POST", { action: "sleep" }));
  r.check("a stopped app has nothing to put to sleep", res.status === 409, show(res));
  // What a deploy would leave: the app up.
  await store.db.updateTable("projects").set({ status: "running" }).where("id", "=", projectId).execute();
  res = await sleepApi(json("POST", { action: "sleep" }));
  r.check("Addormenta ora answers at once", res.status === 202, show(res));
  let project = null;
  for (let i = 0; i < 60; i++) {
    project = (await owner.call(`/api/projects/${projectId}`)).body;
    if (project?.status === "stopped") break;
    await sleep(500);
  }
  r.check("asleep: still `stopped` for every client, with asleepSince", project?.status === "stopped" && typeof project.asleepSince === "string" && !Number.isNaN(Date.parse(project.asleepSince)), JSON.stringify({ status: project?.status, asleepSince: project?.asleepSince }));
  res = await sleepApi();
  r.check("the sleep says so too", res.body.state?.asleep === true && res.body.state.asleepSince === project?.asleepSince && typeof res.body.state.lastSleepAt === "string", show(res));
  res = await owner.call("/api/projects");
  r.check("and the list", res.body.find?.((p) => p.id === projectId)?.asleepSince === project?.asleepSince, show(res));
  const after = await owner.call(`/api/audit?scope=project&scopeId=${projectId}`);
  r.check("a sleep by hand is in the activity log", JSON.stringify(after.body).includes("project.sleep.now"), show(after));
  res = await owner.call(`/api/projects/${projectId}/uptime`);
  r.check("the uptime check does not ask it, and says why", res.body.watch?.active === false && res.body.watch.skip === "asleep", show(res));

  // --- the autostart, dry ---------------------------------------------------------------------------------------
  res = await owner.call("/api/autostart", json("PUT", { entries: [{ kind: "project", id: projectId, autostart: true }] }));
  r.check("the app starts at boot", res.status === 200, show(res));
  res = await owner.call("/api/autostart/reconcile", json("POST", { dryRun: true }));
  const entry = res.body.entries?.find((e) => e.id === projectId);
  r.check("a dry run of the autostart says it sleeps", entry?.action === "skipped" && entry.detail === "Dormiente: si sveglia alla prima richiesta", show(res));

  // --- a request to the app asleep ------------------------------------------------------------------------------
  // There is no deploy to start it from: every wake here fails, as an app that cannot start would.
  woken = await wake(base, token, { accept: "application/json" });
  r.check("an API waits, then is told to try again", woken.status === 503 && woken.headers.get("retry-after") === "10" && woken.headers.get("x-runpanel-maintenance") === "1", `${woken.status} ${woken.headers.get("retry-after")}`);
  res = await sleepApi();
  r.check("a wake that failed is counted, with when it may try again", res.body.state?.failures === 1 && typeof res.body.state.nextWakeAt === "string" && /deploy/i.test(res.body.state.lastError ?? ""), show(res));
  r.check("the app is asleep again, not stopped by hand", res.body.state?.asleep === true, show(res));
  woken = await wake(base, token);
  r.check("within the backoff, nothing starts: nginx's 502, for the maintenance page", woken.status === 502, String(woken.status));

  await store.db.updateTable("project_sleep").set({ next_wake_at: null }).where("project_id", "=", projectId).execute();
  woken = await wake(base, token);
  r.check("a browser gets the waking page at once", woken.status === 503 && /svegliando/.test(woken.text), `${woken.status} ${woken.text.slice(0, 120)}`);
  r.check("never kept, retried in seconds, not indexed", woken.headers.get("cache-control") === "no-store" && woken.headers.get("retry-after") === "5" && /noindex/.test(woken.headers.get("x-robots-tag") ?? ""));
  r.check("with the header the page's own check waits on", woken.headers.get("x-runpanel-maintenance") === "1");
  r.check("and nothing about the project in it", !woken.text.includes("Negozio") && !woken.text.includes(projectId) && !woken.text.includes(token));
  const head = await wake(base, token, { method: "HEAD", accept: "*/*" });
  r.check("the page's own check, HEAD, is a page too", head.status === 503 && head.headers.get("x-runpanel-maintenance") === "1", String(head.status));
  await sleep(500);
  res = await sleepApi(json("POST", { action: "wake" }));
  r.check("Sveglia ora answers at once", res.status === 202 || res.status === 409, show(res));

  // --- a stop by hand is a real stop --------------------------------------------------------------------------------
  for (let i = 0; i < 40 && (await sleepApi()).body.state?.waking; i++) await sleep(500);
  res = await owner.call(`/api/projects/${projectId}/control`, json("POST", { action: "stop" }));
  r.check("stopped by hand", res.status === 200, show(res));
  project = (await owner.call(`/api/projects/${projectId}`)).body;
  r.check("a stop by hand clears the sleep", project?.status === "stopped" && project.asleepSince === null, JSON.stringify({ status: project?.status, asleepSince: project?.asleepSince }));
  const stored = await store.db.selectFrom("projects").select("asleep_since").where("id", "=", projectId).executeTakeFirst();
  r.check("in the store too", stored?.asleep_since === null, JSON.stringify(stored));
  woken = await wake(base, token);
  r.check("and nothing wakes it any more", woken.status === 502, String(woken.status));

  // --- off ------------------------------------------------------------------------------------------------------------
  res = await sleepApi(json("PUT", { enabled: false, idleMinutes: 15 }));
  r.check("turned off", res.status === 200 && res.body.settings?.enabled === false, show(res));
  woken = await wake(base, token);
  r.check("off and awake: the token is a 404 like any other", woken.status === 404, String(woken.status));

  // --- who may ---------------------------------------------------------------------------------------------------------
  res = await client(base).call(`/api/projects/${projectId}/sleep`);
  r.check("no session, nothing", res.status === 401, show(res));

  await store.db.destroy();
  rmSync(logsDir, { recursive: true, force: true });
  return r.result();
}
