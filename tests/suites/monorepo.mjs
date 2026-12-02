import { client, createReporter, sleep, waitForDeploy, SETUP_TOKEN } from "../harness.mjs";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * A monorepo, without Docker: «Cartella dell'app» and «Cartelle osservate».
 *
 * An uploaded project with `apps/web` and `apps/admin`, on the custom
 * runtime with the app's folder set to `apps/web`: its build, its release
 * command and its .env file all land in `apps/web`, a `runpanel.json` there
 * cannot move the folder or silence the deploys, and the settings say the
 * folder is there. The deploy then fails to start without PM2, which is not
 * what this suite is about.
 *
 * A GitHub project watching `apps/web/**`, with a version online written into
 * the store as `previews` does: a signed push from it that touches only
 * `apps/admin` is a skipped row with the reason, and the delivery reads as
 * ignored; one that touches `apps/web` deploys (and stops at the clone, the
 * repository not existing). A push that does not start from the version
 * online is compared on a GitHub that lives in this file; a history that
 * diverged, or a comparison GitHub refuses, deploys anyway, saying why. A
 * pull request that touches nothing watched makes no preview.
 *
 * Not here: Docker and Compose built from the folder (`deploy-contract`, with
 * Docker), the poller (its tick is off in the suites) and a real GitHub.
 */

const REPO = "https://github.com/runpanel-test/does-not-exist";
const SHA = (c) => c.repeat(40);
const ONLINE = SHA("0");

const fake = { server: null, url: null, compare: new Map(), seen: [] };

async function startFake() {
  if (fake.server) return;
  fake.server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    fake.seen.push(`${req.method} ${url.pathname}`);
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const compare = /^\/repos\/runpanel-test\/does-not-exist\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(url.pathname);
    if (compare) {
      const body = fake.compare.get(compare[1]);
      return body ? send(200, body) : send(404, { message: "Not Found" });
    }
    if (url.pathname === "/repos/runpanel-test/does-not-exist/contents/apps/web") {
      return send(200, [{ name: "package.json", type: "file", size: 80 }, { name: "src", type: "dir" }]);
    }
    if (url.pathname === "/repos/runpanel-test/does-not-exist/contents/apps/web/package.json") {
      return send(200, JSON.stringify({ name: "web", scripts: { build: "next build", start: "next start" }, dependencies: { next: "15.0.0" } }));
    }
    if (url.pathname === "/repos/runpanel-test/does-not-exist/contents") return send(200, [{ name: "apps", type: "dir" }]);
    send(404, { message: "Not Found" });
  });
  await new Promise((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
}

export const meta = {
  name: "monorepo",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  async env() {
    await startFake();
    return { RUNPANEL_TEST_GITHUB_URL: fake.url, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });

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

function writeFiles(root, files) {
  for (const [name, body] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

export async function run({ base, dataDir }) {
  const r = createReporter("monorepo");
  const owner = client(base);
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "monorepo-suite-pw" }));

  // --- the app's folder ----------------------------------------------------------------------
  let res = await owner.call("/api/projects", json("POST", { name: "Mono" }));
  const mono = res.body;
  const checkout = join(dataDir, "repos", mono.slug);
  const here = "require('fs').writeFileSync(process.argv[2], process.cwd())";
  writeFiles(checkout, {
    "apps/web/mark.js": here,
    "apps/web/server.js": "setInterval(() => {}, 1000)",
    "apps/web/runpanel.json": JSON.stringify({ repo: { root: "apps/admin", watch: ["nothing/**"] } }),
    "apps/admin/mark.js": here,
    "README.md": "# mono",
  });

  res = await owner.call(`/api/projects/${mono.id}`, json("PATCH", { builderConfig: { version: 1, repo: { root: "../elsewhere" } } }));
  r.check("an app folder outside the repository is refused", res.status === 400, show(res));
  res = await owner.call(`/api/projects/${mono.id}`, json("PATCH", { builderConfig: { version: 1, repo: { watch: ["../x/**"] } } }));
  r.check("so is a watched folder outside it", res.status === 400 && /esce dal repository/.test(res.body?.error ?? ""), show(res));

  res = await owner.call(
    `/api/projects/${mono.id}`,
    json("PATCH", {
      runtimeType: "custom",
      sourceType: "upload",
      builderConfig: {
        version: 1,
        commands: { build: "node mark.js built.txt", start: "node server.js", release: "node mark.js released.txt" },
        envFile: { enabled: true, path: ".env" },
        healthcheck: { enabled: false },
        repo: { root: "apps/web" },
      },
    })
  );
  r.check("the app's folder is saved with the rest of the contract", res.status === 200 && JSON.parse(res.body.builder_config).repo?.root === "apps/web", show(res));

  res = await owner.call(`/api/projects/${mono.id}/deploy`, json("POST", {}));
  r.check("a deploy starts", res.status === 202, show(res));
  await waitForDeploy(owner, mono.id, 120_000);
  const history = (await owner.call(`/api/projects/${mono.id}/logs`)).body;
  const log = (await owner.call(`/api/deployments/${history?.[0]?.id}`)).body?.build_log ?? "";

  const web = join(checkout, "apps", "web");
  r.check("the build ran in the app's folder", existsSync(join(web, "built.txt")) && readFileSync(join(web, "built.txt"), "utf8").endsWith(join("apps", "web")), log.slice(-800));
  r.check("so did the release command", existsSync(join(web, "released.txt")), log.slice(-800));
  r.check("and the .env file was written there", existsSync(join(web, ".env")) && !existsSync(join(checkout, ".env")));
  r.check("nothing of it at the root of the repository, nor in the other app", !existsSync(join(checkout, "built.txt")) && !existsSync(join(checkout, "apps", "admin", "built.txt")));
  r.check("the log names the folder", /App folder: apps\/web/.test(log), log.slice(0, 600));
  r.check("a runpanel.json in the folder can move neither the build nor the deploys, and says so", /Ignored repo\.root, repo\.watch from runpanel\.json/.test(log), log.slice(0, 900));
  res = await owner.call(`/api/projects/${mono.id}`);
  r.check("the settings can say the folder is there", res.body.app_root?.root === "apps/web" && res.body.app_root?.found === true, JSON.stringify(res.body.app_root));

  res = await owner.call(`/api/projects/${mono.id}`, json("PATCH", { builderConfig: { ...JSON.parse(res.body.builder_config), repo: { root: "apps/mobile" } } }));
  await owner.call(`/api/projects/${mono.id}/deploy`, json("POST", {}));
  await waitForDeploy(owner, mono.id, 120_000);
  const missing = (await owner.call(`/api/projects/${mono.id}/logs`)).body?.[0];
  r.check("a folder the files do not have fails the deploy before anything is built, saying which", missing?.status === "failed" && /La cartella dell'app «apps\/mobile» non c'è/.test(missing.error_message ?? ""), JSON.stringify(missing));
  res = await owner.call(`/api/projects/${mono.id}`);
  r.check("and the settings say it is missing", res.body.app_root?.found === false, JSON.stringify(res.body.app_root));
  res = await owner.call(`/api/deployments/${missing?.id}`);
  r.check("explained as such", res.body?.explanation?.code === "app-folder-missing", JSON.stringify(res.body?.explanation));

  // --- detection in a folder ------------------------------------------------------------------
  res = await owner.call("/api/projects/detect", json("POST", { source: "github", url: REPO, path: "apps/web" }));
  r.check("detection looks in the folder asked for", res.status === 200 && res.body.path === "apps/web" && res.body.detection?.recognised === true, show(res));
  res = await owner.call("/api/projects/detect", json("POST", { source: "github", url: REPO, path: "../etc" }));
  r.check("and refuses one outside the repository", res.status === 400, show(res));

  // --- the watched folders --------------------------------------------------------------------
  const store = await storeHandle(dataDir);
  if (!store) {
    r.check("the store can be reached to write a version online", false, "no handle on the store");
    return r.result();
  }
  res = await owner.call("/api/projects", json("POST", { name: "Shop" }));
  const shop = res.body;
  await owner.call(`/api/projects/${shop.id}`, json("PATCH", { sourceType: "github", sourceUrl: REPO, sourceBranch: "main", autoDeploy: true }));
  res = await owner.call(`/api/projects/${shop.id}`, json("PATCH", { builderConfig: { version: 1, repo: { watch: ["apps/web/**", "!**/*.md"] } } }));
  r.check("the watched folders are saved", res.status === 200 && JSON.parse(res.body.builder_config).repo?.watch?.length === 2, show(res));
  const now = new Date().toISOString();
  await store.run(
    "INSERT INTO deployments (id, project_id, trigger_type, commit_sha, commit_message, status, started_at, finished_at, error_message, start_cmd, artifact_dir) VALUES (?, ?, 'manual', ?, 'online', 'running', ?, ?, NULL, 'node server.js', ?)",
    ["online-row", shop.id, ONLINE, now, now, join(dataDir, "repos", shop.slug)]
  );

  const secret = (await owner.call(`/api/projects/${shop.id}`)).body.webhook_secret;
  const deliver = (payload, event = "push") => {
    const body = JSON.stringify(payload);
    return owner.call(`/api/webhooks/github/${shop.id}`, {
      method: "POST",
      headers: { "x-github-event": event, "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") },
      body,
    });
  };
  const push = (sha, files, over = {}) =>
    deliver({
      ref: "refs/heads/main",
      before: ONLINE,
      after: sha,
      forced: false,
      head_commit: { id: sha, message: `Change ${sha.slice(0, 3)}` },
      commits: [{ id: sha, added: [], modified: files, removed: [] }],
      sender: { login: "ada" },
      ...over,
    });
  const row = async (id) => (await owner.call(`/api/deployments/${id}`)).body;

  res = await push(SHA("1"), ["apps/admin/src/x.ts", "apps/web/README.md"]);
  const skipped = res.body?.deploymentId;
  r.check("a push that touches only what is not watched is not deployed", res.status === 200 && res.body?.message === "No watched path changed" && typeof skipped === "string", show(res));
  let d = await row(skipped);
  r.check("it is a skipped row, with the reason", d?.status === "skipped" && d.error_message === "Il push non tocca apps/web/** (2 file cambiati, es. apps/admin/src/x.ts)", JSON.stringify(d).slice(0, 400));
  r.check("its log has the rules, the files and where they came from", /Regole: apps\/web\/\*\*, !\*\*\/\*\.md/.test(d?.build_log ?? "") && /dal webhook/.test(d?.build_log ?? "") && /apps\/admin\/src\/x\.ts/.test(d?.build_log ?? ""), d?.build_log);
  const deliveries = (await owner.call(`/api/projects/${shop.id}/webhook`)).body?.deliveries ?? [];
  r.check("the delivery reads as ignored, with the reason", deliveries[0]?.status === "ignored" && deliveries[0]?.summary?.reason === "no watched path changed", JSON.stringify(deliveries[0]));
  res = await owner.call(`/api/projects/${shop.id}`);
  r.check("a skipped push is not a deploy, and nothing is deploying", res.body.status === "stopped" && res.body.last_deployment?.id === "online-row", show(res));

  res = await push(SHA("2"), ["apps/web/src/page.tsx"]);
  const deployed = res.body?.deploymentId;
  r.check("a push that touches the app's folder deploys", res.body?.message === "Deploy triggered" && typeof deployed === "string", show(res));
  await waitForDeploy(owner, shop.id, 120_000);
  d = await row(deployed);
  r.check("its log says why it went", /Il push tocca apps\/web\/\*\* \(1 file cambiato, es\. apps\/web\/src\/page\.tsx\)/.test(d?.build_log ?? "") && /--- Fetching source ---/.test(d?.build_log ?? ""), (d?.build_log ?? "").slice(0, 600));

  fake.compare.set(`${ONLINE}...${SHA("3")}`, { status: "ahead", files: [{ filename: "apps/admin/y.ts" }, { filename: "docs/z.md" }] });
  res = await push(SHA("3"), ["docs/z.md"], { before: SHA("2") });
  d = await row(res.body?.deploymentId);
  r.check("a push that does not start from the version online is compared on GitHub", d?.status === "skipped" && /dal confronto su GitHub/.test(d?.build_log ?? "") && fake.seen.includes(`GET /repos/runpanel-test/does-not-exist/compare/${ONLINE}...${SHA("3")}`), JSON.stringify(d).slice(0, 300));

  fake.compare.set(`${ONLINE}...${SHA("4")}`, { status: "diverged", files: [{ filename: "apps/admin/y.ts" }] });
  res = await push(SHA("4"), ["apps/admin/y.ts"], { forced: true });
  r.check("a forced push whose history diverged deploys anyway", res.body?.message === "Deploy triggered", show(res));
  await waitForDeploy(owner, shop.id, 120_000);
  d = await row(res.body?.deploymentId);
  r.check("saying why", /Non so quali file cambiano \(la storia del branch non segue più la versione online\)/.test(d?.build_log ?? ""), (d?.build_log ?? "").slice(0, 600));

  res = await push(SHA("5"), ["apps/admin/y.ts"], { before: SHA("4") });
  r.check("a comparison GitHub refuses deploys too", res.body?.message === "Deploy triggered", show(res));
  await waitForDeploy(owner, shop.id, 120_000);
  d = await row(res.body?.deploymentId);
  r.check("with GitHub's answer in the log", /GitHub ha risposto 404 al confronto/.test(d?.build_log ?? ""), (d?.build_log ?? "").slice(0, 600));

  res = await owner.call(`/api/projects/${shop.id}/deploy`, json("POST", {}));
  r.check("a deploy by hand starts whatever the watched folders say", res.status === 202 && res.body?.status === "pending", show(res));
  await waitForDeploy(owner, shop.id, 120_000);

  // --- previews ------------------------------------------------------------------------------------
  await store.run("UPDATE projects SET preview_settings = ? WHERE id = ?", [JSON.stringify({ enabled: true, maxPreviews: 2, idleDays: 7, domainId: null, commitStatus: false }), shop.id]);
  const BASE = SHA("6");
  const pull = (number, head, action = "opened") => ({
    action,
    number,
    pull_request: {
      number,
      state: "open",
      title: `PR ${number}`,
      html_url: `${REPO}/pull/${number}`,
      user: { login: "ada" },
      merged: false,
      head: { sha: head, ref: `feature/${number}`, repo: { full_name: "runpanel-test/does-not-exist" } },
      base: { sha: BASE, ref: "main", repo: { full_name: "runpanel-test/does-not-exist" } },
    },
  });
  fake.compare.set(`${BASE}...${SHA("7")}`, { status: "diverged", files: [{ filename: "apps/admin/z.ts" }] });
  res = await deliver(pull(3, SHA("7")), "pull_request");
  r.check("a pull request that touches nothing watched makes no preview", /no watched path changed/.test(res.body?.message ?? ""), show(res));
  let previews = (await owner.call(`/api/projects/${shop.id}/previews`)).body?.previews ?? [];
  r.check("it is known, without a project", previews.find((p) => p.prNumber === 3)?.project === null, JSON.stringify(previews));
  fake.compare.set(`${BASE}...${SHA("8")}`, { status: "diverged", files: [{ filename: "apps/web/z.ts" }] });
  res = await deliver(pull(3, SHA("8"), "synchronize"), "pull_request");
  r.check("one that touches the app's folder has its preview", res.body?.message === "Preview created", show(res));
  previews = (await owner.call(`/api/projects/${shop.id}/previews`)).body?.previews ?? [];
  const p3 = previews.find((p) => p.prNumber === 3);
  if (p3?.project?.id) await waitForDeploy(owner, p3.project.id, 120_000);
  r.check("with its project", Boolean(p3?.project?.id), JSON.stringify(p3));

  await sleep(200);
  await store.close();
  return r.result();
}
