import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * «Aspetta la CI» through the real webhook route, against a GitHub that lives
 * in this file: a push becomes a row waiting for its CI, a green CI plus a
 * `check_suite` delivery starts the deploy of exactly that commit on the same
 * row, a red one closes it as skipped with the names of the checks and a
 * notification, a newer push supersedes an older one, «Deploy adesso» and
 * «Annulla» answer to the deploy permission and land in the activity log,
 * «Deploy quando la CI è verde» waits on the head of the branch, and a token
 * that cannot read the CI is said when the switch is turned on and ends the
 * wait after three refusals — never a wait without end.
 *
 * Deploys are real and fail fast, as in `previews`: the repository does not
 * exist, so each records the commit it was asked for and stops at the clone.
 * The waiter's timer is off here (RUNPANEL_DISABLE_SCHEDULERS), so every read
 * of GitHub is the one a new row makes at once or the one a delivery asks
 * for, which is what the suite drives.
 *
 * Not exercised here: GitHub's real check runs and suites, the hook's events
 * on GitHub (the panel's address is private), the timeout and the grace on a
 * real clock — those are `ci-gate-unit`.
 */

const REPO = "https://github.com/runpanel-test/does-not-exist";
const OTHER_REPO = "https://github.com/other-org/app";
const SHA = (c) => c.repeat(40);

const T = {
  ok: `ghp_${"a".repeat(36)}`,
  refused: `ghp_${"b".repeat(36)}`,
};
const USERS = new Map([
  [T.ok, { id: 2001, login: "runpanel-test" }],
  [T.refused, { id: 2002, login: "other-org" }],
]);

const fake = { server: null, url: null, head: SHA("0"), commits: new Map(), seen: [] };

const pendingCi = () => ({ runs: [{ name: "test", status: "in_progress", conclusion: null }], statuses: [], suites: [{ status: "in_progress", latest_check_runs_count: 1 }] });
const greenCi = () => ({
  runs: [{ name: "test", status: "completed", conclusion: "success" }, { name: "lint", status: "completed", conclusion: "success" }],
  statuses: [{ context: "runpanel/preview", state: "pending" }],
  suites: [{ status: "completed", latest_check_runs_count: 2 }],
});
const redCi = () => ({
  runs: [
    { name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/runpanel-test/does-not-exist/runs/1" },
    { name: "lint", status: "completed", conclusion: "failure" },
    { name: "build", status: "completed", conclusion: "success" },
  ],
  statuses: [],
  suites: [{ status: "completed", latest_check_runs_count: 3 }],
});

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function startFake() {
  if (fake.server) return;
  fake.server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const user = USERS.get(token);
    fake.seen.push(`${req.method} ${url.pathname}`);
    if (!user) return reply(res, 401, { message: "Bad credentials" });
    if (url.pathname === "/user") return reply(res, 200, { id: user.id, login: user.login, name: null, avatar_url: null }, { "x-oauth-scopes": "repo" });

    const commit = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/(check-runs|status|check-suites)$/.exec(url.pathname);
    if (commit) {
      if (user.login !== "runpanel-test") return reply(res, 403, { message: "Resource not accessible by personal access token" }, { "x-ratelimit-remaining": "4999" });
      const ref = decodeURIComponent(commit[3]);
      const state = fake.commits.get(ref) ?? { runs: [], statuses: [], suites: [] };
      if (commit[4] === "check-runs") return reply(res, 200, { total_count: state.runs.length, check_runs: state.runs });
      if (commit[4] === "status") return reply(res, 200, { state: "pending", total_count: state.statuses.length, statuses: state.statuses });
      return reply(res, 200, { total_count: state.suites.length, check_suites: state.suites });
    }
    if (url.pathname === "/repos/runpanel-test/does-not-exist/git/ref/heads/main") {
      return reply(res, 200, { ref: "refs/heads/main", object: { sha: fake.head, type: "commit" } });
    }
    reply(res, 404, { message: "Not Found" });
  });
  await new Promise((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
}

export const meta = {
  name: "ci-gate",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  async env() {
    await startFake();
    return { RUNPANEL_TEST_GITHUB_URL: fake.url, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** Migration 066 once more over the server's own store, SQLite or Postgres. */
async function migrationAgain(dataDir, repoRoot) {
  const require = createRequire(import.meta.url);
  const { Kysely, SqliteDialect, PostgresDialect } = require("kysely");
  const file = join(dataDir, "runpanel.db");
  let db;
  if (existsSync(file)) {
    db = new Kysely({ dialect: new SqliteDialect({ database: new (require("better-sqlite3"))(file) }) });
  } else if (process.env.RUNPANEL_TEST_PG_URL) {
    const { Pool } = require("pg");
    db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.RUNPANEL_TEST_PG_URL, max: 1 }) }) });
  } else {
    return null;
  }
  try {
    const m066 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "066-ci-gate.ts")).href);
    await m066.up(db);
    return true;
  } catch (err) {
    return String(err);
  } finally {
    await db.destroy();
  }
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("ci-gate");
  const owner = client(base);
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "ci-gate-suite-pw" }));

  let res = await owner.call("/api/github/accounts", json("POST", { token: T.ok }));
  r.check("a GitHub account to read the CI with", res.status === 201, show(res));

  res = await owner.call("/api/projects", json("POST", { name: "Shop" }));
  const projectId = res.body.id;
  const project = `/api/projects/${projectId}`;
  await owner.call(project, json("PATCH", { sourceType: "github", sourceUrl: REPO, sourceBranch: "main", autoDeploy: true }));
  const secret = (await owner.call(project)).body.webhook_secret;

  const deliver = (payload, event = "push") => {
    const body = JSON.stringify(payload);
    return owner.call(`/api/webhooks/github/${projectId}`, {
      method: "POST",
      headers: { "x-github-event": event, "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") },
      body,
    });
  };
  const push = (sha, message = "Change") => deliver({ ref: "refs/heads/main", head_commit: { id: sha, message }, sender: { login: "ada" } });
  const deployment = async (id) => (await owner.call(`/api/deployments/${id}`)).body;
  const settle = async (id, wanted, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs;
    let row = await deployment(id);
    while (Date.now() < deadline && !wanted.includes(row?.status)) {
      await sleep(500);
      row = await deployment(id);
    }
    return row;
  };
  const waitIdle = async () => {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && (await owner.call(project)).body?.status === "deploying") await sleep(500);
  };

  // --- with the switch off, as today ---------------------------------------------------
  res = await owner.call(project);
  r.check("the CI wait is off until it is turned on", res.body.ci_settings === null && res.body.ci_wait === null, show(res));

  // --- turning it on --------------------------------------------------------------------
  res = await owner.call(project, json("PATCH", { ciSettings: { enabled: true, timeoutMin: 10 } }));
  r.check("«Aspetta la CI» turns on", res.status === 200 && JSON.parse(res.body.ci_settings ?? "{}").enabled === true, show(res));
  r.check("with a token that reads the CI, no warning", res.body.ciWarning === null, show(res));
  res = await owner.call(project, json("PATCH", { ciSettings: { timeoutMin: 2 } }));
  r.check("a time under five minutes is refused", res.status === 400, show(res));
  res = await owner.call(project, json("PATCH", { ciSettings: { checks: [" test ", "TEST", "lint"] } }));
  const stored = JSON.parse(res.body.ci_settings ?? "{}");
  r.check("one field at a time, the others kept; names once each", stored.enabled === true && stored.timeoutMin === 10 && JSON.stringify(stored.checks) === JSON.stringify(["test", "lint"]), show(res));
  await owner.call(project, json("PATCH", { ciSettings: { checks: [] } }));
  res = await owner.call(`${project}/webhook`);
  const ciCheck = res.body?.checks?.find((c) => c.id === "ci");
  r.check("the settings say the token reads the CI of the repository", ciCheck?.tone === "ok" && /runpanel-test\/does-not-exist/.test(ciCheck.title), JSON.stringify(res.body?.checks));

  // --- a push waits --------------------------------------------------------------------------
  fake.commits.set(SHA("1"), pendingCi());
  res = await push(SHA("1"), "Primo");
  const d1 = res.body?.deploymentId;
  r.check("a signed push creates a row waiting for the CI", res.status === 200 && /Waiting for CI/.test(res.body?.message ?? "") && typeof d1 === "string", show(res));
  await sleep(1500);
  let row = await deployment(d1);
  r.check("waiting, for that commit, from the webhook", row?.status === "waiting" && row.commit_sha === SHA("1") && row.trigger_type === "webhook", JSON.stringify(row).slice(0, 300));
  r.check("it has read GitHub once already: one check running", row?.ci_state?.state === "pending" && row.ci_state.total === 1 && row.ci_state.done === 0, JSON.stringify(row?.ci_state));
  r.check("its log says what it waits for", /In attesa della CI per 1111111/.test(row?.build_log ?? ""), row?.build_log);
  res = await owner.call(project);
  r.check("the header knows a push waits, and it is not a deploy", res.body.ci_wait?.deploymentId === d1 && res.body.deploy_count === 0 && res.body.last_deployment === null && res.body.status === "stopped", show(res));

  // --- a delivery about a commit nothing waits for -----------------------------------------
  const before = (await owner.call(`${project}/webhook`)).body?.deliveries?.length ?? -1;
  res = await deliver({ action: "completed", check_suite: { head_sha: SHA("9") } }, "check_suite");
  const after = (await owner.call(`${project}/webhook`)).body?.deliveries?.length ?? -2;
  r.check("is not recorded", res.status === 200 && res.body?.message === "Event ignored" && after === before, `${before} → ${after} ${show(res)}`);

  // --- green: the deploy of exactly that commit -------------------------------------------
  fake.commits.set(SHA("1"), greenCi());
  fake.head = SHA("8"); // the branch moved on meanwhile: what was tested still goes
  // Three at once, as GitHub sends one per suite: one deploy all the same.
  const burst = await Promise.all([1, 2, 3].map(() => deliver({ action: "completed", check_suite: { head_sha: SHA("1") } }, "check_suite")));
  res = burst[0];
  r.check(
    "a check suite of the commit makes it look again",
    burst.some((b) => b.body?.message === "CI checked again") && burst.every((b) => b.status === 200),
    burst.map(show).join(" | ")
  );
  row = await settle(d1, ["failed", "running"]);
  r.check("the same row became the deploy, of that commit", row?.id === d1 && row.status === "failed" && row.commit_sha === SHA("1"), JSON.stringify(row).slice(0, 300));
  r.check("its log has the wait, then the build of that very commit", /CI verde su 1111111/.test(row?.build_log ?? "") && /Fetching commit 1111111/.test(row?.build_log ?? "") && (row?.build_log ?? "").indexOf("In attesa") < (row?.build_log ?? "").indexOf("Fetching"), (row?.build_log ?? "").slice(0, 600));
  r.check("the panel's own status on the commit never counted", row?.ci_state?.total === 2 && row.ci_state.outcome === "deployed", JSON.stringify(row?.ci_state));
  await waitIdle();
  let history = (await owner.call(`${project}/logs`)).body;
  r.check("one row, one deploy: nothing started twice", Array.isArray(history) && history.length === 1, JSON.stringify(history?.map?.((d) => d.status)));

  // --- red: skipped, with the names --------------------------------------------------------
  fake.commits.set(SHA("2"), redCi());
  res = await push(SHA("2"), "Secondo");
  const d2 = res.body?.deploymentId;
  row = await settle(d2, ["skipped"], 30_000);
  r.check("a red CI skips the push, naming the checks", row?.status === "skipped" && row.error_message === "La CI non è passata (test, lint)", JSON.stringify(row).slice(0, 300));
  r.check("with the link to the first red one", row?.ci_state?.failed?.[0]?.url === "https://github.com/runpanel-test/does-not-exist/runs/1" && row.ci_state.outcome === "failed", JSON.stringify(row?.ci_state));
  r.check("nothing was built", !/--- Fetching source ---/.test(row?.build_log ?? "") && /Saltato: La CI non è passata/.test(row?.build_log ?? ""), row?.build_log);
  const notified = (await owner.call("/api/notifications")).body?.items ?? [];
  r.check(
    "and a notification says the deploy was not made",
    notified.some((item) => item.event === "deploy.finished" && item.level === "warn" && /Deploy non eseguito/.test(item.title ?? "")),
    JSON.stringify(notified.slice(0, 3))
  );
  res = await owner.call(project);
  r.check("a skipped push is not a deploy either", res.body.deploy_count === 1 && res.body.last_deployment?.id === d1, show(res));

  // --- a newer push supersedes an older one ------------------------------------------------
  fake.commits.set(SHA("3"), pendingCi());
  fake.commits.set(SHA("4"), pendingCi());
  const d3 = (await push(SHA("3"))).body?.deploymentId;
  const d4 = (await push(SHA("4"))).body?.deploymentId;
  await sleep(500);
  row = await deployment(d3);
  r.check("the older push is skipped, superseded by the newer", row?.status === "skipped" && row.error_message === "Superato da 4444444", JSON.stringify(row).slice(0, 300));
  r.check("the newer one waits", (await deployment(d4))?.status === "waiting");

  // --- who may --------------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@example.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const invite = res.body?.invitePath?.split("/").pop();
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: invite, password: "dev-password-1" }));
  res = await dev.call(`/api/deployments/${d4}/ci`, json("POST", { action: "cancel" }));
  r.check("without the project, the row does not exist", res.status === 404, show(res));
  await owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await dev.call(`/api/deployments/${d4}/ci`, json("POST", { action: "cancel" }));
  r.check("reading the project is not enough to cancel", res.status === 403, show(res));
  res = await dev.call(`/api/deployments/${d4}/ci`, json("POST", { action: "deploy-now" }));
  r.check("nor to deploy now", res.status === 403, show(res));
  res = await owner.call(`/api/deployments/${d4}/ci`, json("POST", { action: "nope" }));
  r.check("an unknown action is a 400", res.status === 400, show(res));

  // --- «Annulla» ----------------------------------------------------------------------------
  res = await owner.call(`/api/deployments/${d4}/ci`, json("POST", { action: "cancel" }));
  r.check("«Annulla» answers 202", res.status === 202 && res.body?.status === "skipped", show(res));
  row = await deployment(d4);
  r.check("the row stops waiting", row?.status === "skipped" && row.error_message === "Attesa della CI annullata", JSON.stringify(row).slice(0, 200));
  res = await owner.call(`/api/deployments/${d1}/ci`, json("POST", { action: "cancel" }));
  r.check("a row that is not waiting cannot be cancelled", res.status === 409, show(res));

  // --- «Deploy comunque» -------------------------------------------------------------------
  res = await owner.call(`/api/deployments/${d2}/ci`, json("POST", { action: "deploy-now" }));
  r.check("only the newest skipped push can be deployed so", res.status === 409, show(res));
  fake.head = SHA("5");
  res = await owner.call(`/api/deployments/${d4}/ci`, json("POST", { action: "deploy-now" }));
  r.check("not when the branch has moved on", res.status === 409 && /andato avanti/.test(res.body?.error ?? ""), show(res));
  fake.head = SHA("4");
  res = await owner.call(`/api/deployments/${d4}/ci`, json("POST", { action: "deploy-now" }));
  r.check("«Deploy comunque» answers 202 and starts", res.status === 202 && (res.body?.status === "pending" || res.body?.status === "queued"), show(res));
  row = await settle(d4, ["failed", "running"]);
  r.check("the deploy of that commit, on the same row", row?.status === "failed" && row.commit_sha === SHA("4") && /Deploy chiesto a mano/.test(row.build_log ?? ""), JSON.stringify(row).slice(0, 300));
  await waitIdle();
  const audited = (await owner.call(`/api/audit?scope=project&scopeId=${projectId}`)).body?.entries ?? [];
  r.check(
    "both are in the activity log",
    audited.some((e) => e.action === "project.deploy.ci-now" && e.detail === "4444444") && audited.some((e) => e.action === "project.deploy.ci-cancel"),
    JSON.stringify(audited.map((e) => e.action))
  );

  // --- «Deploy quando la CI è verde» --------------------------------------------------------
  res = await owner.call(`${project}/deploy`, json("POST", { mode: "rebuild", waitForCi: true }));
  r.check("a rebuild has no CI to wait for", res.status === 400, show(res));
  fake.head = SHA("5");
  fake.commits.set(SHA("5"), pendingCi());
  res = await owner.call(`${project}/deploy`, json("POST", { waitForCi: true }));
  const d5 = res.body?.deploymentId;
  r.check("a deploy by hand can wait for the CI: 202, waiting", res.status === 202 && res.body?.status === "waiting" && typeof d5 === "string", show(res));
  row = await deployment(d5);
  r.check("on the head of the branch, asked by hand", row?.status === "waiting" && row.commit_sha === SHA("5") && row.trigger_type === "manual", JSON.stringify(row).slice(0, 300));

  // --- auto-deploy switched off while a push waits ---------------------------------------------
  fake.commits.set(SHA("6"), pendingCi());
  const d6 = (await push(SHA("6"))).body?.deploymentId;
  await sleep(500);
  r.check("a push supersedes the deploy asked by hand too", (await deployment(d5))?.status === "skipped");
  await owner.call(project, json("PATCH", { autoDeploy: false }));
  await deliver({ action: "completed", check_suite: { head_sha: SHA("6") } }, "check_suite");
  row = await settle(d6, ["skipped"], 30_000);
  r.check("a push waiting when auto-deploy goes off is skipped, saying why", row?.status === "skipped" && /Auto-deploy spento/.test(row.error_message ?? ""), JSON.stringify(row).slice(0, 300));
  await owner.call(project, json("PATCH", { autoDeploy: true }));

  // --- a token that cannot read the CI ---------------------------------------------------------
  res = await owner.call("/api/github/accounts", json("POST", { token: T.refused }));
  r.check("a second account, without the checks permission", res.status === 201, show(res));
  res = await owner.call("/api/projects", json("POST", { name: "App" }));
  const otherId = res.body.id;
  const other = `/api/projects/${otherId}`;
  await owner.call(other, json("PATCH", { sourceType: "github", sourceUrl: OTHER_REPO, sourceBranch: "main", autoDeploy: true }));
  res = await owner.call(other, json("PATCH", { ciSettings: { enabled: true } }));
  r.check("turning the wait on warns that the token cannot read the CI", res.status === 200 && /Checks e Commit statuses/.test(res.body?.ciWarning ?? ""), show(res));
  res = await owner.call(`${other}/webhook`);
  r.check("and the settings say so", res.body?.checks?.find((c) => c.id === "ci")?.tone === "danger", JSON.stringify(res.body?.checks));
  const otherSecret = (await owner.call(other)).body.webhook_secret;
  const deliverOther = (payload, event = "push") => {
    const body = JSON.stringify(payload);
    return owner.call(`/api/webhooks/github/${otherId}`, {
      method: "POST",
      headers: { "x-github-event": event, "x-hub-signature-256": "sha256=" + createHmac("sha256", otherSecret).update(body).digest("hex") },
      body,
    });
  };
  const d7 = (await deliverOther({ ref: "refs/heads/main", head_commit: { id: SHA("7"), message: "x" } })).body?.deploymentId;
  await sleep(800);
  for (let i = 0; i < 2; i++) {
    await deliverOther({ action: "completed", check_suite: { head_sha: SHA("7") } }, "check_suite");
    await sleep(800);
  }
  row = await settle(d7, ["skipped"], 15_000);
  r.check("three refusals in a row end the wait, saying why", row?.status === "skipped" && /non legge la CI/.test(row.error_message ?? "") && row.ci_state?.outcome === "unreadable", JSON.stringify(row).slice(0, 300));

  // --- the store ----------------------------------------------------------------------------------
  const again = await migrationAgain(dataDir, repoRoot);
  if (again === null) r.note("migration 066 once more: no handle on this store");
  else r.check("migration 066 runs again over the server's own store", again === true, String(again));

  history = (await owner.call(`${project}/logs`)).body;
  r.check("the history lists waiting and skipped pushes with what the CI said", Array.isArray(history) && history.some((d) => d.status === "skipped" && d.ci_state?.failed?.length === 2), JSON.stringify(history?.map?.((d) => d.status)));
  r.check("no token reached a response", !JSON.stringify(history).includes(T.ok) && !JSON.stringify(row).includes(T.refused));

  return r.result();
}
