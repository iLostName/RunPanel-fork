import { client, createReporter, sleep, waitForDeploy, SETUP_TOKEN } from "../harness.mjs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * An app that sleeps, woken for real: a small node app under a real PM2,
 * put to sleep by hand and woken by the route nginx calls.
 *
 * What must hold: asleep, the app's port no longer answers; a browser gets
 * the waking page at once while the app starts again; once it answers, the
 * sleep says how long the wake took and counts it; an API that asks while the
 * app sleeps waits for it and is sent back to the same address with a 307.
 *
 * Needs PM2, like `native-runtime`; nginx is stood in for by the traffic
 * suite's directory and by calling the wake route the way it would.
 */
let logsDir = null;

export const meta = {
  name: "sleep-native",
  needsDocker: false,
  needsPm2: true,
  drivers: ["sqlite"],
  env: () => {
    logsDir = mkdtempSync(join(tmpdir(), "runpanel-sleep-native-"));
    return { RUNPANEL_TEST_TRAFFIC_DIR: logsDir, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const PORT = 3317;
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`;

function writeApp(repo) {
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "sleep-suite-app", version: "1.0.0", private: true }, null, 2));
  writeFileSync(
    join(repo, "server.js"),
    `const http = require("http");
const port = Number(process.env.PORT) || 0;
http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ pid: process.pid, url: req.url }));
}).listen(port, "127.0.0.1");
`
  );
}

async function answers(path = "/healthz") {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function until(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(500);
  }
  return false;
}

export async function run({ base, dataDir }) {
  const r = createReporter("sleep-native");
  const api = client(base);
  await api.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "sleep-native-pw" }));

  let res = await api.call("/api/projects", json("POST", { name: "Sleep Suite" }));
  const projectId = res.body.id;
  writeApp(join(dataDir, "repos", res.body.slug));
  res = await api.call(
    `/api/projects/${projectId}`,
    json("PATCH", {
      runtimeType: "node",
      sourceType: "upload",
      port: PORT,
      builderConfig: {
        version: 1,
        commands: { install: "node --version", build: "", start: "node server.js" },
        healthcheck: { enabled: true, path: "/healthz", expectStatus: [200], startPeriodSec: 1, timeoutSec: 60, intervalSec: 1 },
      },
    })
  );
  r.check("a small node app", res.status === 200, show(res));
  await api.call(`/api/projects/${projectId}/deploy`, json("POST", {}));
  const status = await waitForDeploy(api, projectId);
  r.check("deployed and running", status === "running", `status=${status}`);
  if (status !== "running") return r.result();

  // The switch on: a name, and the statistics in the stand-in directory.
  res = await api.call("/api/domains", json("POST", { name: "esempio.it" }));
  await api.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId: res.body.id, subdomain: "dorme" }));
  await api.call("/api/domains/traffic", json("PUT", { enabled: true }));
  res = await api.call(`/api/projects/${projectId}/sleep`, json("PUT", { enabled: true, idleMinutes: 5 }));
  r.check("the sleep goes on", res.status === 200 && res.body.settings?.enabled === true, show(res));

  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  if (!existsSync(file)) {
    r.note("no store to read the token from");
    return r.result();
  }
  const sqlite = new (require("better-sqlite3"))(file, { readonly: true });
  sqlite.pragma("busy_timeout = 5000");
  const token = sqlite.prepare("select wake_token from project_sleep where project_id = ?").get(projectId)?.wake_token;
  sqlite.close();
  const wake = (accept, uri = "/healthz?da=api") =>
    fetch(`${base}/api/webhooks/wake`, { headers: { accept, "x-runpanel-wake": token, "x-runpanel-uri": uri }, redirect: "manual" });
  const putToSleep = async () => {
    await api.call(`/api/projects/${projectId}/sleep`, json("POST", { action: "sleep" }));
    return until(async () => (await api.call(`/api/projects/${projectId}`)).body?.asleepSince != null, 30_000);
  };

  // --- asleep ---------------------------------------------------------------------------------------
  r.check("Addormenta ora puts it to sleep", await putToSleep());
  r.check("asleep, its port no longer answers", !(await answers()));

  // --- a browser wakes it ------------------------------------------------------------------------------
  let woken = await wake("text/html,*/*;q=0.8");
  const page = await woken.text();
  r.check("the browser gets the waking page at once", woken.status === 503 && /svegliando/.test(page) && woken.headers.get("retry-after") === "5", String(woken.status));
  r.check("and the app comes back by itself", await until(() => answers(), 60_000));
  const awake = await until(async () => (await api.call(`/api/projects/${projectId}/sleep`)).body?.state?.lastWakeMs != null, 30_000);
  res = await api.call(`/api/projects/${projectId}/sleep`);
  r.check("the sleep says how long the wake took, and counts it", awake && res.body.state.asleep === false && res.body.state.wakesToday === 1 && res.body.state.failures === 0, show(res));
  res = await api.call(`/api/projects/${projectId}`);
  r.check("awake: running, asleepSince gone", res.body.status === "running" && res.body.asleepSince === null, show(res));

  // --- an API waits and is sent back ----------------------------------------------------------------------
  r.check("asleep again", await putToSleep());
  woken = await wake("application/json");
  r.check("an API waits for the app and is sent back to the same address", woken.status === 307 && woken.headers.get("location") === "/healthz?da=api", `${woken.status} ${woken.headers.get("location")}`);
  r.check("where the app answers", await answers("/healthz?da=api"));

  await api.call(`/api/projects/${projectId}`, { method: "DELETE" });
  rmSync(logsDir, { recursive: true, force: true });
  return r.result();
}
