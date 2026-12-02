import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * «Variabili mancanti», the rules (lib/env-check.ts): which names the code
 * expects, from the example file and the contract's `variables`, against the
 * names the app receives; the setting as stored; the sentences of the deploy
 * log and of the error that stops a deploy. And migration 068 twice over the
 * same store. Names only, everywhere: no value of the example file or of a
 * variable ever reaches what these functions return.
 */
export const meta = { name: "env-check-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("env-check-unit");
  const check = await import(pathToFileURL(join(repoRoot, "lib", "env-check.ts")).href);
  const { parseDotenv } = await import(pathToFileURL(join(repoRoot, "lib", "dotenv-parse.ts")).href);
  const { explainDeployError } = await import(pathToFileURL(join(repoRoot, "lib", "deploy-explain.ts")).href);
  const none = { required: [], optional: [] };

  // --- the example file -------------------------------------------------------------
  const file = "# The Stripe key\nSTRIPE_SECRET_KEY=sk_test_example_value\nSMTP_URL=smtp://user:hunter22@mail\n# DEBUG=1\nPORT=3000\nNODE_ENV=production\n";
  const keys = check.exampleKeys(parseDotenv(file));
  r.check("the example file's names, in order, with their help", keys.map((k) => k.key).join() === "STRIPE_SECRET_KEY,SMTP_URL,PORT,NODE_ENV" && keys[0].comment === "The Stripe key" && keys[1].comment === null, JSON.stringify(keys));
  r.check("a commented-out line does not count", !keys.some((k) => k.key === "DEBUG"));
  r.check("and nothing of the values comes with them", !JSON.stringify(keys).includes("sk_test") && !JSON.stringify(keys).includes("hunter22"));
  const big = check.exampleText(`A=1\n${"B=2\n".repeat(20_000)}`);
  r.check("at most 64 KB of the file, cut at a whole line", big.truncated && big.text.length <= check.EXAMPLE_MAX_BYTES && big.text.endsWith("B=2"), String(big.text.length));
  const many = check.exampleKeys(parseDotenv(Array.from({ length: 600 }, (_, i) => `V${i}=`).join("\n")));
  r.check("and at most 500 names", many.length === check.EXAMPLE_MAX_KEYS);
  r.check("the files looked for, in order", check.EXAMPLE_FILES.join() === ".env.example,.env.sample,.env.template");

  // --- what is expected -----------------------------------------------------------------
  const expected = check.expectedVars({ exampleKeys: keys, contract: { required: ["REDIS_URL", "PORT"], optional: ["SMTP_URL", "SENTRY_DSN"] }, ignore: ["NODE_ENV"] });
  r.check(
    "the file's names, then the contract's own",
    expected.map((v) => v.key).join() === "STRIPE_SECRET_KEY,SMTP_URL,PORT,NODE_ENV,REDIS_URL,SENTRY_DSN",
    expected.map((v) => v.key).join()
  );
  r.check("variables.optional takes a name out of the block, the file's too", expected.find((v) => v.key === "SMTP_URL").required === false && expected.find((v) => v.key === "SENTRY_DSN").required === false);
  r.check("variables.required adds a name", expected.find((v) => v.key === "REDIS_URL")?.required === true && expected.find((v) => v.key === "REDIS_URL").from === "contract");
  r.check("a name in both is listed once, where the file has it", expected.filter((v) => v.key === "PORT").length === 1 && expected.find((v) => v.key === "PORT").from === "example");
  r.check("«Ignora» is marked", expected.find((v) => v.key === "NODE_ENV").ignored === true);
  r.check("a name that is not one is skipped", check.expectedVars({ exampleKeys: [], contract: { required: ["not a name", "OK"], optional: [] }, ignore: [] }).map((v) => v.key).join() === "OK");
  r.check("without a file and without variables, nothing is expected", check.expectedVars({ exampleKeys: [], contract: none, ignore: ["X"] }).length === 0);

  // --- against what the app receives -------------------------------------------------------
  const provided = new Map([
    ["PORT", { empty: false }],
    ["STRIPE_SECRET_KEY", { empty: true }],
    ["SENTRY_DSN", { empty: false }],
  ]);
  const c = check.compareVars(expected, provided);
  r.check("a required name not received is missing", c.missing.join() === "REDIS_URL", JSON.stringify(c));
  r.check("one received empty is said, apart", c.empty.join() === "STRIPE_SECRET_KEY");
  r.check("an optional one not received is not missing", c.optional.join() === "SMTP_URL" && !c.missing.includes("SMTP_URL"));
  r.check("an ignored one not received is not missing", c.ignored.join() === "NODE_ENV");
  r.check("received is fine, optional or not", c.ok.join() === "PORT,SENTRY_DSN");
  r.check("each name has one state", check.stateOf("REDIS_URL", c) === "missing" && check.stateOf("STRIPE_SECRET_KEY", c) === "empty" && check.stateOf("NODE_ENV", c) === "ignored" && check.stateOf("PORT", c) === "ok");
  const withheld = check.compareVars(check.expectedVars({ exampleKeys: [{ key: "DATABASE_URL", comment: null }], contract: none, ignore: [] }), new Map(), new Set(["DATABASE_URL"]));
  r.check("an inherited name held back counts as missing, and says why", withheld.missing.join() === "DATABASE_URL" && withheld.withheld.join() === "DATABASE_URL" && check.stateOf("DATABASE_URL", withheld) === "withheld");
  const ignoredButThere = check.compareVars(check.expectedVars({ exampleKeys: [{ key: "A", comment: null }], contract: none, ignore: ["A"] }), new Map([["A", { empty: false }]]));
  r.check("a name received is fine whatever «Ignora» says", ignoredButThere.ok.join() === "A" && ignoredButThere.ignored.length === 0);

  // --- the setting ---------------------------------------------------------------------------
  const defaults = check.parseEnvCheck(null);
  r.check("NULL is a warning, no block, nothing ignored", defaults.block === false && defaults.ignore.length === 0);
  r.check("anything unreadable too", check.parseEnvCheck("{nope").block === false && check.parseEnvCheck("[1]").ignore.length === 0);
  const stored = check.parseEnvCheck(JSON.stringify({ block: true, ignore: ["B", "A", "bad name", "A"] }));
  r.check("a stored setting, names checked and once each", stored.block === true && stored.ignore.join() === "B,A", JSON.stringify(stored));
  const merged = check.mergeEnvCheck(stored, { ignore: ["Z", "A"] });
  r.check("a change keeps what it leaves out, and replaces the list it sends", merged.block === true && merged.ignore.join() === "A,Z");
  r.check("back to every default, the column is NULL again", check.envCheckColumn(check.mergeEnvCheck(merged, { block: false, ignore: [] })) === null);
  r.check("otherwise JSON", check.envCheckColumn({ block: false, ignore: ["A"] }) === '{"block":false,"ignore":["A"]}');

  // --- in words ----------------------------------------------------------------------------------
  const lines = check.expectedLogLines({ source: ".env.example", expected: 12, comparison: { missing: ["STRIPE_SECRET_KEY", "SMTP_URL"], withheld: [], empty: [], ignored: [], ok: Array.from({ length: 10 }, (_, i) => `K${i}`), optional: [] }, block: false });
  r.check(
    "the log says how many, and which are missing",
    lines[0] === ".env.example: 12 variabili, 10 presenti." && lines[1] === "Mancano STRIPE_SECRET_KEY, SMTP_URL: aggiungile nella scheda Variabili.",
    lines.join(" | ")
  );
  r.check("and that the deploy goes on with the block off", lines.some((line) => line.includes("Il deploy continua")));
  const all = check.expectedLogLines({ source: ".env.example", expected: 3, comparison: { missing: [], withheld: [], empty: ["A"], ignored: ["B"], ok: ["C"], optional: [] }, block: true });
  r.check("empty and ignored names are said too", all.some((line) => line === "Vuote: A.") && all.some((line) => line === "Ignorate: B.") && !all.some((line) => line.includes("continua")), all.join(" | "));
  const message = check.missingMessage(["STRIPE_SECRET_KEY", "SMTP_URL"], ".env.example");
  r.check("the error that stops a deploy names the file and the names", message === "Mancano 2 variabili richieste da .env.example — STRIPE_SECRET_KEY, SMTP_URL", message);
  r.check("one of them", check.missingMessage(["A"], "runpanel.json") === "Manca 1 variabile richiesta da runpanel.json — A");
  r.check("and the explanation knows it", explainDeployError(message).code === "env-missing" && explainDeployError(check.missingMessage(["A"], "x")).code === "env-missing");
  r.check("a long list is cut, with how many more", check.namesList(Array.from({ length: 14 }, (_, i) => `V${i}`)).endsWith("e altre 4"));

  await migration(r, repoRoot);
  return r.result();
}

async function migration(r, repoRoot) {
  const require = createRequire(join(repoRoot, "package.json"));
  let Kysely, SqliteDialect, SQLite;
  try {
    ({ Kysely, SqliteDialect } = require("kysely"));
    SQLite = require("better-sqlite3");
  } catch (err) {
    r.note(`store checks skipped: ${err.message}`);
    return;
  }
  const db = new Kysely({ dialect: new SqliteDialect({ database: new SQLite(":memory:") }) });
  const dir = join(repoRoot, "lib", "db", "migrations");
  const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
  const m068 = await import(pathToFileURL(join(dir, "068-env-check.ts")).href);
  try {
    await m001.up(db);
    await m068.up(db);
    let again = true;
    try {
      await m068.up(db);
    } catch {
      again = false;
    }
    r.check("migration 068 runs twice over the same store", again);
    const tables = await db.introspection.getTables();
    r.check("projects gain env_check", tables.find((t) => t.name === "projects")?.columns.some((c) => c.name === "env_check") === true);
  } finally {
    await db.destroy();
  }
}
