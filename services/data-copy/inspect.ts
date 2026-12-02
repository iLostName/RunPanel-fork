import type { ServicesTable } from "@/lib/db/schema";
import { cleanMysqlError, cleanPgError, mysqlBatchLines, parseCsv, parseJsonArray } from "@/lib/db-browser/output";
import { mysqlPrepared, mysqlScript, type MysqlDialect } from "@/lib/db-browser/sql-build";
import { execArgs, mongoShellCall, type ServiceTarget } from "@/lib/service-exec";
import { SERVICE_ENGINES, clientAuthEnv, serviceEngine } from "@/lib/service-versions";
import type { CopyRule, RuleFamily } from "@/lib/data-copy/rules";
import { redactEngineText } from "@/lib/data-copy/text";
import {
  MYSQL_SCHEMA_SQL,
  PG_AVAILABLE_EXTENSIONS_SQL,
  PG_SCHEMA_SQL,
  indexedRows,
  parseSchemaRows,
  ruleCountsSql,
  ruleSamplesSql,
  tableCountsSql,
  type ParsedSchema,
} from "@/lib/data-copy/sql";
import { dockerTry } from "../docker/cli";
import { runInContainer } from "../db-browser/exec";
import { BrowseError, missingClient, runFailure } from "../db-browser/errors";

/**
 * Reading a database for a copy, and never writing.
 *
 * Production is read by the preview and by the copy's own check: the schema,
 * how many values or rows each rule touches, and for expert mode three values
 * of a column. Through the engine's client in its container, inside the data
 * browser's read-only session — `default_transaction_read_only` and
 * `BEGIN READ ONLY` on PostgreSQL, `SET SESSION TRANSACTION READ ONLY` and
 * `START TRANSACTION READ ONLY` on MySQL — with a time limit on every
 * statement. The destination is read the same way, once written, to count
 * what arrived.
 *
 * Nothing here logs what it reads: the values are the owner's data.
 */

const SCHEMA_MS = 15_000;
const COUNT_MS = 20_000;
const GRACE_MS = 5_000;
const SCHEMA_BYTES = 16 * 1024 * 1024;
const SMALL_BYTES = 2 * 1024 * 1024;

export class CopyReadError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "CopyReadError";
    this.status = status;
  }
}

function asReadError(err: unknown, who: string): CopyReadError {
  if (err instanceof CopyReadError) return err;
  if (err instanceof BrowseError) {
    const stopped = err.status === 409;
    // The engine's words, without a value they may quote.
    return new CopyReadError(
      stopped ? `${who} è fermo: avvialo e riprova.` : `${who} non ha risposto: ${redactEngineText(err.message)}`,
      stopped ? 409 : err.status >= 500 ? 502 : err.status
    );
  }
  return new CopyReadError(`${who} non ha risposto: ${redactEngineText(err instanceof Error ? err.message : String(err))}`);
}

/** Rows of JSON arrays from psql, in a read-only session. */
async function pgRead(target: ServiceTarget, database: string, statements: readonly string[], timeoutMs: number, maxBytes: number): Promise<unknown[][]> {
  const env = {
    PGPASSWORD: target.credentials.password,
    PGCLIENTENCODING: "UTF8",
    PGAPPNAME: "runpanel-data-copy",
    PGOPTIONS: [
      "-c default_transaction_read_only=on",
      `-c statement_timeout=${timeoutMs}`,
      "-c lock_timeout=3000",
      "-c standard_conforming_strings=on",
    ].join(" "),
  };
  const args = [
    ...execArgs(target, env),
    "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "--csv", "-t",
    "-P", "pager=off",
    "-U", target.credentials.user, "-d", database,
    "-c", "BEGIN READ ONLY",
    ...statements.flatMap((statement) => ["-c", statement]),
    "-c", "ROLLBACK",
  ];
  const run = await runInContainer(args, { env, timeoutMs: timeoutMs + GRACE_MS, maxBytes });
  if (missingClient(run)) throw new CopyReadError("psql non è disponibile nel container del database.", 501);
  if (run.code !== 0 || run.timedOut || run.overflow) throw runFailure(run, cleanPgError(run.stderr), Math.round(timeoutMs / 1000));
  const csv = parseCsv(run.stdout.toString("utf8"));
  if (!csv.complete) throw new CopyReadError("La risposta del database è arrivata incompleta.");
  return csv.records.map((record) => parseJsonArray(record[0] ?? "")).filter((row): row is unknown[] => row !== null);
}

/** Rows of JSON arrays from mysql or mariadb, in a read-only session. */
async function myRead(target: ServiceTarget, dialect: MysqlDialect, database: string, statements: readonly string[], timeoutMs: number, maxBytes: number): Promise<unknown[][]> {
  const client = SERVICE_ENGINES[dialect].binaries.client;
  const env = clientAuthEnv(dialect, target.credentials.password);
  const args = [
    ...execArgs(target, env, { interactive: true }),
    client, "-u", "root",
    "--default-character-set=utf8mb4", "--binary-mode", "--connect-timeout=5",
    "--batch", "--skip-column-names",
    "-D", database,
  ];
  // Fresh table sizes on MySQL 8 and later, which keep them for a day otherwise;
  // MariaDB has no such variable, and an unknown one would stop the script.
  const prelude = dialect === "mysql" ? ["SET SESSION information_schema_stats_expiry = 0;"] : [];
  const input = mysqlScript([...prelude, ...statements.map(mysqlPrepared)], timeoutMs, dialect);
  const run = await runInContainer(args, { env, input, timeoutMs: timeoutMs + GRACE_MS, maxBytes });
  if (missingClient(run)) throw new CopyReadError(`Il client ${client} non è disponibile nel container del database.`, 501);
  if (run.code !== 0 || run.timedOut || run.overflow) throw runFailure(run, cleanMysqlError(run.stderr), Math.round(timeoutMs / 1000));
  return mysqlBatchLines(run.stdout.toString("utf8"))
    .map((line) => parseJsonArray(line))
    .filter((row): row is unknown[] => row !== null);
}

function dialectOf(type: string): MysqlDialect {
  return type === "mariadb" ? "mariadb" : "mysql";
}

async function read(
  family: RuleFamily,
  type: string,
  target: ServiceTarget,
  database: string,
  statements: readonly string[],
  timeoutMs: number,
  maxBytes: number
): Promise<unknown[][]> {
  return family === "postgresql"
    ? pgRead(target, database, statements, timeoutMs, maxBytes)
    : myRead(target, dialectOf(type), database, statements, timeoutMs, maxBytes);
}

/** Production's tables, columns, foreign keys and (PostgreSQL) extensions. */
export async function readSchema(family: RuleFamily, type: string, source: ServiceTarget, database: string): Promise<ParsedSchema> {
  try {
    const rows = await read(family, type, source, database, family === "postgresql" ? PG_SCHEMA_SQL : MYSQL_SCHEMA_SQL, SCHEMA_MS, SCHEMA_BYTES);
    return parseSchemaRows(family, rows);
  } catch (err) {
    throw asReadError(err, "Il database della produzione");
  }
}

/** Values or rows each rule touches, by index; null where the database did not answer in time. */
export async function ruleCounts(
  family: RuleFamily,
  type: string,
  source: ServiceTarget,
  database: string,
  rules: readonly { index: number; rule: CopyRule }[],
  total: number
): Promise<(number | null)[]> {
  const out: (number | null)[] = new Array<number | null>(total).fill(null);
  const statement = ruleCountsSql(family, rules);
  if (!statement) return out;
  try {
    const rows = indexedRows(await read(family, type, source, database, [statement], COUNT_MS, SMALL_BYTES));
    for (const [index, value] of rows) {
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
      if (index >= 0 && index < total) out[index] = n;
    }
  } catch {
    // A big table can take longer than a preview should: the counts stay unknown, nothing else does.
  }
  return out;
}

/** Up to three values of each column rule, as text: only for expert mode, to whoever has production's console. */
export async function ruleSamples(
  family: RuleFamily,
  type: string,
  source: ServiceTarget,
  database: string,
  rules: readonly { index: number; rule: CopyRule }[]
): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  const statement = ruleSamplesSql(family, rules);
  if (!statement) return out;
  try {
    const rows = indexedRows(await read(family, type, source, database, [statement], COUNT_MS, SMALL_BYTES));
    for (const [index, value] of rows) {
      out.set(index, Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 3) : []);
    }
  } catch {
    /* samples are a courtesy: without them the preview still says everything that matters */
  }
  return out;
}

/** Production's extensions the destination's server cannot install, or null when it did not answer. */
export async function missingExtensions(target: ServiceTarget, extensions: readonly string[]): Promise<string[] | null> {
  if (extensions.length === 0) return [];
  try {
    const rows = await pgRead(target, "postgres", [PG_AVAILABLE_EXTENSIONS_SQL], SCHEMA_MS, SMALL_BYTES);
    const available = new Set(rows.filter((row) => row[0] === "a" && typeof row[1] === "string").map((row) => row[1] as string));
    return extensions.filter((name) => !available.has(name));
  } catch {
    return null;
  }
}

/**
 * Rows per table in the destination once written, by index: what the copy
 * compares with what it sent. In batches, so a database of a thousand tables
 * is a few statements and not one enormous one.
 */
export async function destinationCounts(
  family: RuleFamily,
  type: string,
  target: ServiceTarget,
  database: string,
  tables: readonly { schema: string; table: string }[]
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const batch = 100;
  for (let offset = 0; offset < tables.length; offset += batch) {
    const statement = tableCountsSql(family, tables.slice(offset, offset + batch), offset);
    if (!statement) continue;
    let rows: unknown[][];
    try {
      rows = await read(family, type, target, database, [statement], 120_000, SMALL_BYTES);
    } catch (err) {
      throw asReadError(err, "Il database dell'ambiente");
    }
    for (const [index, value] of indexedRows(rows)) {
      const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
      if (n !== null) out.set(index, n);
    }
  }
  return out;
}

/** Whether a database's container is up. */
export async function containerRunning(containerName: string): Promise<boolean> {
  const result = await dockerTry(["inspect", "-f", "{{.State.Running}}", containerName], { timeout: 10_000 });
  return result?.stdout.trim() === "true";
}

/**
 * A size for the engines without rules: MongoDB's data size for one database,
 * the memory Redis or Valkey use for the whole server. Null when it does not say.
 */
export async function plainSize(service: ServicesTable, target: ServiceTarget, database: string | null): Promise<number | null> {
  const engine = serviceEngine(service.type);
  if (!engine) return null;
  if (engine.family === "redis") {
    const env = clientAuthEnv(service.type, target.credentials.password);
    const result = await dockerTry([...execArgs(target, env), engine.binaries.client, "--no-auth-warning", "INFO", "memory"], { env, timeout: 15_000 });
    const match = result ? /^used_memory:(\d+)/m.exec(result.stdout) : null;
    return match ? Number(match[1]) : null;
  }
  if (engine.family === "mongodb" && database) {
    for (const binary of ["mongosh", "mongo"]) {
      const { env, argv } = mongoShellCall(target, binary, { database, script: "print(db.stats().dataSize)" });
      const result = await dockerTry([...execArgs(target, env), ...argv], { env, timeout: 15_000 });
      if (!result) continue;
      const match = /(\d+)\s*$/.exec(result.stdout.trim());
      return match ? Number(match[1]) : null;
    }
  }
  return null;
}
