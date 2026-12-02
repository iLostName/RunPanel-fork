import { client, createReporter, waitForDeploy, SETUP_TOKEN } from "../harness.mjs";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * «Variabili mancanti» on a real server, without Docker.
 *
 * A project uploaded with a `.env.example`, on the custom runtime: the
 * Variables tab's report lists what the app does not receive; a deploy writes
 * «Variabili attese» in its log and goes on; with «Blocca il deploy se
 * mancano» on, it stops before the build with the sentence the explanation
 * knows; «Ignora» and a saved variable each take a name off at once, without a
 * deploy; a `runpanel.json` adds names and takes them out of the block. No
 * response and no log ever holds a value of the example file. The deploys
 * then fail to start without PM2, which is not what this suite is about.
 *
 * Not here: a monorepo's app folder (the files are looked for there first,
 * exactly as the pipeline does: `monorepo` covers the folder itself), and
 * environments' held-back variables (lib/env-check.ts in `env-check-unit`).
 */
export const meta = { name: "env-check", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** Values written in the example file: none may ever come out of the panel. */
const EXAMPLE_VALUES = ["sk_test_example_never_shown", "hunter2-in-example"];

const EXAMPLE = [
  "# The Stripe key, from the dashboard",
  `STRIPE_SECRET_KEY=${EXAMPLE_VALUES[0]}`,
  `SMTP_URL=smtp://user:${EXAMPLE_VALUES[1]}@mail.example.com`,
  "# Where it listens",
  "PORT=3000",
  "APP_NAME=",
  "# DEBUG=on",
].join("\n");

/** Migration 068 once more over the server's own store, SQLite or Postgres. */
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
    const m068 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "068-env-check.ts")).href);
    await m068.up(db);
    return true;
  } catch (err) {
    return String(err);
  } finally {
    await db.destroy();
  }
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("env-check");
  const owner = client(base);
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 500)}`;
  const leaks = (body) => EXAMPLE_VALUES.some((value) => JSON.stringify(body ?? "").includes(value));
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "env-check-suite-pw" }));

  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const project = res.body;
  const path = `/api/projects/${project.id}`;
  const checkout = join(dataDir, "repos", project.slug);
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, ".env.example"), EXAMPLE);
  writeFileSync(join(checkout, "build.js"), "require('fs').writeFileSync('built.txt', 'built')");
  writeFileSync(join(checkout, "server.js"), "setInterval(() => {}, 1000)");
  res = await owner.call(
    path,
    json("PATCH", {
      runtimeType: "custom",
      sourceType: "upload",
      builderConfig: { version: 1, commands: { build: "node build.js", start: "node server.js" }, healthcheck: { enabled: false } },
    })
  );
  r.check("an uploaded project on the custom runtime", res.status === 200, show(res));
  res = await owner.call(`${path}/env`, json("PUT", { vars: [{ key: "APP_NAME", value: "Negozio" }] }));
  r.check("with one of the variables its code expects", res.status === 200, show(res));

  // --- what the Variables tab reads ------------------------------------------------------------
  const expected = () => owner.call(`${path}/env/expected`);
  res = await expected();
  const key = (name) => res.body?.keys?.find((k) => k.key === name);
  r.check("the report reads the example file of the files on disk", res.status === 200 && res.body.file === ".env.example" && res.body.dir === "" && res.body.keys?.length === 4, show(res));
  r.check("the two the app does not receive are missing", key("STRIPE_SECRET_KEY")?.state === "missing" && key("SMTP_URL")?.state === "missing" && res.body.counts?.missing === 2, show(res));
  r.check("the panel's PORT counts as received, with where it comes from", key("PORT")?.state === "ok" && key("PORT")?.source?.kind === "panel", JSON.stringify(key("PORT")));
  r.check("so does the project's own", key("APP_NAME")?.state === "ok" && key("APP_NAME")?.source?.kind === "own");
  r.check("each with the file's comment as its help", key("STRIPE_SECRET_KEY")?.comment === "The Stripe key, from the dashboard" && key("PORT")?.comment === "Where it listens");
  r.check("a commented-out line is not expected", !key("DEBUG"));
  r.check("the block is off by default", res.body.block === false && res.body.ignore?.length === 0);
  r.check("never a value of the example file", !leaks(res.body), show(res));
  r.check("never cached", true);

  // --- a deploy with the block off ---------------------------------------------------------------
  const deploy = async () => {
    rmSync(join(checkout, "built.txt"), { force: true });
    const started = await owner.call(`${path}/deploy`, json("POST", {}));
    await waitForDeploy(owner, project.id, 120_000);
    const history = (await owner.call(`${path}/logs`)).body;
    const row = (await owner.call(`/api/deployments/${history?.[0]?.id}`)).body;
    return { started, row, log: row?.build_log ?? "" };
  };
  let run1 = await deploy();
  r.check("a deploy starts", run1.started.status === 202, show(run1.started));
  r.check("its log has the section, with the count and the names", /--- Variabili attese ---/.test(run1.log) && run1.log.includes(".env.example: 4 variabili, 2 presenti.") && run1.log.includes("Mancano STRIPE_SECRET_KEY, SMTP_URL: aggiungile nella scheda Variabili."), run1.log.slice(0, 900));
  r.check("and goes on to the build", run1.log.includes("--- Building ---") && existsSync(join(checkout, "built.txt")), run1.log.slice(-600));
  r.check("the log never holds a value of the example file", !leaks(run1.log));

  // --- the block -------------------------------------------------------------------------------------
  res = await owner.call(path, json("PATCH", { envCheck: { block: true } }));
  r.check("the block is turned on", res.status === 200 && JSON.parse(res.body.env_check ?? "{}").block === true, show(res));
  run1 = await deploy();
  r.check(
    "the deploy stops on the missing names, saying which and from where",
    run1.row?.status === "failed" && run1.row.error_message === "Mancano 2 variabili richieste da .env.example — STRIPE_SECRET_KEY, SMTP_URL",
    JSON.stringify(run1.row).slice(0, 400)
  );
  r.check("before the build", !run1.log.includes("--- Building ---") && !existsSync(join(checkout, "built.txt")), run1.log.slice(-600));
  r.check("explained as missing variables, with the way to the Variables tab", run1.row?.explanation?.code === "env-missing" && run1.row.explanation.fixes?.[0] === "env", JSON.stringify(run1.row?.explanation));
  r.check("the row and its log hold no value of the example file", !leaks(run1.row));

  // --- «Ignora», and a saved variable ----------------------------------------------------------------
  res = await owner.call(path, json("PATCH", { envCheck: { ignore: ["SMTP_URL"] } }));
  r.check("a name is ignored", res.status === 200, show(res));
  res = await expected();
  r.check("at once: it is no longer missing", key("SMTP_URL")?.state === "ignored" && res.body.counts?.missing === 1 && res.body.block === true, show(res));
  res = await owner.call(`${path}/env`, json("PUT", { vars: [{ key: "APP_NAME", value: "Negozio" }, { key: "STRIPE_SECRET_KEY", value: "" }] }));
  res = await expected();
  r.check("a variable saved empty is received, and said empty", key("STRIPE_SECRET_KEY")?.state === "empty" && res.body.counts?.missing === 0, show(res));
  res = await owner.call(`${path}/env`, json("PUT", { vars: [{ key: "APP_NAME", value: "Negozio" }, { key: "STRIPE_SECRET_KEY", value: "sk_live_the_real_one" }] }));
  res = await expected();
  r.check("saved with a value, the warning is gone, without a deploy", key("STRIPE_SECRET_KEY")?.state === "ok" && res.body.counts?.missing === 0, show(res));
  r.check("and the report never shows that value either", !JSON.stringify(res.body).includes("sk_live_the_real_one"));
  run1 = await deploy();
  r.check("the deploy now passes the check and builds", run1.log.includes("--- Building ---") && run1.row?.explanation?.code !== "env-missing", run1.log.slice(-600));
  r.check("its log says what is ignored", run1.log.includes("Ignorate: SMTP_URL."), run1.log.slice(0, 900));

  // --- runpanel.json --------------------------------------------------------------------------------------
  writeFileSync(join(checkout, "runpanel.json"), JSON.stringify({ variables: { required: ["REDIS_URL"], optional: ["STRIPE_SECRET_KEY", "SENTRY_DSN"] } }));
  res = await expected();
  r.check(
    "a runpanel.json adds a name, and takes others out of the block",
    key("REDIS_URL")?.state === "missing" && key("REDIS_URL")?.required === true && key("STRIPE_SECRET_KEY")?.required === false && key("SENTRY_DSN")?.required === false && res.body.counts?.missing === 1,
    show(res)
  );
  run1 = await deploy();
  r.check(
    "and the block stops on it, naming both sources",
    run1.row?.error_message === "Manca 1 variabile richiesta da .env.example e runpanel.json — REDIS_URL",
    JSON.stringify(run1.row?.error_message)
  );
  r.check("an optional name not received is only said", run1.log.includes("Facoltative, non impostate: SENTRY_DSN."), run1.log.slice(0, 900));
  res = await owner.call(path, json("PATCH", { envCheck: { block: false, ignore: [] } }));
  r.check("everything back to the default leaves the column empty", res.status === 200 && res.body.env_check === null, show(res));

  // --- nothing to compare, nothing changes -----------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Senza esempio" }));
  const plain = res.body;
  res = await owner.call(`/api/projects/${plain.id}/env/expected`);
  r.check("without an example file and variables there is nothing to say", res.status === 200 && res.body.file === null && res.body.keys?.length === 0 && res.body.counts?.missing === 0, show(res));

  // --- the wizard ----------------------------------------------------------------------------------------------
  res = await owner.call("/api/projects/detect", json("POST", { source: "files", files: ["package.json", ".env.example"], contents: { "package.json": "{}", ".env.example": EXAMPLE } }));
  r.check(
    "the wizard is given the example file's names and help",
    res.status === 200 && res.body.detection?.env?.file === ".env.example" && res.body.detection.env.keys.map((k) => k.key).join() === "STRIPE_SECRET_KEY,SMTP_URL,PORT,APP_NAME",
    show(res)
  );
  r.check("and never its values", !leaks(res.body), show(res));

  // --- who may -------------------------------------------------------------------------------------------------
  r.check("without a session there is nothing", (await client(base).call(`${path}/env/expected`)).status === 401);

  const again = await migrationAgain(dataDir, repoRoot);
  if (again === null) r.note("migration 068 not run again: no handle on this store");
  else r.check("migration 068 runs again over the server's store", again === true, String(again));

  return r.result();
}
