import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * The metrics history and the uptime check over HTTP: who may read what, and
 * the shape a chart is handed.
 *
 * The guard is the part that needs a real server. The host's history is the
 * Monitor's, behind its permission; a project's is visible to whoever may see
 * the project, which is what lets a project page draw its charts for an account
 * that has no business on the Monitor — and must not let it read a project it
 * was never granted. The test servers run with the timers off, so the series
 * are empty: the arithmetic behind them is `metrics-unit` and `uptime-unit`.
 * Run on Postgres too when it is configured, for migrations 033 and 034.
 *
 * The deploys drawn on the charts (`marks=1`) are rows written straight into
 * the store, the way `environments` gives a project a deploy: a real one needs
 * a repository and Docker.
 */
export const meta = { name: "metrics", needsDocker: false, drivers: ["sqlite", "postgres"] };

/** A statement on the server's store, whichever driver it runs: `?` placeholders. */
async function storeHandle(dataDir) {
  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  if (existsSync(file)) {
    const db = new (require("better-sqlite3"))(file);
    return { run: async (sql, params = []) => db.prepare(sql).run(...params), close: async () => db.close() };
  }
  const url = process.env.RUNPANEL_TEST_PG_URL;
  if (!url) return null;
  const { Client } = require("pg");
  const pg = new Client({ connectionString: url });
  await pg.connect();
  return {
    run: async (sql, params = []) => {
      let n = 0;
      return pg.query(sql.replace(/\?/g, () => `$${++n}`), params);
    },
    close: async () => pg.end(),
  };
}

export async function run({ base, dataDir }) {
  const r = createReporter("metrics");
  const owner = client(base);
  const json = (method, body) => ({ method, body: JSON.stringify(body) });

  let res = await owner.call(
    "/api/auth/login",
    json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "metrics-pw-1" })
  );
  r.check("setup", res.status === 200, JSON.stringify(res.body));

  res = await client(base).call("/api/metrics/history?scope=host");
  r.check("no session, no history", res.status === 401, String(res.status));

  // --- the host ------------------------------------------------------------------
  res = await owner.call("/api/metrics/history?scope=host&range=24h");
  r.check("the owner reads the host", res.status === 200, JSON.stringify(res.body).slice(0, 200));
  r.check(
    "in columns, with its range",
    res.body?.range === "24h" && Array.isArray(res.body?.t) && typeof res.body?.series === "object" && res.body.from < res.body.to,
    JSON.stringify(res.body).slice(0, 200)
  );
  r.check("with what the percentages are of", res.body?.context?.cores >= 1 && res.body?.context?.memTotal > 0);
  r.check("and says nothing is being collected here", res.body?.sampling?.collecting === false, JSON.stringify(res.body?.sampling));

  res = await owner.call("/api/metrics/history?scope=disk");
  r.check("an unknown scope is refused, in Italian", res.status === 400 && /scope/.test(res.body?.error ?? ""), JSON.stringify(res.body));
  res = await owner.call("/api/metrics/history?scope=host&range=2h");
  r.check("an unknown range is refused", res.status === 400, String(res.status));
  res = await owner.call("/api/metrics/history?scope=project");
  r.check("a project needs its id", res.status === 400, String(res.status));
  res = await owner.call("/api/metrics/history?scope=project&id=nope");
  r.check("an unknown project is not found", res.status === 404, String(res.status));

  // --- a project -----------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Metrics Project" }));
  const projectId = res.body?.id;
  r.check("a project", res.status === 201 && Boolean(projectId), JSON.stringify(res.body));
  res = await owner.call("/api/projects", json("POST", { name: "Other Project" }));
  const otherId = res.body?.id;

  res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&range=7d`);
  r.check("its history, empty", res.status === 200 && res.body?.t?.length === 0, JSON.stringify(res.body).slice(0, 200));

  res = await owner.call(`/api/projects/${projectId}/uptime?tz=-60`);
  r.check("its uptime card", res.status === 200, JSON.stringify(res.body).slice(0, 200));
  r.check(
    "is not watched without a port, and says why",
    res.body?.watch?.active === false && res.body?.watch?.skip === "no-port",
    JSON.stringify(res.body?.watch)
  );
  r.check(
    "with nothing measured yet",
    res.body?.up24h === null && res.body?.days?.length === 30 && Array.isArray(res.body?.incidents) && res.body?.open === null,
    JSON.stringify(res.body).slice(0, 300)
  );

  // --- an account granted one project --------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "viewer@runpanel.test", hours: 1 }));
  const viewerId = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const viewer = client(base);
  res = await viewer.call("/api/auth/invite", json("POST", { token, password: "viewer-pw-1" }));
  r.check("a second account", res.status === 200, JSON.stringify(res.body));
  res = await owner.call(
    `/api/users/${viewerId}`,
    json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } })
  );
  r.check("granted one project, read only", res.status === 200, JSON.stringify(res.body));

  res = await viewer.call("/api/metrics/history?scope=host");
  r.check("the host is the Monitor's", res.status === 403, String(res.status));
  res = await viewer.call(`/api/metrics/history?scope=project&id=${projectId}`);
  r.check("its project is readable", res.status === 200, String(res.status));
  res = await viewer.call(`/api/projects/${projectId}/uptime`);
  r.check("and so is its uptime", res.status === 200, String(res.status));
  res = await viewer.call(`/api/metrics/history?scope=project&id=${otherId}`);
  r.check("another project does not exist for it", res.status === 404, String(res.status));
  res = await viewer.call(`/api/projects/${otherId}/uptime`);
  r.check("nor its uptime", res.status === 404, String(res.status));

  // --- the Monitor's additions -----------------------------------------------------
  res = await owner.call("/api/monitor");
  r.check(
    "the Monitor lists the other containers and the cores",
    res.status === 200 && Array.isArray(res.body?.others) && res.body?.server?.cores >= 1,
    JSON.stringify(res.body).slice(0, 200)
  );

  // --- deploys on the charts -------------------------------------------------------
  res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&range=24h`);
  r.check("without marks=1 the answer has no marks", res.status === 200 && !("marks" in res.body) && !("marksOmitted" in res.body));
  res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&range=24h&marks=1`);
  r.check(
    "with it, an empty list before any deploy",
    res.status === 200 && Array.isArray(res.body?.marks) && res.body.marks.length === 0 && res.body.marksOmitted === 0,
    JSON.stringify(res.body?.marks)
  );
  res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&marks=yes`);
  r.check("a marks value that is not 0 or 1 is refused", res.status === 400, String(res.status));

  const store = await storeHandle(dataDir);
  if (!store) {
    r.note("no handle on the store: the checks with deploys are skipped");
  } else {
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    const insert = (id, project, status, started, finished, error = null, commit = "c0ffee1234") =>
      store.run(
        "INSERT INTO deployments (id, project_id, trigger_type, commit_sha, commit_message, status, started_at, finished_at, error_message) VALUES (?, ?, 'manual', ?, 'm', ?, ?, ?, ?)",
        [id, project, commit, status, started, finished, error]
      );
    await insert("dep-ok", projectId, "superseded", ago(50 * 60_000), ago(47 * 60_000));
    await insert("dep-back", projectId, "failed", ago(30 * 60_000), ago(28 * 60_000), "Health check failed — è tornata online la versione precedente");
    await insert("dep-live", projectId, "running", ago(10 * 60_000), ago(8 * 60_000));
    await insert("dep-wait", projectId, "waiting", ago(5 * 60_000), null);
    await insert("dep-old", projectId, "failed", ago(3 * 24 * 3600_000), ago(3 * 24 * 3600_000 - 60_000), "Build failed");
    await insert("dep-other", otherId, "failed", ago(20 * 60_000), ago(19 * 60_000), "Build failed");
    await store.run(
      "INSERT INTO notifications (id, event, level, title, body, href, scope, scope_id, permission, repeats, created_at, last_at) VALUES (?, 'project.crashed', 'danger', 'Progetto fermo', '', NULL, 'project', ?, NULL, 0, ?, ?)",
      ["n-crash", projectId, ago(15 * 60_000), ago(15 * 60_000)]
    );

    res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&range=1h&marks=1`);
    const marks = res.body?.marks ?? [];
    const byId = (id) => marks.find((m) => m.deploymentId === id);
    r.check(
      "the project's deploys of the hour, oldest first",
      marks.filter((m) => m.kind === "deploy").map((m) => m.deploymentId).join(",") === "dep-ok,dep-back,dep-live",
      JSON.stringify(marks.map((m) => m.deploymentId ?? m.kind))
    );
    r.check("a replaced deploy worked", byId("dep-ok")?.outcome === "ok" && byId("dep-ok")?.commit === "c0ffee1");
    r.check("a failure that went back is amber", byId("dep-back")?.outcome === "rolled-back", JSON.stringify(byId("dep-back")));
    r.check("a status the charts do not know is not drawn", !byId("dep-wait"));
    r.check("one older than the period is not either", !byId("dep-old"));
    r.check("another project's is not on this one", !byId("dep-other"));
    r.check("the crash is there, as a project's", marks.some((m) => m.kind === "crash" && m.projectId === projectId && m.outcome === "failed"));
    r.check("a line stands at the deploy's end", byId("dep-live")?.at > byId("dep-live")?.start);

    res = await owner.call(`/api/metrics/history?scope=project&id=${projectId}&range=7d&marks=1`);
    r.check("the week reaches the older one", (res.body?.marks ?? []).some((m) => m.deploymentId === "dep-old"));

    res = await owner.call(`/api/projects/${projectId}/uptime?marks=1`);
    r.check("the uptime card has them for its day", (res.body?.marks ?? []).some((m) => m.deploymentId === "dep-live"), JSON.stringify(res.body?.marks)?.slice(0, 200));
    res = await owner.call(`/api/projects/${projectId}/uptime`);
    r.check("and not unasked", res.status === 200 && !("marks" in res.body));
    res = await owner.call(`/api/projects/${projectId}/traffic?range=24h&marks=1`);
    r.check("so does the traffic", res.status === 200 && (res.body?.marks ?? []).some((m) => m.deploymentId === "dep-ok"), String(res.status));

    res = await owner.call("/api/metrics/history?scope=host&range=1h&marks=1");
    const hostIds = (res.body?.marks ?? []).map((m) => m.deploymentId).filter(Boolean);
    r.check("the host has every project's, with names", hostIds.includes("dep-other") && hostIds.includes("dep-ok"), JSON.stringify(hostIds));
    r.check("each named", (res.body?.marks ?? []).every((m) => typeof m.projectName === "string" && m.projectName.length > 0));

    // The Monitor for an account given one project of the two.
    res = await owner.call("/api/users", json("POST", { email: "watcher@runpanel.test", hours: 1 }));
    const watcherId = res.body?.user?.id;
    const watcherToken = res.body?.invitePath?.split("/").pop();
    const watcher = client(base);
    await watcher.call("/api/auth/invite", json("POST", { token: watcherToken, password: "watcher-pw-1" }));
    res = await owner.call(
      `/api/users/${watcherId}`,
      json("PATCH", { access: { permissions: ["monitor"], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } })
    );
    r.check("an account with the Monitor and one project", res.status === 200, JSON.stringify(res.body));
    res = await watcher.call("/api/metrics/history?scope=host&range=1h&marks=1");
    const seen = (res.body?.marks ?? []).map((m) => m.deploymentId).filter(Boolean);
    r.check("reads the host", res.status === 200, String(res.status));
    r.check("sees its project's deploys on it", seen.includes("dep-ok"), JSON.stringify(seen));
    r.check("and never those of a project it was not given", !seen.includes("dep-other") && (res.body?.marks ?? []).every((m) => m.projectId === projectId), JSON.stringify(seen));
    await store.close();
  }

  return r.result();
}
