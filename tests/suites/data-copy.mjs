import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * «Copia i dati da produzione» over HTTP, without Docker: who may see, save,
 * preview and start a copy; the guards that refuse a destination of
 * production, of no project, of another project, of an older version or
 * another engine, from the API itself; the 400s and 409s; a copy that starts
 * and stops at its own check because no database answers, having touched
 * nothing; the activity log; and the trash, which answers 410.
 *
 * Databases are rows written straight into the store, as in `environments`:
 * their containers do not exist, which is what makes every read of them fail
 * here. The copy on real databases — dumps, rules, restores, checksums of
 * production before and after — is the Docker part, `data-copy` with Docker.
 */
export const meta = { name: "data-copy", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const REPO = "https://github.com/runpanel-test/does-not-exist";
const SECRET_VALUE = "prod-secret-dcsuite";

function seal(secretHex, text) {
  const key = Buffer.from(secretHex, "hex").subarray(0, 32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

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

async function invite(owner, base, email, password) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  return { id, account };
}

export async function run({ base, dataDir }) {
  const r = createReporter("data-copy");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "data-copy-suite-pw" }));
  const store = await storeHandle(dataDir);
  if (!store) {
    r.check("a handle on the store, to give the projects databases", false, "no store handle");
    return r.result();
  }

  // --- a production, its staging, and another project ----------------------------------------
  let res = await owner.call("/api/projects", json("POST", { name: "Shop" }));
  const prod = res.body;
  await owner.call(`/api/projects/${prod.id}`, json("PATCH", { sourceType: "github", sourceUrl: REPO, sourceBranch: "main", runtimeType: "docker", port: 3000 }));
  res = await owner.call(`/api/projects/${prod.id}/environments`, json("POST", { kind: "staging", branch: "develop" }));
  const staging = res.body;
  r.check("production has a staging", res.status === 201 && staging?.environment_of === prod.id, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  res = await owner.call("/api/projects", json("POST", { name: "Blog" }));
  const other = res.body;

  const secret = readFileSync(join(dataDir, ".secret"), "utf8").trim();
  const now = new Date().toISOString();
  const service = (id, name, type, version, projectId, port) =>
    store.run(
      "INSERT INTO services (id, name, type, version, status, port, credentials, config, project_id, inject_env, created_at, updated_at, container_name) VALUES (?, ?, ?, ?, 'running', ?, ?, '{}', ?, 1, ?, ?, ?)",
      [id, name, type, version, port, seal(secret, JSON.stringify({ user: "shop", password: SECRET_VALUE, database: "shop" })), projectId, now, now, `runpanel-dcsuite-${id}`]
    );
  await service("dc-prod-pg", "main", "postgresql", "16", prod.id, 56001);
  await service("dc-prod-redis", "cache", "redis", "7", prod.id, 56002);
  await service("dc-stg-pg", "main", "postgresql", "17", staging.id, 56003);
  await service("dc-stg-old", "old", "postgresql", "15", staging.id, 56004);
  await service("dc-stg-mysql", "my", "mysql", "9", staging.id, 56005);
  await service("dc-stg-redis", "cache", "redis", "7", staging.id, 56006);
  await service("dc-loose", "loose", "postgresql", "17", null, 56007);
  await service("dc-other", "blogdb", "postgresql", "17", other.id, 56008);

  // --- what the dialog opens on ------------------------------------------------------------------
  res = await owner.call(`/api/projects/${prod.id}/data-copy`);
  r.check("production itself receives nothing: it says why", res.status === 200 && /mai dalla produzione/.test(res.body?.blocker ?? ""), `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  const view = res.body;
  r.check("a staging lists production's databases as sources", res.status === 200 && view?.blocker === null && view?.sources?.map((s) => s.id).sort().join() === "dc-prod-pg,dc-prod-redis", JSON.stringify(view?.sources));
  r.check(
    "and only its own as destinations: never production's, one without a project or another project's",
    view?.targets?.map((t) => t.id).sort().join() === "dc-stg-mysql,dc-stg-old,dc-stg-pg,dc-stg-redis",
    JSON.stringify(view?.targets?.map((t) => t.id))
  );
  r.check("rules apply to PostgreSQL, not to Redis", view?.sources?.find((s) => s.id === "dc-prod-pg")?.rulesApply === true && view?.sources?.find((s) => s.id === "dc-prod-redis")?.rulesApply === false);
  r.check(
    "the database each app uses, none for Redis, never a password",
    view?.sources?.find((s) => s.id === "dc-prod-pg")?.database === "shop" &&
      view?.sources?.find((s) => s.id === "dc-prod-redis")?.database === null &&
      !JSON.stringify(view).includes(SECRET_VALUE),
    JSON.stringify(view?.sources)
  );

  // --- the rules ------------------------------------------------------------------------------------
  const rules = [
    { table: "users", column: "email", action: "email" },
    { table: "users", column: "name", action: "name" },
    { table: "orders", action: "remove", condition: { column: "status", op: "=", value: "test" } },
  ];
  res = await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-pg", rules: [...rules, { table: "users", column: "phone", action: "remove" }] }));
  r.check("a wrong rule is refused, by its number", res.status === 400 && res.body?.problems?.[0]?.index === 3, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-stg-pg", rules }));
  r.check("rules are for production's databases only", res.status === 404, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-redis", rules }));
  r.check("and not for Redis, copied as it is", res.status === 400 && res.body?.code === "no_rules", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-pg", database: "shop; DROP", rules }));
  r.check("a database name outside letters, digits and _ is refused", res.status === 400, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-pg", rules }));
  const hash = res.body?.hash;
  r.check("a good set is saved, for the app's database", res.status === 200 && res.body?.database === "shop" && res.body?.rules?.length === 3 && typeof hash === "string", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  r.check("and read back, production's", res.body?.ruleSets?.[0]?.serviceId === "dc-prod-pg" && res.body?.ruleSets?.[0]?.hash === hash && res.body.ruleSets[0].rules[0].schema === "public", JSON.stringify(res.body?.ruleSets));

  // --- the guards, from the API ---------------------------------------------------------------------
  const choice = (sourceId, targetId, extra = {}) => ({ sourceId, targetId, ...extra });
  const guarded = [
    ["a destination of production", choice("dc-prod-pg", "dc-prod-pg"), /non scrive mai in produzione|stesso database/],
    ["a destination with no project", choice("dc-prod-pg", "dc-loose"), /senza progetto/],
    ["a destination of another project", choice("dc-prod-pg", "dc-other"), /non è un database di questo ambiente/],
    ["a source that is not production's", choice("dc-stg-old", "dc-stg-pg"), /non è un database della produzione/],
    ["an older version", choice("dc-prod-pg", "dc-stg-old"), /stessa versione o una più nuova/],
    ["another engine", choice("dc-prod-pg", "dc-stg-mysql"), /stesso tipo/],
  ];
  for (const [what, body, pattern] of guarded) {
    res = await owner.call(`/api/projects/${staging.id}/data-copy/preview`, json("POST", body));
    r.check(`preview: ${what} is refused`, res.status === 400 && res.body?.code === "refused" && pattern.test(res.body?.error ?? ""), `${res.status} ${JSON.stringify(res.body)}`);
    res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...body, confirm: staging.name }));
    r.check(`copy: ${what} is refused`, res.status === 400 && res.body?.code === "refused", `${res.status} ${JSON.stringify(res.body)}`);
  }
  res = await owner.call(`/api/projects/${prod.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-prod-pg"), confirm: prod.name }));
  r.check("asked of production, a copy is refused before any database is looked at", res.status === 409 && res.body?.code === "not_environment", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/preview`, json("POST", choice("dc-prod-pg", "nope")));
  r.check("a database that does not exist is a 404", res.status === 404, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/preview`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), targetDatabase: "postgres" }));
  r.check("a system database is never a destination", res.status === 400 && res.body?.code === "database", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy/preview`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), rules: [{ table: "users", action: "email" }] }));
  r.check("rules being tried are checked like saved ones", res.status === 400 && res.body?.problems?.[0]?.index === 0, `${res.status} ${JSON.stringify(res.body)}`);

  // Production's container does not exist here: the preview says it is stopped, having read nothing.
  res = await owner.call(`/api/projects/${staging.id}/data-copy/preview`, json("POST", choice("dc-prod-pg", "dc-stg-pg")));
  r.check("a preview of a database that does not answer is a clean refusal", res.status === 409 && res.body?.code === "unreachable" && /fermo/.test(res.body?.error ?? ""), `${res.status} ${JSON.stringify(res.body)}`);

  // --- starting one ---------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), confirm: "Shop" }));
  r.check("the environment's name has to be typed", res.status === 400 && res.body?.code === "confirm", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), confirm: staging.name, rulesHash: "0000000000000000" }));
  r.check("rules changed since the preview are refused, with the current fingerprint", res.status === 409 && res.body?.code === "rules_changed" && res.body?.rulesHash === hash, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-redis", "dc-stg-redis"), confirm: staging.name }));
  r.check("Redis is copied as it is only when that is confirmed", res.status === 400 && res.body?.code === "plain_required", `${res.status} ${JSON.stringify(res.body)}`);

  res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), confirm: staging.name, rulesHash: hash }));
  const copyId = res.body?.copyId;
  r.check("a copy starts: 202 and its id", res.status === 202 && typeof copyId === "string", `${res.status} ${JSON.stringify(res.body)}`);
  let copy = null;
  for (let i = 0; i < 60; i++) {
    copy = (await owner.call(`/api/projects/${staging.id}/data-copy/${copyId}`)).body;
    if (copy?.status && copy.status !== "running") break;
    await sleep(250);
  }
  r.check(
    "with no database answering it stops at its own check, before reading or writing anything",
    copy?.status === "failed" && copy?.phase === "check" && /fermo/.test(copy?.error ?? "") && !/svuotato/.test(copy?.error ?? ""),
    JSON.stringify(copy)
  );
  r.check("its counts name no value", copy?.counts?.rules?.length === 3 && !JSON.stringify(copy).includes(SECRET_VALUE), JSON.stringify(copy?.counts));
  res = await owner.call(`/api/projects/${staging.id}/data-copy/${copyId}?log=1`);
  r.check("its log says where it stopped", typeof res.body?.log === "string" && /ERRORE/.test(res.body.log) && !res.body.log.includes(SECRET_VALUE), JSON.stringify(res.body?.log));
  res = await owner.call(`/api/projects/${staging.id}/data-copy/${copyId}`, { method: "DELETE" });
  r.check("a copy that ended cannot be cancelled", res.status === 409 && res.body?.code === "not_running", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${prod.id}/data-copy/${copyId}`);
  r.check("a copy is read only from its environment", res.status === 404, String(res.status));
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  r.check("the dialog lists it", res.body?.copies?.[0]?.id === copyId && res.body?.copies?.[0]?.sourceName === "main", JSON.stringify(res.body?.copies?.[0]));

  res = await owner.call(`/api/audit?action=data-copy.rules&scope=project&scopeId=${prod.id}`);
  r.check("saving rules is in the activity log, on production, without values", res.body?.entries?.length >= 1 && /3 regole/.test(res.body.entries[0].detail ?? ""), JSON.stringify(res.body?.entries?.[0]));
  res = await owner.call(`/api/audit?action=data-copy.start&scope=project&scopeId=${staging.id}`);
  r.check("starting one too, on the environment", res.body?.entries?.length === 1 && /«main» → «main»/.test(res.body.entries[0].detail ?? ""), JSON.stringify(res.body?.entries));
  let finished = null;
  for (let i = 0; i < 20 && !finished; i++) {
    finished = (await owner.call(`/api/audit?action=data-copy.finish&scope=project&scopeId=${staging.id}`)).body?.entries?.[0] ?? null;
    if (!finished) await sleep(250);
  }
  r.check("and its end", /non riuscita/.test(finished?.detail ?? ""), JSON.stringify(finished));

  // --- the rules travel with production's configuration -----------------------------------------------
  res = await owner.call("/api/backups/runs", json("POST", { targets: [{ kind: "project", id: prod.id, include: ["config"] }] }));
  const runId = res.body?.runId;
  let backup = null;
  for (let i = 0; i < 240 && runId; i++) {
    backup = (await owner.call(`/api/backups/runs/${runId}`)).body;
    if (backup?.status && backup.status !== "running") break;
    await sleep(500);
  }
  const config = backup?.artifacts?.find((artifact) => artifact.kind === "project-config");
  r.check("production's configuration is backed up", backup?.status === "success" && Boolean(config), `${backup?.status} ${backup?.errorMessage}`);
  await owner.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-pg", rules: [] }));
  res = await owner.call("/api/backups/restore", json("POST", { runId, confirm: config?.refName ?? "", skipSafetyBackup: true, targets: [{ artifactId: config?.id, action: "restore" }] }));
  const restoreId = res.body?.restoreId;
  let restored = null;
  for (let i = 0; i < 240 && restoreId; i++) {
    restored = (await owner.call(`/api/backups/restore/${restoreId}`)).body;
    if (restored?.status && restored.status !== "running") break;
    await sleep(500);
  }
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  r.check(
    "and restoring it brings the rules back, as they were",
    restored?.status === "success" && res.body?.ruleSets?.[0]?.hash === hash && res.body.ruleSets[0].rules.length === 3,
    `${restored?.status} ${restored?.errorMessage ?? ""} ${JSON.stringify(res.body?.ruleSets)}`
  );

  // --- who may ----------------------------------------------------------------------------------------
  const viewer = await invite(owner, base, "viewer@runpanel.test", "viewer-password-1");
  await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: prod.id, level: "read", terminal: false }] } }));
  res = await viewer.account.call(`/api/projects/${staging.id}/data-copy`);
  r.check("reading production does not open the copy", res.status === 403, String(res.status));
  res = await viewer.account.call(`/api/projects/${staging.id}/data-copy/rules`, json("PUT", { serviceId: "dc-prod-pg", rules: [] }));
  r.check("nor change its rules", res.status === 403, String(res.status));

  const manager = await invite(owner, base, "manager@runpanel.test", "manager-password-1");
  await owner.call(`/api/users/${manager.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: prod.id, level: "manage", terminal: false }] } }));
  res = await manager.account.call(`/api/projects/${staging.id}/data-copy`);
  r.check("whoever manages production opens it from staging", res.status === 200 && res.body?.sources?.length === 2, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  res = await manager.account.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), confirm: staging.name, rulesHash: hash }));
  r.check("but copying reads production: without its console, 403", res.status === 403 && /console/.test(res.body?.error ?? ""), `${res.status} ${JSON.stringify(res.body)}`);

  const elsewhere = await invite(owner, base, "elsewhere@runpanel.test", "elsewhere-password-1");
  await owner.call(`/api/users/${elsewhere.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: other.id, level: "manage", terminal: true }] } }));
  res = await elsewhere.account.call(`/api/projects/${staging.id}/data-copy`);
  r.check("whoever cannot see production does not learn the staging exists", res.status === 404, String(res.status));

  // --- the largest copy a server takes ---------------------------------------------------------------------
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  r.check("10 GB unless the owner says otherwise", res.body?.limit?.maxBytes === 10 * 1024 ** 3 && res.body?.limit?.canChange === true, JSON.stringify(res.body?.limit));
  res = await owner.call("/api/settings", json("PUT", { preferences: { data_copy_max_gb: "7" } }));
  r.check("only the sizes offered", res.status === 400, String(res.status));
  res = await manager.account.call("/api/settings", json("PUT", { preferences: { data_copy_max_gb: "1" } }));
  r.check("and only by the owner", res.status === 403, String(res.status));
  await owner.call("/api/settings", json("PUT", { preferences: { data_copy_max_gb: "20" } }));
  res = await manager.account.call(`/api/projects/${staging.id}/data-copy`);
  r.check("the owner's choice applies", res.body?.limit?.maxBytes === 20 * 1024 ** 3 && res.body?.limit?.canChange === false, JSON.stringify(res.body?.limit));

  // --- the trash ----------------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${staging.id}`, { method: "DELETE" });
  r.check("the staging goes into the trash", res.status === 200 && res.body?.trashed === true, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`);
  r.check("a staging in the trash answers 410", res.status === 410 && res.body?.code === "in_trash", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call(`/api/projects/${staging.id}/data-copy`, json("POST", { ...choice("dc-prod-pg", "dc-stg-pg"), confirm: staging.name }));
  r.check("and starts no copy", res.status === 410, String(res.status));

  await store.close();
  return r.result();
}
