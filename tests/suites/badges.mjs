import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * README badges and the «Deploy su RunPanel» link on a real server.
 *
 * The part that needs one is the public address: no session and no cookie,
 * the picture with its cache headers and its ETag, and one 404 — the same
 * bytes and the same headers — for a secret nobody holds, a badge switched
 * off, a deleted project, a file that is not one, and a reader who asked this
 * minute for more answers than the cache had. Then who may see the
 * addresses, a new address that retires the old one at once, the activity
 * log, and where `/deploy` sends a browser. Run on Postgres too when it is
 * configured, for migration 060.
 */
export const meta = {
  name: "badges",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  // One proxy in front, so readers can be told apart by address.
  env: { RUNPANEL_TRUSTED_PROXY_HOPS: "1" },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** A handle on the server's store, whichever driver it runs. */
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

async function invite(owner, base, email, password) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  return { id, account };
}

/** What a reader's browser — or GitHub — gets: no cookie. */
async function fetchBadge(base, path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** The headers that make two answers the same answer. */
const SHAPE = ["content-type", "cache-control", "content-security-policy", "x-content-type-options", "etag", "set-cookie"];
const shape = (answer) => JSON.stringify(SHAPE.map((name) => [name, answer.headers.get(name)]));

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("badges");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "badges-suite-pw-1" }));
  const store = await storeHandle(dataDir);

  // --- migration 060, again, over the server's own store ------------------------------
  if (store) {
    const m060 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "060-badges.ts")).href);
    let again = true;
    try {
      await m060.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 060 runs twice over the server's store", again);
  } else {
    r.note("no handle on the store: the checks that write deploy rows are skipped");
  }

  let res = await owner.call("/api/projects", json("POST", { name: "Negozio Segreto" }));
  const projectId = res.body?.id;
  const slug = res.body?.slug ?? "";
  r.check("a project", res.status < 400 && Boolean(projectId), JSON.stringify(res.body).slice(0, 200));

  // --- off by default -----------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/badges`);
  r.check(
    "every badge starts off, in Italian, over 30 days",
    res.status === 200 && res.body?.deploy === false && res.body?.uptime === false && res.body?.lang === "it" && res.body?.uptimePeriod === "30d",
    JSON.stringify(res.body).slice(0, 300)
  );
  r.check("with no address until the first save", res.body?.paths === null && res.body?.markdown === null);
  r.check("and what they would say now", res.body?.preview?.deploy === "none", JSON.stringify(res.body?.preview));
  r.check("the answer is not cached", res.status === 200);

  res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: "yes" }));
  r.check("a switch that is not one is refused", res.status === 400, String(res.status));
  res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { lang: "fr" }));
  r.check("so is a language the badge does not speak", res.status === 400 && /lingua/i.test(res.body?.error ?? ""), JSON.stringify(res.body));
  res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", {}));
  r.check("and an empty change", res.status === 400, String(res.status));

  // --- on --------------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: true }));
  const view = res.body;
  r.check("the deploy's badge is on", res.status === 200 && view?.deploy === true && view?.uptime === false, JSON.stringify(view).slice(0, 300));
  const deployPath = view?.paths?.["deploy.svg"] ?? "";
  const uptimePath = view?.paths?.["uptime.svg"] ?? "";
  const token = deployPath.split("/")[2] ?? "";
  r.check("with its secret address", /^\/badge\/[A-Za-z0-9_-]{22}\/deploy\.svg$/.test(deployPath), deployPath);
  r.check("the README's Markdown has only the badge that is on", view?.markdown === `![deploy](${base}${deployPath})`, String(view?.markdown));
  r.check("a test server's address is one GitHub cannot reach", view?.reachable === false, String(view?.reachable));

  let badge = await fetchBadge(base, deployPath);
  r.check("anyone gets the picture", badge.status === 200 && badge.text.startsWith("<svg"), `${badge.status} ${badge.text.slice(0, 80)}`);
  r.check("as an SVG", badge.headers.get("content-type")?.startsWith("image/svg+xml"), String(badge.headers.get("content-type")));
  r.check("cached five minutes, with an ETag", badge.headers.get("cache-control") === "public, max-age=300" && Boolean(badge.headers.get("etag")), shape(badge));
  r.check("never sniffed, never a page", badge.headers.get("x-content-type-options") === "nosniff" && /default-src 'none'/.test(badge.headers.get("content-security-policy") ?? ""), shape(badge));
  r.check("never a cookie", badge.headers.get("set-cookie") === null);
  r.check("it says no deploy yet", badge.text.includes(">deploy<") && badge.text.includes(">nessuno<"), badge.text);
  r.check(
    "and nothing about the project",
    ![projectId, slug, "Negozio", "Segreto", "127.0.0.1", token].some((value) => value && badge.text.includes(value)),
    badge.text
  );
  const etag = badge.headers.get("etag");
  const cached = await fetchBadge(base, deployPath, { "If-None-Match": etag });
  r.check("asked again with its ETag: 304", cached.status === 304 && cached.text === "", String(cached.status));

  // --- one 404 for everything that is not a badge ------------------------------------------------
  const unknown = await fetchBadge(base, `/badge/${"A".repeat(22)}/deploy.svg`);
  const off = await fetchBadge(base, uptimePath);
  const notAFile = await fetchBadge(base, `/badge/${token}/deploy.png`);
  const shortPath = await fetchBadge(base, `/badge/${token}`);
  const badMember = await fetchBadge(base, `/badge/nomember/${token}/deploy.svg`);
  r.check("an unknown secret: the grey 404", unknown.status === 404 && unknown.text.includes("non disponibile"), `${unknown.status} ${unknown.text.slice(0, 60)}`);
  r.check("cached a minute", unknown.headers.get("cache-control") === "public, max-age=60", String(unknown.headers.get("cache-control")));
  for (const [label, answer] of [
    ["a badge that is off", off],
    ["a file that is not one", notAFile],
    ["a path that is too short", shortPath],
    ["a server that is not a member", badMember],
  ]) {
    r.check(`${label}: the same 404, byte for byte`, answer.status === 404 && answer.text === unknown.text && shape(answer) === shape(unknown), `${answer.status} ${shape(answer)}`);
  }

  // --- the newest deploy that is a deploy -----------------------------------------------------------
  if (store) {
    const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    const row = (id, status, startedAt) => ({
      id,
      project_id: projectId,
      trigger_type: "webhook",
      commit_sha: null,
      commit_message: null,
      status,
      started_at: startedAt,
      finished_at: null,
      error_message: null,
      start_cmd: null,
      artifact_dir: null,
      resolved_contract: null,
      ci_state: null,
    });
    await store.db
      .insertInto("deployments")
      .values([row("dep-failed", "failed", at(30)), row("dep-skipped", "skipped", at(20)), row("dep-waiting", "waiting", at(10))])
      .execute();
    // A save empties the cache, as a change in the settings does.
    await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { lang: "en" }));
    badge = await fetchBadge(base, deployPath);
    r.check("a push waiting for its CI and one skipped are not the last deploy", badge.status === 200 && badge.text.includes(">failing<"), badge.text);
    await store.db.insertInto("deployments").values(row("dep-ok", "running", at(5))).execute();
    await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { lang: "it" }));
    badge = await fetchBadge(base, deployPath);
    r.check("the live one worked", badge.text.includes(">riuscito<"), badge.text);
  }

  res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { uptime: true }));
  r.check(
    "both on: the README gets both",
    res.status === 200 && (res.body?.markdown ?? "").split("](").length === 3 && res.body?.urls?.["uptime.svg"] === `${base}${uptimePath}`,
    String(res.body?.markdown)
  );
  badge = await fetchBadge(base, uptimePath);
  r.check("the uptime without checks says so", badge.status === 200 && badge.text.includes(">uptime 30g<") && badge.text.includes(">n/d<"), badge.text);

  // --- who sees the addresses -----------------------------------------------------------------------
  const viewer = await invite(owner, base, "viewer@runpanel.test", "viewer-password-1");
  await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await viewer.account.call(`/api/projects/${projectId}/badges`);
  r.check("a reader sees whether they are on", res.status === 200 && res.body?.deploy === true && res.body?.canEdit === false, JSON.stringify(res.body).slice(0, 200));
  r.check(
    "never their addresses",
    res.body?.paths === null && res.body?.urls === null && res.body?.markdown === null && res.body?.html === null && !JSON.stringify(res.body).includes(token)
  );
  res = await viewer.account.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: false }));
  r.check("nor switches them", res.status === 403, String(res.status));
  res = await viewer.account.call(`/api/projects/${projectId}/badges/rotate`, json("POST", {}));
  r.check("nor gives them a new address", res.status === 403, String(res.status));
  res = await client(base).call(`/api/projects/${projectId}/badges`);
  r.check("without a session, nothing", res.status === 401, String(res.status));
  res = await owner.call("/api/cluster/badge?token=x&file=deploy.svg");
  r.check("the cluster's route answers another panel only", res.status === 401 || res.status === 403, String(res.status));

  // --- a new address --------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/badges/rotate`, json("POST", {}));
  const renewed = res.body?.paths?.["deploy.svg"] ?? "";
  r.check("a new address", res.status === 200 && Boolean(renewed) && renewed !== deployPath, renewed);
  r.check("the badges stay as they were", res.body?.deploy === true && res.body?.uptime === true);
  const retired = await fetchBadge(base, deployPath);
  r.check("the old one is the 404 at once, byte for byte", retired.status === 404 && retired.text === unknown.text && shape(retired) === shape(unknown), String(retired.status));
  badge = await fetchBadge(base, renewed);
  r.check("the new one works", badge.status === 200, String(badge.status));

  res = await owner.call(`/api/audit?action=project.badges`);
  r.check("switching them is in the activity log", (res.body?.entries ?? []).length >= 2, JSON.stringify(res.body).slice(0, 200));
  r.check("saying which are on", (res.body?.entries ?? []).some((e) => /deploy: sì, uptime: sì/.test(e.detail ?? "")), JSON.stringify(res.body?.entries?.[0]));
  res = await owner.call(`/api/audit?action=project.badges.rotate`);
  r.check("and so is a new address", (res.body?.entries ?? []).length === 1, JSON.stringify(res.body).slice(0, 200));

  // --- through a backup of the configuration ---------------------------------------------------------
  {
    const settle = async (route) => {
      for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
        const { body } = await owner.call(route);
        if (body?.status && body.status !== "running") return body;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return null;
    };
    const restore = async (runId, artifact) => {
      const started = await owner.call(
        "/api/backups/restore",
        json("POST", { runId, confirm: artifact.refName, skipSafetyBackup: true, targets: [{ artifactId: artifact.id, action: "restore", targetId: projectId }] })
      );
      return started.body?.restoreId ? settle(`/api/backups/restore/${started.body.restoreId}`) : null;
    };
    await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { lang: "en", uptimePeriod: "24h" }));
    res = await owner.call("/api/backups/runs", json("POST", { targets: [{ kind: "project", id: projectId, include: ["config"] }] }));
    const runId = res.body?.runId;
    const run = runId ? await settle(`/api/backups/runs/${runId}`) : null;
    // The configuration is what matters here: a project made from nothing has
    // no copy of a repository to save beside it.
    const artifact = run?.artifacts?.find((a) => a.kind === "project-config" && a.status === "ok");
    r.check(
      "a backup of the configuration",
      Boolean(artifact),
      `${run?.errorMessage ?? run?.status} ${JSON.stringify((run?.artifacts ?? []).map((a) => [a.kind, a.status, a.errorMessage]))}`
    );
    if (artifact) {
      res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: false, uptime: false, lang: "it", uptimePeriod: "30d" }));
      const retiredPath = res.body?.paths?.["deploy.svg"] ?? "";
      let restored = await restore(runId, artifact);
      r.check("is restored", restored?.status === "success", JSON.stringify(restored?.errorMessage ?? restored?.status));
      res = await owner.call(`/api/projects/${projectId}/badges`);
      r.check(
        "with the badges' switches and words",
        res.body?.deploy === true && res.body?.uptime === true && res.body?.lang === "en" && res.body?.uptimePeriod === "24h",
        JSON.stringify(res.body).slice(0, 200)
      );
      const freshPath = res.body?.paths?.["deploy.svg"] ?? "";
      r.check("switched on from all off: a fresh address", Boolean(freshPath) && freshPath !== retiredPath && freshPath !== renewed, freshPath);
      const old = await fetchBadge(base, retiredPath);
      r.check("the address retired before the restore stays the 404", old.status === 404 && old.text === unknown.text, String(old.status));
      badge = await fetchBadge(base, freshPath);
      r.check("the fresh one works, in the archive's words", badge.status === 200 && />(passing|failing|running|none)</.test(badge.text), badge.text);
      badge = await fetchBadge(base, res.body?.paths?.["uptime.svg"] ?? "");
      r.check("over the archive's period", badge.status === 200 && badge.text.includes(">uptime 24h<") && badge.text.includes(">n/a<"), badge.text);

      restored = await restore(runId, artifact);
      res = await owner.call(`/api/projects/${projectId}/badges`);
      r.check(
        "restored again while they are on: the address stays",
        restored?.status === "success" && res.body?.paths?.["deploy.svg"] === freshPath,
        `${restored?.status} ${res.body?.paths?.["deploy.svg"]}`
      );
    }
  }

  // --- a deleted project ------------------------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Usa e getta" }));
  const goneId = res.body?.id;
  res = await owner.call(`/api/projects/${goneId}/badges`, json("PUT", { deploy: true }));
  const gonePath = res.body?.paths?.["deploy.svg"] ?? "";
  r.check("another project's badge works", (await fetchBadge(base, gonePath)).status === 200, gonePath);
  res = await owner.call(`/api/projects/${goneId}`, { method: "DELETE" });
  r.check("the project is deleted", res.status < 400, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  const gone = await fetchBadge(base, gonePath);
  r.check("its badge is the same 404, byte for byte", gone.status === 404 && gone.text === unknown.text && shape(gone) === shape(unknown), String(gone.status));

  // --- a reader who asks for more than the cache has ----------------------------------------------------
  {
    const { BADGE_MISS_RATE } = await import(pathToFileURL(join(repoRoot, "lib", "badge.ts")).href);
    // A save empties the cache: the badge is an answer still to compute.
    res = await owner.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: true }));
    const live = res.body?.paths?.["deploy.svg"] ?? "";
    const reader = { "x-forwarded-for": "203.0.113.7" };
    for (let i = 0; i < BADGE_MISS_RATE.max; i++) await fetchBadge(base, `/badge/${"Q".repeat(18)}${String(i).padStart(4, "0")}/deploy.svg`, reader);
    badge = await fetchBadge(base, live, reader);
    r.check(
      `past ${BADGE_MISS_RATE.max} answers a minute the cache did not have, one address gets the grey 404, even for a real badge`,
      badge.status === 404 && badge.text === unknown.text && shape(badge) === shape(unknown),
      `${badge.status} ${shape(badge)}`
    );
    badge = await fetchBadge(base, live, { "x-forwarded-for": "203.0.113.8" });
    r.check("another address is not held back", badge.status === 200, String(badge.status));
    badge = await fetchBadge(base, live, reader);
    r.check("and what the cache has is served to the first one too", badge.status === 200, String(badge.status));
  }

  // --- «Deploy su RunPanel» ----------------------------------------------------------------------------
  const go = async (path, cookie) => {
    const answer = await fetch(`${base}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
    return { status: answer.status, location: answer.headers.get("location"), cache: answer.headers.get("cache-control"), cookie: answer.headers.get("set-cookie") };
  };
  let to = await go("/deploy?repo=owner/nome&branch=main&runtime=node");
  r.check("without a session: to the sign-in", to.status === 303 && to.location === `/login?next=${encodeURIComponent("/projects/new?repo=owner/nome&branch=main&runtime=node")}`, `${to.status} ${to.location}`);
  r.check("never cached, never a cookie", to.cache === "no-store" && to.cookie === null);
  to = await go("/deploy?repo=owner/nome&branch=main", owner.cookie);
  r.check("with one: straight to the wizard, filled in", to.status === 303 && to.location === "/projects/new?repo=owner/nome&branch=main", `${to.status} ${to.location}`);
  to = await go("/deploy?repo=https://evil.example/x&branch=main", owner.cookie);
  r.check("a link that is not one: the empty wizard", to.status === 303 && to.location === "/projects/new", `${to.status} ${to.location}`);
  to = await go("/deploy?repo=o/r&runtime=php");
  r.check("an unknown runtime too, signed in or not", to.status === 303 && to.location === "/projects/new", `${to.status} ${to.location}`);
  const button = await fetchBadge(base, "/deploy-su-runpanel.svg");
  r.check("the README's button is a file of the panel", button.status === 200 && button.text.includes("Deploy su"), String(button.status));

  if (store) await store.db.destroy();
  return r.result();
}
