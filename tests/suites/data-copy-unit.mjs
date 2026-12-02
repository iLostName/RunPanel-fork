import { createReporter } from "../harness.mjs";
import { createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTs } from "../ts-modules.mjs";

/**
 * Production's data in staging, without a server or a database
 * (lib/data-copy/): the two transformers — PostgreSQL's COPY blocks and
 * MySQL's INSERTs, fed whole and split at every byte, with what only looks
 * like a row left alone — the fakes, the rules and what the preview says of
 * them, the guards that keep every write out of production, the commands a
 * copy runs, its words, and migration 073 twice over the same store.
 *
 * The copy on real databases is `data-copy` with Docker; here the API is the
 * `data-copy` server suite's.
 */
export const meta = { name: "data-copy-unit", needsDocker: false, drivers: [], standalone: true };

const enc = new TextEncoder();
const dec = new TextDecoder();

function hmacWith(key) {
  return (value) => new Uint8Array(createHmac("sha256", key).update(value).digest());
}

/** Feed a whole input through a transformer, in pieces of the given sizes (cycled). */
function feed(make, input, sizes = null) {
  const t = make();
  const bytes = typeof input === "string" ? enc.encode(input) : input;
  const out = [];
  if (!sizes) out.push(...t.push(bytes));
  else {
    let at = 0;
    let i = 0;
    while (at < bytes.length) {
      const size = sizes[i++ % sizes.length];
      out.push(...t.push(bytes.subarray(at, at + size)));
      at += size;
    }
  }
  out.push(...t.end());
  const total = out.reduce((n, part) => n + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of out) {
    joined.set(part, offset);
    offset += part.length;
  }
  return { text: dec.decode(joined), bytes: joined, stats: t.stats };
}

function throws(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

export async function run({ repoRoot }) {
  const r = createReporter("data-copy-unit");
  const rules = await loadTs(repoRoot, "lib", "data-copy", "rules.ts");
  const guards = await loadTs(repoRoot, "lib", "data-copy", "guards.ts");
  const fake = await loadTs(repoRoot, "lib", "data-copy", "fake.ts");
  const plan = await loadTs(repoRoot, "lib", "data-copy", "plan.ts");
  const pg = await loadTs(repoRoot, "lib", "data-copy", "pg-copy.ts");
  const my = await loadTs(repoRoot, "lib", "data-copy", "mysql-insert.ts");
  const lines = await loadTs(repoRoot, "lib", "data-copy", "lines.ts");
  const commands = await loadTs(repoRoot, "lib", "data-copy", "commands.ts");
  const sql = await loadTs(repoRoot, "lib", "data-copy", "sql.ts");
  const text = await loadTs(repoRoot, "lib", "data-copy", "text.ts");

  const keyA = hmacWith("data-copy:prod-a");
  const keyB = hmacWith("data-copy:prod-b");

  // --- the rules ------------------------------------------------------------------------------------
  {
    const ok = rules.validateRules(
      [
        { table: "users", column: "email", action: "email" },
        { schema: "public", table: "users", column: "phone", action: "fixed", value: "000" },
        { table: "orders", action: "remove", condition: { column: "status", op: "=", value: "test" } },
        { table: "logs", action: "remove" },
      ],
      "postgresql"
    );
    r.check("a good set passes, every field it does not use set to null", ok.problems.length === 0 && ok.rules.length === 4, JSON.stringify(ok.problems));
    r.check("PostgreSQL's schema defaults to public", ok.rules[0].schema === "public" && ok.rules[0].value === null && ok.rules[0].condition === null);
    const mysqlSet = rules.validateRules([{ schema: "shop", table: "users", column: "email", action: "email" }], "mysql");
    r.check("MySQL has no schema inside a database: it is dropped", mysqlSet.rules[0].schema === "");
    const bad = rules.validateRules(
      [
        { table: "users", column: "email", action: "explode" },
        { table: "users", action: "email" },
        { table: "users", column: "email", action: "remove" },
        { table: "users", column: "pin", action: "fixed" },
        { table: "users", action: "remove", condition: { column: "x", op: "LIKE", value: "a" } },
        { table: "users", column: "email", action: "email" },
        { table: "users", column: "email", action: "hash" },
        { table: "users", action: "remove" },
        { table: "users", action: "remove" },
        { table: "", column: "a", action: "null" },
        { table: "t\u0000", column: "a", action: "null" },
        "nope",
      ],
      "postgresql"
    );
    const messages = bad.problems.map((p) => `${p.index}:${p.message}`);
    r.check(
      "each wrong rule is refused with its index",
      [0, 1, 2, 3, 4, 6, 8, 9, 10, 11].every((index) => bad.problems.some((p) => p.index === index)) &&
        !bad.problems.some((p) => p.index === 5 || p.index === 7),
      messages.join(" | ")
    );
    r.check("one rule per column", messages.some((m) => m.startsWith("6:") && m.includes("C'è già una regola per users.email")));
    r.check("one «Rimuovi tutte le righe» per table", messages.some((m) => m.startsWith("8:") && m.includes("vengono già rimosse tutte")));
    r.check("a removal names no column", messages.some((m) => m.startsWith("2:") && m.includes("usa una condizione")));
    const many = rules.validateRules(Array.from({ length: rules.MAX_RULES + 1 }, (_, i) => ({ table: "t", column: `c${i}`, action: "null" })), "postgresql");
    r.check("at most MAX_RULES rules", many.rules.length === 0 && many.problems[0].message.includes(String(rules.MAX_RULES)));
    const long = rules.validateRules([{ table: "t", column: "c", action: "fixed", value: "x".repeat(rules.VALUE_MAX + 1) }], "postgresql");
    r.check("a fixed value has a ceiling", long.problems.length === 1);

    const h1 = rules.rulesHash(ok.rules);
    r.check("the fingerprint is stable", h1 === rules.rulesHash(ok.rules) && /^[0-9a-f]{16}$/.test(h1), h1);
    r.check("and changes with any field", h1 !== rules.rulesHash([{ ...ok.rules[0], action: "hash" }, ...ok.rules.slice(1)]));
    r.check("and with the order", h1 !== rules.rulesHash([...ok.rules].reverse()));
    r.check("labels", rules.ruleLabel(ok.rules[0]) === "users.email" && rules.ruleLabel(ok.rules[3]) === "logs (tutte le righe)" && rules.tableLabel("sales", "orders") === "sales.orders");
  }

  // --- what looks personal -------------------------------------------------------------------------------
  {
    const kind = (table, column) => rules.personalKind(table, column);
    const cases = [
      ["users", "email", "email"],
      ["orders", "customer_email", "email"],
      ["users", "emailAddress", "email"],
      ["users", "telefono", "phone"],
      ["users", "phone_number", "phone"],
      ["users", "first_name", "first-name"],
      ["clienti", "cognome", "last-name"],
      ["users", "name", "name"],
      ["clienti", "nome", "name"],
      ["products", "name", null],
      ["prodotti", "nome", null],
      ["users", "codice_fiscale", "tax-id"],
      ["companies", "vat_number", "tax-id"],
      ["invoices", "vat_rate", null],
      ["accounts", "iban", "iban"],
      ["sessions", "ip_address", "ip"],
      ["users", "remember_token", "token"],
      ["users", "password_hash", "password"],
      ["users", "address_line1", "address"],
      ["shipments", "zip", null],
      ["tokenizers", "tokenizer_config", null],
    ];
    const wrong = cases.filter(([table, column, expected]) => kind(table, column) !== expected).map(([t, c, e]) => `${t}.${c}=${kind(t, c)} (attesa ${e})`);
    r.check("personal columns by name, a bare name only among people", wrong.length === 0, wrong.join(", "));
    const col = (name, kindOf, extra = {}) => ({ name, type: kindOf, kind: kindOf, nullable: true, unique: false, maxLength: null, generated: false, ...extra });
    r.check("a yes-or-no called is_mobile is not a phone", rules.personalColumn("users", col("is_mobile", "boolean")) === null);
    r.check("a number of tokens is not a token", rules.personalColumn("users", col("tokens_used", "number")) === null);
    r.check("a phone kept as a number is one", rules.personalColumn("users", col("phone", "number")) === "phone");
    r.check("a computed column is never asked about", rules.personalColumn("users", col("email", "text", { generated: true })) === null);
  }

  // --- the preview ------------------------------------------------------------------------------------
  const col = (name, kind, extra = {}) => ({ name, type: extra.type ?? kind, kind, nullable: true, unique: false, maxLength: null, generated: false, ...extra });
  const schema = {
    tables: [
      {
        schema: "public",
        name: "users",
        rows: 100,
        bytes: 8192,
        columns: [
          col("id", "number", { nullable: false, unique: true, type: "integer" }),
          col("email", "text", { unique: true, maxLength: 255 }),
          col("short_email", "text", { maxLength: 20 }),
          col("name", "text"),
          col("username", "text", { unique: true }),
          col("phone", "text"),
          col("age", "number", { type: "integer" }),
          col("country", "text", { nullable: false }),
          col("full", "text", { generated: true }),
          col("notes", "text"),
        ],
      },
      { schema: "public", name: "orders", rows: 10, bytes: 100, columns: [col("id", "number"), col("user_id", "number"), col("status", "text"), col("billing_email", "text")] },
      { schema: "public", name: "invoices", rows: 10, bytes: 100, columns: [col("id", "number"), col("order_id", "number")] },
      { schema: "public", name: "audit", rows: 10, bytes: 100, columns: [col("id", "number"), col("ip", "text")] },
    ],
    foreignKeys: [
      { schema: "public", table: "orders", columns: ["user_id"], refSchema: "public", refTable: "users" },
      { schema: "public", table: "invoices", columns: ["order_id"], refSchema: "public", refTable: "orders" },
    ],
  };
  {
    const set = [
      { schema: "public", table: "users", column: "email", action: "email", value: null, condition: null },
      { schema: "public", table: "users", column: "age", action: "email", value: null, condition: null },
      { schema: "public", table: "users", column: "country", action: "null", value: null, condition: null },
      { schema: "public", table: "users", column: "username", action: "name", value: null, condition: null },
      { schema: "public", table: "users", column: "id", action: "fixed", value: "1", condition: null },
      { schema: "public", table: "users", column: "short_email", action: "email", value: null, condition: null },
      { schema: "public", table: "users", column: "full", action: "hash", value: null, condition: null },
      { schema: "public", table: "users", column: "gone", action: "hash", value: null, condition: null },
      { schema: "public", table: "nowhere", column: "x", action: "hash", value: null, condition: null },
      { schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "test" } },
      { schema: "public", table: "audit", column: null, action: "remove", value: null, condition: null },
      { schema: "public", table: "audit", column: "ip", action: "null", value: null, condition: null },
    ];
    const analysis = rules.analyzeRules({ family: "postgresql", schema, rules: set, counts: set.map(() => 3) });
    const problem = (i) => analysis.rules[i].problems.join(" ");
    r.check("a good rule has nothing to say", analysis.rules[0].problems.length === 0 && analysis.rules[0].rows === 3);
    r.check("«Email finta» on a number", problem(1).includes("vale solo per una colonna di testo"), problem(1));
    r.check("«Vuota» on NOT NULL", problem(2).includes("NOT NULL"), problem(2));
    r.check("«Nome finto» on a unique column", problem(3).includes("unica"), problem(3));
    r.check("«Valore fisso» on a unique column", problem(4).includes("unica"), problem(4));
    r.check("an email that does not fit the column", problem(5).includes("almeno 25"), problem(5));
    r.check("a computed column", problem(6).includes("calcola il database"), problem(6));
    r.check("a column that is gone", problem(7).includes("non c'è più"), problem(7));
    r.check("a table that is gone", problem(8).includes("non c'è più"), problem(8));
    r.check(
      "removing orders breaks invoices.order_id: blocking on PostgreSQL",
      analysis.foreignKeys.length === 1 && analysis.foreignKeys[0].blocking && analysis.foreignKeys[0].message.includes("invoices.order_id"),
      JSON.stringify(analysis.foreignKeys)
    );
    r.check("and it is among the errors", analysis.errors.some((e) => e.includes("invoices.order_id")));
    r.check("a rule on a table emptied anyway is said to be useless", analysis.warnings.some((w) => w.includes("audit.ip")), analysis.warnings.join(" | "));
    const plain = analysis.plain.map((p) => p.label);
    r.check(
      "personal columns without a rule are listed, the emptied table's too are not",
      plain.includes("users.name") && plain.includes("users.phone") && plain.includes("orders.billing_email") && !plain.includes("users.email") && !plain.includes("audit.ip"),
      plain.join(", ")
    );
    const mysqlAnalysis = rules.analyzeRules({
      family: "mysql",
      schema: { ...schema, tables: schema.tables.map((t) => ({ ...t, schema: "" })), foreignKeys: schema.foreignKeys.map((fk) => ({ ...fk, schema: "", refSchema: "" })) },
      rules: [{ schema: "", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "test" } }],
    });
    r.check("on MySQL the same removal is a warning", mysqlAnalysis.foreignKeys.length === 1 && !mysqlAnalysis.foreignKeys[0].blocking && mysqlAnalysis.errors.length === 0);
    const none = rules.analyzeRules({
      family: "postgresql",
      schema,
      rules: [{ schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "nothing" } }],
      counts: [0],
    });
    r.check("a removal that finds no row breaks nothing", none.foreignKeys.length === 0);
    const cascade = rules.analyzeRules({
      family: "postgresql",
      schema,
      rules: [
        { schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "test" } },
        { schema: "public", table: "invoices", column: null, action: "remove", value: null, condition: null },
      ],
    });
    r.check("nor one whose children go too", cascade.foreignKeys.length === 0 && cascade.errors.length === 0, JSON.stringify(cascade.errors));
    const fixedNumber = rules.analyzeRules({ family: "postgresql", schema, rules: [{ schema: "public", table: "users", column: "age", action: "fixed", value: "anni" }] });
    r.check("a fixed value that is not a number, for a number", fixedNumber.rules[0].problems.some((p) => p.includes("non è un numero")));
    const missingCondition = rules.analyzeRules({
      family: "postgresql",
      schema,
      rules: [{ schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "nope", op: "=", value: "x" } }],
    });
    r.check("a condition on a column that is gone", missingCondition.errors.length === 1);

    const suggested = rules.suggestRules(schema, [{ schema: "public", table: "users", column: "phone", action: "null", value: null, condition: null }]);
    const byColumn = Object.fromEntries(suggested.map((s) => [`${s.table}.${s.column}`, s.action]));
    r.check(
      "«Suggerisci»: an email finta, a name, nothing for what has a rule",
      byColumn["users.email"] === "email" && byColumn["users.name"] === "name" && byColumn["orders.billing_email"] === "email" && !("users.phone" in byColumn),
      JSON.stringify(byColumn)
    );
    r.check("an email column too short for a fake one is emptied instead", byColumn["users.short_email"] === "null");
    r.check("a nullable ip is emptied", byColumn["audit.ip"] === "null");
    r.check(
      "and what was accepted in clear is no longer asked",
      rules.unacceptedPlain(analysis.plain, [rules.columnKey("public", "users", "name")]).every((p) => p.label !== "users.name")
    );
  }

  // --- the guards --------------------------------------------------------------------------------------
  {
    const env = { id: "stg", environment_of: "prod", trashed_at: null };
    const prod = { id: "prod", environment_of: null, trashed_at: null };
    const service = (id, project, extra = {}) => ({ id, project_id: project, type: "postgresql", version: "17", container_name: `c-${id}`, trashed_at: null, ...extra });
    const source = service("src", "prod");
    const target = service("dst", "stg");
    const blocker = (patch = {}) => guards.copyBlocker({ environment: env, production: prod, source, target, ...patch });
    r.check("the environment's database, from its production's: allowed", blocker() === null, blocker());
    r.check("a destination of production is refused", (blocker({ target: service("dst", "prod") }) ?? "").includes("non scrive mai in produzione"));
    r.check("a destination with no project is refused", (blocker({ target: service("dst", null) }) ?? "").includes("senza progetto"));
    r.check("a destination of another project is refused", (blocker({ target: service("dst", "other") }) ?? "").includes("non è un database di questo ambiente"));
    r.check("a source that is not production's is refused", (blocker({ source: service("src", "other") }) ?? "").includes("non è un database della produzione"));
    r.check("the same database twice is refused", blocker({ target: { ...target, container_name: source.container_name } }) !== null);
    r.check(
      "production itself never receives: a project that is not an environment",
      (blocker({ environment: { id: "prod", environment_of: null, trashed_at: null }, target: service("dst", "prod") }) ?? "").includes("mai dalla produzione")
    );
    r.check("an environment in the trash", (blocker({ environment: { ...env, trashed_at: "2026-12-01" } }) ?? "").includes("cestino"));
    r.check("a production in the trash", (blocker({ production: { ...prod, trashed_at: "2026-12-01" } }) ?? "").includes("cestino"));
    r.check("a production that is gone", (blocker({ production: null }) ?? "").includes("non c'è più"));
    r.check("a production that is not this environment's", blocker({ production: { ...prod, id: "elsewhere" } }) !== null);
    r.check("a database in the trash, either end", blocker({ source: { ...source, trashed_at: "x" } }) !== null && blocker({ target: { ...target, trashed_at: "x" } }) !== null);

    const pair = (a, av, b, bv) => guards.enginePairProblem({ type: a, version: av }, { type: b, version: bv });
    r.check("same engine, same or newer version", pair("postgresql", "16", "postgresql", "16") === null && pair("postgresql", "16", "postgresql", "17") === null);
    r.check("never into an older one", (pair("postgresql", "17", "postgresql", "16") ?? "").includes("stessa versione o una più nuova"));
    r.check("minors count: MariaDB 11.8 into 11.4 is refused", pair("mariadb", "11.8", "mariadb", "11.4") !== null && pair("mariadb", "10.11", "mariadb", "11.4") === null);
    r.check("Mongo 7.0 into 8.0", pair("mongodb", "7.0", "mongodb", "8.0") === null && pair("mongodb", "8.0", "mongodb", "7.0") !== null);
    r.check("MySQL and MariaDB do not mix, either way", pair("mysql", "8", "mariadb", "11.8") !== null && pair("mariadb", "11.8", "mysql", "9") !== null);
    r.check("Redis into Valkey, as a restore; never back", pair("redis", "7", "valkey", "8") === null && pair("valkey", "8", "redis", "8") !== null);
    r.check("different families", (pair("postgresql", "17", "mysql", "9") ?? "").includes("stesso tipo"));
    r.check("versions that are not numbers are not guessed", pair("postgresql", "latest", "postgresql", "17") !== null);
    r.check("versions compare number by number", guards.compareVersions("10.11", "11.4") < 0 && guards.compareVersions("11.8", "11.4") > 0 && guards.compareVersions("8", "8.0") === 0);
    r.check("a system database is never emptied", (guards.databaseNameProblem("postgresql", "postgres", "target") ?? "").includes("sistema"));
    r.check("a database name outside letters, digits and _ is refused", guards.databaseNameProblem("mysql", "a-b; DROP", "target") !== null);
    r.check("an ordinary name passes, Redis has none", guards.databaseNameProblem("postgresql", "shop_db", "target") === null && guards.databaseNameProblem("redis", null, "target") === null);
  }

  // --- the fakes ------------------------------------------------------------------------------------------
  {
    const digest = keyA(enc.encode("mario@rossi.it"));
    const email = fake.fakeEmail(digest, null);
    r.check("an email finta on .invalid, sixteen hex digits", /^u[0-9a-f]{16}@esempio\.invalid$/.test(email), email);
    r.check("fitted to a shorter column", fake.fakeEmail(digest, 30).length <= 30 && fake.fakeEmail(digest, 25).length === 25);
    r.check("the same value gives the same fake in the same production", fake.fakeEmail(keyA(enc.encode("mario@rossi.it")), null) === email);
    r.check("and another one in another production", fake.fakeEmail(keyB(enc.encode("mario@rossi.it")), null) !== email);
    const name = fake.fakeName(digest, null);
    const [first, ...last] = name.split(" ");
    r.check("a name from the lists", fake.FIRST_NAMES.includes(first) && fake.LAST_NAMES.includes(last.join(" ")), name);
    r.check("cut to the column", fake.fakeName(digest, 4).length === 4 && fake.fakeHash(digest, 10).length === 10 && fake.fakeHash(digest, null).length === 64);
  }

  // --- PostgreSQL's dump --------------------------------------------------------------------------------------
  const pgRules = [
    { schema: "public", table: "users", column: "email", action: "email", value: null, condition: null },
    { schema: "public", table: "users", column: "name", action: "name", value: null, condition: null },
    { schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "test" } },
    { schema: "Sales", table: 'Big "Table"', column: "E-mail", action: "hash", value: null, condition: null },
    { schema: "public", table: "orders", column: "billing_email", action: "email", value: null, condition: null },
    { schema: "public", table: "logs", column: null, action: "remove", value: null, condition: null },
    { schema: "public", table: "users", column: "pin", action: "fixed", value: "a\tb\\c", condition: null },
  ];
  const pgDump = [
    "--",
    "-- PostgreSQL database dump",
    "--",
    "SET standard_conforming_strings = on;",
    "SELECT pg_catalog.set_config('search_path', '', false);",
    "CREATE TABLE public.users (id integer NOT NULL, email text, name text, note text, pin text);",
    "COMMENT ON TABLE public.users IS 'a comment that spans",
    "COPY public.users (id, email, name, note, pin) FROM stdin;",
    "lines, and has a COPY in it';",
    "COMMENT ON COLUMN public.users.note IS E'escaped \\' quote",
    "COPY public.users (id, email, name, note, pin) FROM stdin;",
    "still in the string';",
    "CREATE FUNCTION public.f() RETURNS void LANGUAGE sql AS $_$",
    "COPY public.users (id, email, name, note, pin) FROM stdin;",
    "$_$;",
    "/* a block comment /* nested",
    "COPY public.users (id, email, name, note, pin) FROM stdin;",
    "*/ still a comment */",
    'CREATE TABLE "Sales"."Big ""Table""" ("Id" integer, "E-mail" text);',
    "COPY public.users (id, email, name, note, pin) FROM stdin;",
    "1\tmario@rossi.it\tMario\ttab\\there\t1234",
    "2\t\\N\tAnna\tnew\\nline\t\\N",
    "3\tünï@cödé.it\tZoë\tback\\\\slash\t\\N",
    "4\tmario@rossi.it\tMario Bis\t\\N\t\\N",
    "\\.",
    "",
    "COPY public.orders (id, user_id, status, billing_email) FROM stdin;",
    "1\t1\tpaid\tmario@rossi.it",
    "2\t2\ttest\tx@y.z",
    "3\t3\ttest\t\\N",
    "4\t3\t\\N\t\\N",
    "\\.",
    "",
    'COPY "Sales"."Big ""Table""" ("Id", "E-mail") FROM stdin;',
    "1\tsales@shop.it",
    "\\.",
    "",
    "COPY public.logs (id, line) FROM stdin;",
    "1\tsecret",
    "2\tsecret",
    "\\.",
    "",
    "COPY public.untouched (id, email) FROM stdin;",
    "1\tkeep@me.it",
    "\\.",
    "",
    "ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);",
    "",
  ].join("\n");
  const pgSchema = {
    tables: [{ schema: "public", name: "users", rows: 4, bytes: 1, columns: [col("email", "text", { maxLength: 255 }), col("name", "text"), col("pin", "text")] }],
    foreignKeys: [],
  };
  const makePg = (key = keyA) => () => new pg.PgCopyTransformer(plan.buildPlans(pgRules, pgSchema), key, pgRules.length);
  {
    const whole = feed(makePg(), pgDump);
    const out = whole.text.split("\n");
    const emailOf = (value) => fake.fakeEmail(keyA(enc.encode(value)), 255);
    r.check(
      "what only looks like a COPY — in a string, an E'' string, a function body, a nested comment — goes through as it is",
      out.slice(0, 19).join("\n") === pgDump.split("\n").slice(0, 19).join("\n")
    );
    const users = out.slice(out.indexOf("COPY public.users (id, email, name, note, pin) FROM stdin;", 19) + 1);
    const row1 = users[0].split("\t");
    r.check("an email becomes its fake", row1[1] === emailOf("mario@rossi.it"), row1[1]);
    r.check("a name its fake", fake.FIRST_NAMES.some((n) => row1[2].startsWith(n)) && row1[2] !== "Mario", row1[2]);
    r.check("a column without a rule keeps its escapes byte for byte", row1[3] === "tab\\there");
    r.check("a fixed value is written with COPY's escapes", row1[4] === "a\\tb\\\\c", row1[4]);
    r.check("NULL stays NULL, whatever the rule", users[1].split("\t")[1] === "\\N" && users[1].split("\t")[4] === "\\N");
    r.check("multi-byte values are read whole", users[2].split("\t")[1] === emailOf("ünï@cödé.it") && users[2].split("\t")[3] === "back\\\\slash");
    r.check("the same value, the same fake: in the table…", users[3].split("\t")[1] === row1[1]);
    const orders = out.slice(out.indexOf("COPY public.orders (id, user_id, status, billing_email) FROM stdin;") + 1, out.indexOf("COPY public.orders (id, user_id, status, billing_email) FROM stdin;") + 4);
    r.check("…and in another table", orders[0].split("\t")[3] === row1[1], orders[0]);
    r.check("rows matching a condition are removed; NULL never matches", orders[1] === "4\t3\t\\N\t\\N" && orders[2] === "\\.", JSON.stringify(orders));
    r.check("quoted names, quotes inside them, dashes in a column", whole.text.includes(`1\t${fake.fakeHash(keyA(enc.encode("sales@shop.it")), null)}\n`));
    r.check("a table emptied by its rule keeps its block, without rows", whole.text.includes("COPY public.logs (id, line) FROM stdin;\n\\.\n") && !whole.text.includes("secret"));
    r.check("a table without rules goes through", whole.text.includes("COPY public.untouched (id, email) FROM stdin;\n1\tkeep@me.it\n\\.\n"));
    r.check("what follows the data too", whole.text.endsWith("ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);\n"));
    r.check(
      "counted per rule: values changed and rows removed",
      JSON.stringify(whole.stats.rules) === JSON.stringify([3, 4, 2, 1, 1, 2, 1]),
      JSON.stringify(whole.stats.rules)
    );
    const counts = Object.fromEntries([...whole.stats.tables.values()].map((t) => [`${t.schema}.${t.table}`, [t.rows, t.removed]]));
    r.check(
      "and rows per table, as the destination must have them",
      JSON.stringify(counts) === JSON.stringify({ "public.users": [4, 0], "public.orders": [2, 2], 'Sales.Big "Table"': [1, 0], "public.logs": [0, 2], "public.untouched": [1, 0] }),
      JSON.stringify(counts)
    );

    const splits = [[1], [2], [3], [5], [7], [13], [64], [1, 4096], [3, 1, 2]];
    const differing = splits.filter((sizes) => feed(makePg(), pgDump, sizes).text !== whole.text).map((s) => s.join("+"));
    r.check("split at any byte — inside a character, a row, a header, an escape — the same output", differing.length === 0, differing.join(", "));
    let randomOk = true;
    for (let round = 0; round < 20 && randomOk; round++) {
      const sizes = Array.from({ length: 8 }, () => 1 + Math.floor(Math.random() * 40));
      randomOk = feed(makePg(), pgDump, sizes).text === whole.text;
    }
    r.check("and at random points", randomOk);
    r.check("another production, other fakes", feed(makePg(keyB), pgDump).text !== whole.text);
    r.check("a dump without rules goes through byte for byte", feed(() => new pg.PgCopyTransformer(new Map(), keyA, 0), pgDump, [3]).text === pgDump);

    const cut = pgDump.slice(0, pgDump.indexOf("2\t\\N\tAnna"));
    r.check("a dump that stops inside a block stops the copy", throws(() => feed(makePg(), cut))?.name === "DumpFormatError");
    const wide = pgDump.replace("1\tmario@rossi.it\tMario\ttab\\there\t1234", "1\tmario@rossi.it\tMario\textra\ttab\\there\t1234");
    r.check("a row with one column too many stops it", (throws(() => feed(makePg(), wide))?.message ?? "").includes("colonne invece di"));
    r.check("a COPY header it cannot read stops it", throws(() => feed(makePg(), "COPY public.users id, email FROM stdin;\n\\.\n"))?.name === "DumpFormatError");
    const conditionGone = [{ schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "nope", op: "=", value: "x" } }];
    r.check(
      "a condition on a column the dump does not have stops it",
      throws(() => feed(() => new pg.PgCopyTransformer(plan.buildPlans(conditionGone, null), keyA, 1), pgDump))?.name === "DumpFormatError"
    );
    // A reader that lost its place — here, a dollar quote never closed — would have let a COPY through as text.
    const lost = "CREATE FUNCTION f() RETURNS void AS $body$\nCOPY public.users (id, email, name, note, pin) FROM stdin;\n1\tmario@rossi.it\tMario\tx\t1\n\\.\n";
    r.check("a dump that ends inside a string or a comment stops the copy", (throws(() => feed(makePg(), lost))?.message ?? "").includes("dentro una stringa"));
    const crlf = pgDump.replace("COPY public.untouched (id, email) FROM stdin;", "COPY public.untouched (id, email) FROM stdin;\r");
    r.check("a header ending in a carriage return still reads", !throws(() => feed(makePg(), crlf)));
    const notEqual = [{ schema: "public", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "!=", value: "paid" } }];
    const kept = feed(() => new pg.PgCopyTransformer(plan.buildPlans(notEqual, null), keyA, 1), pgDump).text;
    r.check("«!=» removes the others, never a NULL", kept.includes("1\t1\tpaid\tmario@rossi.it\n4\t3\t\\N\t\\N\n\\.") && !kept.includes("\ttest\t"));

    r.check("headers", JSON.stringify(pg.parseCopyHeader('COPY "s"."t" ("a, b)", c) FROM stdin;')) === JSON.stringify({ schema: "s", table: "t", columns: ["a, b)", "c"] }));
    r.check("a table without columns", JSON.stringify(pg.parseCopyHeader("COPY public.empty  FROM stdin;")) === JSON.stringify({ schema: "public", table: "empty", columns: [] }));
    r.check("and what is not a header", pg.parseCopyHeader("COPY public.t (a) TO stdout;") === null && pg.parseCopyHeader("COPY public.t (a FROM stdin;") === null);

    // Values made up byte by byte go out escaped and come back as they were.
    let roundTrip = true;
    for (let i = 0; i < 500 && roundTrip; i++) {
      const value = randomBytes(1 + Math.floor(Math.random() * 40));
      const field = pg.encodeCopyField(new Uint8Array(value));
      const forbidden = field.some((b) => b === 0x09 || b === 0x0a || b === 0x0d);
      const back = pg.decodeCopyField(field, 0, field.length);
      roundTrip = !forbidden && Buffer.compare(Buffer.from(back), value) === 0;
    }
    r.check("generated values: escaped without a tab or a newline, and read back the same", roundTrip);
    const escapes = enc.encode("a\\x41\\101\\b\\f\\v\\q");
    r.check("COPY's other escapes: hex, octal, \\b \\f \\v", dec.decode(pg.decodeCopyField(escapes, 0, escapes.length)) === "aAA\b\f\vq");
  }

  // --- MySQL's dump --------------------------------------------------------------------------------------
  const myRules = [
    { schema: "", table: "users", column: "email", action: "email", value: null, condition: null },
    { schema: "", table: "users", column: "name", action: "name", value: null, condition: null },
    { schema: "", table: "users", column: "avatar", action: "null", value: null, condition: null },
    { schema: "", table: "orders", column: null, action: "remove", value: null, condition: { column: "status", op: "=", value: "test" } },
    { schema: "", table: "orders", column: "total", action: "fixed", value: "0", condition: null },
    { schema: "", table: "users", column: "pin", action: "fixed", value: "it's \\ ok", condition: null },
    { schema: "", table: "drafts", column: null, action: "remove", value: null, condition: null },
  ];
  const mySchema = {
    tables: [
      { schema: "", name: "users", rows: 3, bytes: 1, columns: [col("email", "text", { maxLength: 255 }), col("name", "text"), col("avatar", "binary"), col("pin", "text")] },
      { schema: "", name: "orders", rows: 3, bytes: 1, columns: [col("total", "number")] },
    ],
    foreignKeys: [],
  };
  const myDump = [
    "-- MySQL dump 10.13",
    "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;",
    "/*M!999999\\- enable the sandbox mode */ ",
    "DROP TABLE IF EXISTS `users`;",
    "CREATE TABLE `users` (",
    "  `id` int NOT NULL,",
    "  `email` varchar(255) DEFAULT NULL COMMENT 'it''s; INSERT INTO `users` (`id`) VALUES (7);',",
    "  `bio` text COMMENT 'spans",
    "INSERT INTO `users` (`id`, `email`) VALUES (9,'inside a comment string');",
    "two lines'",
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
    "LOCK TABLES `users` WRITE;",
    "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (1,'mario@rossi.it','Mario',0x89504E47,'1'),(2,NULL,'O\\'Brien',NULL,NULL),(3,'a\\\\b@c.it','Zoë',_binary 'x\\0y','2');",
    "UNLOCK TABLES;",
    "INSERT INTO `orders` (`id`, `status`, `total`, `note`) VALUES (1,'paid',12.50,'a, b), (c'),(2,'test',1.00,NULL),(3,'test',-2e3,''),(4,NULL,5,X'00ff');",
    "INSERT INTO `drafts` (`id`) VALUES (1),(2);",
    "INSERT INTO `plain` VALUES (1,'untouched@me.it');",
    "DELIMITER ;;",
    "CREATE DEFINER=`root`@`%` PROCEDURE `p`()",
    "BEGIN",
    "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (99,'routine@me.it','R',NULL,NULL);",
    "END ;;",
    "/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER `t` BEFORE INSERT ON `users` FOR EACH ROW BEGIN",
    "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (98,'trigger@me.it','T',NULL,NULL);",
    "END */;;",
    "DELIMITER ;",
    "/*!50001 CREATE ALGORITHM=UNDEFINED */",
    "/*!50013 DEFINER=`app`@`%` SQL SECURITY DEFINER */",
    "/*!50001 VIEW `v` AS select 1 AS `a` */;",
    "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (4,'mario@rossi.it','Mario',NULL,NULL);",
    "",
  ].join("\n");
  const makeMy = (key = keyA) => () => new my.MysqlInsertTransformer(plan.buildPlans(myRules, mySchema), key, myRules.length);
  {
    const whole = feed(makeMy(), myDump);
    const out = whole.text.split("\n");
    const emailOf = (value) => fake.fakeEmail(keyA(enc.encode(value)), 255);
    const users = out.find((line) => line.startsWith("INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (1,"));
    r.check("an email becomes its fake, quoted", users?.includes(`(1,'${emailOf("mario@rossi.it")}','`), users);
    r.check("binary columns emptied, NULL left as NULL", users?.includes(",NULL,'it\\'s \\\\ ok')") && users?.includes("(2,NULL,'"), users);
    r.check("an escaped quote is read as a quote", users?.includes(`,NULL,NULL)`) && !users?.includes("O\\'Brien"), users);
    r.check("a backslash is read as one", users?.includes(`(3,'${emailOf("a\\b@c.it")}'`), users);
    r.check("a fixed value written with mysqldump's escapes", users?.includes("'it\\'s \\\\ ok'"), users);
    const orders = out.find((line) => line.startsWith("INSERT INTO `orders`"));
    r.check(
      "rows matching a condition go, the others stay with a number written bare",
      orders === "INSERT INTO `orders` (`id`, `status`, `total`, `note`) VALUES (1,'paid',0,'a, b), (c'),(4,NULL,0,X'00ff');",
      orders
    );
    r.check("an INSERT whose rows all go is gone", !out.some((line) => line.startsWith("INSERT INTO `drafts`")));
    r.check("a table without rules, without a column list, goes through", out.includes("INSERT INTO `plain` VALUES (1,'untouched@me.it');"));
    r.check(
      "an INSERT inside a string, a routine or a trigger is left alone",
      whole.text.includes("VALUES (9,'inside a comment string');") && whole.text.includes("(99,'routine@me.it','R',NULL,NULL);") && whole.text.includes("(98,'trigger@me.it','T',NULL,NULL);")
    );
    r.check("DEFINER clauses go, SQL SECURITY stays", !whole.text.includes("DEFINER=") && whole.text.includes("/*!50013 SQL SECURITY DEFINER */") && whole.text.includes("CREATE PROCEDURE `p`()") && whole.text.includes("/*!50017 */"));
    const last = out.find((line) => line.startsWith("INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (4,"));
    r.check("the same value, the same fake, after a view and a delimiter", last?.includes(`(4,'${emailOf("mario@rossi.it")}'`), last);
    r.check("counted per rule", JSON.stringify(whole.stats.rules) === JSON.stringify([3, 4, 2, 2, 2, 2, 2]), JSON.stringify(whole.stats.rules));
    const counts = Object.fromEntries([...whole.stats.tables.values()].map((t) => [t.table, [t.rows, t.removed]]));
    r.check("and rows per table", JSON.stringify(counts) === JSON.stringify({ users: [4, 0], orders: [2, 2], drafts: [0, 2], plain: [1, 0] }), JSON.stringify(counts));

    const splits = [[1], [2], [3], [5], [7], [11], [64], [1, 4096], [5, 1, 3]];
    const differing = splits.filter((sizes) => feed(makeMy(), myDump, sizes).text !== whole.text).map((s) => s.join("+"));
    r.check("split at any byte, the same output", differing.length === 0, differing.join(", "));
    let randomOk = true;
    for (let round = 0; round < 20 && randomOk; round++) {
      const sizes = Array.from({ length: 8 }, () => 1 + Math.floor(Math.random() * 40));
      randomOk = feed(makeMy(), myDump, sizes).text === whole.text;
    }
    r.check("and at random points", randomOk);
    r.check("without rules, only the DEFINER clauses change", feed(() => new my.MysqlInsertTransformer(new Map(), keyA, 0), myDump, [9]).text === myDump.replace(/DEFINER\s*=\s*`[^`]*`@`[^`]*`\s*/g, ""));

    const noColumns = "INSERT INTO `users` VALUES (1,'a@b.c','x',NULL,NULL);\n";
    r.check("rows without column names, for a table with rules, stop the copy", (throws(() => feed(makeMy(), noColumns))?.message ?? "").includes("--complete-insert"));
    const short = "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (1,'a@b.c');\n";
    r.check("a row with fewer values stops it", (throws(() => feed(makeMy(), short))?.message ?? "").includes("valori invece di"));
    const open = "INSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (1,'a@b.c,NULL,NULL,NULL);\n";
    r.check("a string that does not close on its line stops it", throws(() => feed(makeMy(), open))?.name === "DumpFormatError");
    const trailing = "INSERT INTO `orders` (`id`, `status`, `total`, `note`) VALUES (1,'a',1,NULL); DROP TABLE x;\n";
    r.check("and so does anything after the rows", throws(() => feed(makeMy(), trailing))?.name === "DumpFormatError");
    const unclosed = "/*!50003 CREATE*/ /*!50003 TRIGGER t BEFORE INSERT ON users FOR EACH ROW BEGIN\nINSERT INTO `users` (`id`, `email`, `name`, `avatar`, `pin`) VALUES (1,'mario@rossi.it','M',NULL,NULL);\n";
    r.check("and so does a dump that ends inside a comment, where rows would have gone through", (throws(() => feed(makeMy(), unclosed))?.message ?? "").includes("metà di un'istruzione"));
    const call = "INSERT INTO `orders` (`id`, `status`, `total`, `note`) VALUES (1,'a',NOW(),NULL);\n";
    r.check("and a value that is neither a string nor a number", throws(() => feed(makeMy(), call))?.name === "DumpFormatError");

    let roundTrip = true;
    for (let i = 0; i < 500 && roundTrip; i++) {
      const value = new Uint8Array(randomBytes(1 + Math.floor(Math.random() * 40)));
      const literal = my.encodeString(value);
      const line = enc.encode("(");
      const buf = new Uint8Array(literal.length + 2);
      buf.set(line, 0);
      buf.set(literal, 1);
      buf[buf.length - 1] = 0x29;
      const token = my.readValue(buf, 1, buf.length);
      const back = my.decodeValue(buf, token);
      roundTrip = token.end === buf.length - 1 && !literal.includes(0x0a) && Buffer.compare(Buffer.from(back), Buffer.from(value)) === 0;
    }
    r.check("generated values: written without a newline, read back the same", roundTrip);
  }

  // --- the line splitter ------------------------------------------------------------------------------------------
  {
    const splitter = new lines.LineSplitter(() => "pass", 16);
    r.check("a line past the ceiling stops the stream", throws(() => splitter.push(enc.encode("x".repeat(20))))?.name === "DumpFormatError");
    const last = feed(() => new pg.PgCopyTransformer(new Map(), keyA, 0), "SELECT 1;");
    r.check("a last line without a newline comes out as it went in", last.text === "SELECT 1;");
  }

  // --- the commands ------------------------------------------------------------------------------------------
  {
    const source = commands.readTarget("postgresql", { containerName: "runpanel-pg-shop-main", credentials: { user: "shop", password: "s3cr3t-prod", database: "shop" } });
    const target = commands.writeTarget("postgresql", { containerName: "runpanel-pg-shop-staging-db", credentials: { user: "app", password: "s3cr3t-stg", database: "app" } });
    const dump = commands.pgDumpCall(source, "shop");
    r.check("the dump runs in production's container, reading one database", dump.argv.includes("runpanel-pg-shop-main") && dump.argv.includes("pg_dump") && dump.argv.at(-1) === "shop");
    r.check("without --create or --clean, which would name and drop production's database", !dump.argv.some((a) => a === "--create" || a === "--clean" || a === "--if-exists"));
    r.check("owners and grants left out, partitions through their root", ["--no-owner", "--no-privileges", "--load-via-partition-root"].every((f) => dump.argv.includes(f)));
    const restore = commands.pgRestoreCall(target, "app");
    r.check(
      "the restore runs in the destination's container only, in one transaction that stops at the first error",
      restore.argv.includes("runpanel-pg-shop-staging-db") && !restore.argv.includes("runpanel-pg-shop-main") && restore.argv.includes("--single-transaction") && restore.argv.includes("ON_ERROR_STOP=1") && restore.argv.includes("-i")
    );
    const empty = commands.pgAdminCall(target, commands.pgEmptyStatements("app", false));
    r.check("emptying names the destination's container and database", empty.argv.includes("runpanel-pg-shop-staging-db") && empty.argv.includes('DROP DATABASE IF EXISTS "app"') && empty.argv.includes('CREATE DATABASE "app"'));
    r.check("sessions are ended only on request", !commands.pgEmptyStatements("app", false)[0].includes("FORCE") && commands.pgEmptyStatements("app", true)[0].endsWith("WITH (FORCE)"));
    const every = [dump, restore, empty, commands.mysqlDumpCall(commands.readTarget("mysql", source), "mysqldump", "shop"), commands.mongoRestoreCall(commands.writeTarget("mongodb", target), "shop", "app")];
    r.check(
      "no password on any command line, only its name with the value beside it",
      every.every((call) => !call.argv.some((a) => a.includes("s3cr3t"))) && dump.env.PGPASSWORD === "s3cr3t-prod" && restore.env.PGPASSWORD === "s3cr3t-stg"
    );
    const mysqlDump = commands.mysqlDumpCall(commands.readTarget("mysql", source), "mysqldump", "shop");
    r.check(
      "MySQL: one database without --databases, every INSERT with its columns, GTIDs left out",
      !mysqlDump.argv.includes("--databases") && mysqlDump.argv.includes("--complete-insert") && mysqlDump.argv.includes("--set-gtid-purged=OFF") && mysqlDump.argv.includes("--single-transaction") && mysqlDump.argv.includes("--hex-blob")
    );
    const mariaDump = commands.mysqlDumpCall(commands.readTarget("mariadb", source), "mariadb-dump", "shop");
    r.check("MariaDB: its own dumper, without the GTID flag it does not know", mariaDump.argv.includes("mariadb-dump") && !mariaDump.argv.some((a) => a.startsWith("--set-gtid")));
    r.check("MariaDB's client writes into MariaDB", commands.mysqlRestoreCall(commands.writeTarget("mariadb", target), "app").argv.includes("mariadb") && commands.mysqlDumpers("mariadb").join() === "mariadb-dump");
    r.check(
      "MySQL is emptied with the character set it had",
      commands.mysqlEmptySql("app", "latin1", "latin1_swedish_ci") === "DROP DATABASE IF EXISTS `app`; CREATE DATABASE `app` CHARACTER SET latin1 COLLATE latin1_swedish_ci" &&
        commands.mysqlEmptySql("app", "x; DROP", null).endsWith("CHARACTER SET utf8mb4")
    );
    r.check("a connection is killed only by a number", commands.mysqlKillSql("42") === "KILL 42" && commands.mysqlKillSql("1; DROP") === null);
    const mongo = commands.mongoRestoreCall(commands.writeTarget("mongodb", target), "shop", "app");
    r.check("MongoDB under the destination's name", mongo.argv.includes("--nsFrom=shop.*") && mongo.argv.includes("--nsTo=app.*") && mongo.argv.includes("--drop"));
    const redis = commands.redisDumpCall(commands.readTarget("redis", { ...source, credentials: { ...source.credentials, password: "s3cr3t-redis" } }));
    const valkey = commands.redisDumpCall(commands.readTarget("valkey", source));
    r.check(
      "Redis and Valkey are read over the wire with their own cli, never with a BGSAVE that writes on production",
      redis.argv.slice(-4).join(" ") === "redis-cli --no-auth-warning --rdb -" &&
        valkey.argv.includes("valkey-cli") &&
        !redis.argv.some((a) => /bgsave|s3cr3t/i.test(a)) &&
        redis.env.REDISCLI_AUTH === "s3cr3t-redis"
    );
  }

  // --- the SQL it reads with ---------------------------------------------------------------------------------------
  {
    const statements = [...sql.PG_SCHEMA_SQL, ...sql.MYSQL_SCHEMA_SQL, sql.PG_AVAILABLE_EXTENSIONS_SQL];
    r.check("every statement of the inspection is a SELECT", statements.every((s) => /^SELECT /.test(s) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT)\b/i.test(s)));
    const parsed = sql.parseSchemaRows("postgresql", [
      ["t", "public", "users", 10, 8192],
      ["c", "public", "users", "email", "character varying(255)", "S", "varchar", true, 255, true, false],
      ["c", "public", "users", "data", "jsonb", "U", "jsonb", true, null, false, false],
      ["f", "public", "orders", "public", "users", ["user_id"]],
      ["e", "pgcrypto"],
    ]);
    const email = parsed.schema.tables[0].columns[0];
    r.check(
      "PostgreSQL's rows read back",
      email.kind === "text" && email.maxLength === 255 && email.unique && parsed.schema.tables[0].columns[1].kind === "json" && parsed.extensions.join() === "pgcrypto" && parsed.schema.foreignKeys[0].columns[0] === "user_id"
    );
    const mysqlParsed = sql.parseSchemaRows("mysql", [
      ["t", "users", 10, 16384],
      ["c", "users", "email", "varchar(255)", "varchar", 1, 255, 1, 0],
      ["c", "users", "total", "decimal(10,2)", "decimal", 0, null, 0, 0],
      ["f", "orders", "fk_user", "user_id", "users"],
    ]);
    r.check(
      "MySQL's too",
      mysqlParsed.schema.tables[0].columns[0].kind === "text" && mysqlParsed.schema.tables[0].columns[1].kind === "number" && !mysqlParsed.schema.tables[0].columns[1].nullable && mysqlParsed.schema.foreignKeys[0].refTable === "users"
    );
    const count = sql.ruleCountsSql("postgresql", [
      { index: 2, rule: { schema: "public", table: 'we"ird', column: null, action: "remove", value: null, condition: { column: "st", op: "!=", value: "it's" } } },
    ]);
    r.check("counts quote names and values", count === `SELECT json_build_array(2, (SELECT count(*) FROM "public"."we""ird" WHERE "st" IS NOT NULL AND concat("st") <> 'it''s'))`, count);
    const myCount = sql.ruleCountsSql("mysql", [{ index: 0, rule: { schema: "", table: "t`x", column: "c", action: "hash", value: null, condition: null } }]);
    r.check("on MySQL with backticks", myCount === "SELECT JSON_ARRAY(0, (SELECT count(`c`) FROM `t``x`))", myCount);
  }

  // --- the words ------------------------------------------------------------------------------------------
  {
    r.check("the outcome", text.outcomeSentence({ email: 12400, remove: 380 }, false) === "12.400 email sostituite, 380 righe rimosse.");
    r.check("one of each", text.outcomeSentence({ name: 1, remove: 1 }, false) === "1 nome sostituito, 1 riga rimossa.");
    r.check("a plain copy", text.outcomeSentence({}, true) === "Copiati così come sono, senza regole.");
    r.check("summed by action", JSON.stringify(text.countsByAction(["email", "email", "remove"], [2, 3, 4])) === JSON.stringify({ email: 5, remove: 4 }));
    r.check("the estimate", text.estimateSentence(1.8 * 1024 ** 3, "staging") === "Circa 1.8 GB, 4–6 minuti. Lo staging resta fermo durante la scrittura.", text.estimateSentence(1.8 * 1024 ** 3, "staging"));
    r.check("for a preview", text.estimateSentence(10 * 1024 ** 2, "preview").endsWith("L'anteprima resta ferma durante la scrittura."));
    r.check("the limit: 10 GB unless chosen", text.maxBytesOf(null) === 10 * 1024 ** 3 && text.maxBytesOf("20") === 20 * 1024 ** 3 && text.maxBytesOf("7") === 10 * 1024 ** 3);
    r.check("past it, refused", text.sizeProblem(11 * 1024 ** 3, 10 * 1024 ** 3)?.includes("più del limite") && text.sizeProblem(null, 1) === null);
    r.check("twice the size and the reserve must be free", text.spaceProblem(1024 ** 3, 3 * 1024 ** 3, 2 * 1024 ** 3) !== null && text.spaceProblem(1024 ** 3, 4 * 1024 ** 3, 2 * 1024 ** 3) === null);
    const lines4 = [
      'psql:<stdin>:120: ERROR:  invalid input syntax for type integer: "mario@rossi.it"',
      "DETAIL:  Key (email)=(mario@rossi.it) already exists.",
      "ERROR 1062 (23000) at line 45: Duplicate entry 'mario@rossi.it' for key 'users.email'",
      'CONTEXT:  COPY users, line 5, column email: "mario@rossi.it"',
    ].map(text.redactEngineLine);
    r.check("an engine's message keeps its words and loses the value", lines4.every((line) => !line.includes("mario@rossi.it")) && lines4[0].includes("invalid input syntax"), lines4.join(" | "));
    const whole = text.redactEngineText(
      'ERROR:  new row for relation "users" violates check constraint "users_age_check"\nDETAIL:  Failing row contains (17, Mario Rossi, via Roma 3, 1980-01-01).\nE11000 duplicate key error collection: shop.users index: email_1 dup key: { email: mario@rossi.it }'
    );
    r.check(
      "a failing row and a duplicate key lose their values, every line of an error",
      !/Mario|Roma|1980|mario@/.test(whole) && whole.includes("Failing row contains (…)") && whole.includes("dup key: { … }") && whole.split("\n").length === 3,
      whole
    );
    r.check("the steps", text.phaseSteps("staging", false).map((s) => s.label).join(" → ") === "Leggo la produzione → Anonimizzo → Scrivo nello staging → Riavvio lo staging");
    r.check(
      "stopping the app is shown with the writing, before anything is touched",
      text.phaseIndex("prepare") === text.phaseIndex("write") && text.COPY_PHASES.indexOf("prepare") < text.COPY_PHASES.indexOf("write")
    );
  }

  // --- the copy under way holds its databases ---------------------------------------------------------------------
  {
    const active = await loadTs(repoRoot, "services", "data-copy", "active.ts");
    const controller = active.claimDataCopy("copy-1", ["src", "dst"]);
    r.check("one copy at a time per server", controller !== null && active.claimDataCopy("copy-2", ["a", "b"]) === null);
    r.check("its two databases are held, no other", active.dataCopyHolds("src") && active.dataCopyHolds("dst") && !active.dataCopyHolds("other"));
    active.markFinishing("copy-2");
    r.check("another copy's marks change nothing", active.activeDataCopy()?.finishing === false);
    active.markFinishing("copy-1");
    r.check("past its point of no return it says so", active.activeDataCopy()?.finishing === true);
    active.releaseDataCopy("copy-2");
    r.check("only its own end releases it", active.activeDataCopyId() === "copy-1");
    active.releaseDataCopy("copy-1");
    r.check("and then nothing is held", active.activeDataCopyId() === null && !active.dataCopyHolds("src"));
  }

  // --- migration 073 ------------------------------------------------------------------------------------------
  {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, SqliteDialect } = require("kysely");
    const SQLite = require("better-sqlite3");
    const dir = join(repoRoot, "lib", "db", "migrations");
    const sqlite = new SQLite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
    const m073 = await import(pathToFileURL(join(dir, "073-data-copy.ts")).href);
    try {
      await m001.up(db);
      await m073.up(db);
      let again = true;
      try {
        await m073.up(db);
      } catch (err) {
        again = String(err);
      }
      r.check("migration 073 runs twice over the same store", again === true, String(again));
      const now = new Date().toISOString();
      sqlite
        .prepare(
          "insert into projects (id, name, slug, source_type, source_branch, runtime_type, builder_config, status, auto_deploy, webhook_secret, created_at, updated_at) values ('p1', 'Shop', 'shop', 'github', 'main', 'docker', '{}', 'stopped', 0, 's', ?, ?)"
        )
        .run(now, now);
      sqlite
        .prepare(
          "insert into services (id, name, type, version, status, port, credentials, config, project_id, created_at, updated_at) values ('s1', 'main', 'postgresql', '17', 'running', 5432, 'x', '{}', 'p1', ?, ?)"
        )
        .run(now, now);
      const insert = sqlite.prepare(
        `insert into data_copy_rules (id, project_id, service_id, "database", table_schema, table_name, column_name, action, value, position, created_at, updated_at) values (?, 'p1', 's1', 'shop', 'public', ?, ?, ?, ?, 0, ?, ?)`
      );
      insert.run("r1", "users", "email", "email", null, now, now);
      let duplicate = false;
      try {
        insert.run("r2", "users", "email", "hash", null, now, now);
      } catch {
        duplicate = true;
      }
      r.check("one rule per column", duplicate);
      insert.run("r3", "orders", null, "remove", JSON.stringify({ column: "status", op: "=", value: "test" }), now, now);
      insert.run("r4", "orders", null, "remove", null, now, now);
      r.check("removals have no column, and several may share a table", sqlite.prepare("select count(*) as n from data_copy_rules where column_name is null").get().n === 2);
      sqlite.prepare("insert into data_copies (id, environment_id, source_service_id, target_service_id, status, phase, started_at) values ('c1', 'p1', 's1', 's2', 'running', 'check', ?)").run(now);
      const copy = sqlite.prepare("select * from data_copies where id = 'c1'").get();
      r.check("a copy takes its defaults", copy.plain === 0 && copy.counts === null && copy.bytes_total === null);
      sqlite.prepare("delete from services where id = 's1'").run();
      r.check("a production database's rules go with it", sqlite.prepare("select count(*) as n from data_copy_rules").get().n === 0);
      r.check("its copies' history stays", sqlite.prepare("select count(*) as n from data_copies").get().n === 1);
      sqlite.prepare("delete from projects where id = 'p1'").run();
      r.check("an environment's copies go with it", sqlite.prepare("select count(*) as n from data_copies").get().n === 0);
    } finally {
      await db.destroy();
    }
  }

  return r.result();
}
