/**
 * What a copy runs in the containers, as argv: built here so the unit suite
 * can read every command, and so the line between reading and writing is a
 * line in the types.
 *
 * Reading production takes a `ReadTarget`, writing takes a `WriteTarget`, and
 * the two cannot be mistaken for each other: `writeTarget()` is the only way
 * to make one, from the destination's service row alone, after the guards
 * (lib/data-copy/guards.ts) have said it is the environment's. Every command
 * that changes a database — emptying it, restoring into it — takes a
 * `WriteTarget`, so none can be pointed at production by a slip of a
 * variable.
 *
 * Passwords go as in every other call of the panel: the name on argv, the
 * value in the docker process's environment (lib/service-exec.ts).
 */

import { execArgs, mongoToolCall, type ServiceTarget } from "../service-exec";
import { SERVICE_ENGINES, clientAuthEnv } from "../service-versions";

export interface DockerCall {
  argv: string[];
  env: Record<string, string>;
}

/** Production's database, which the copy only ever reads. */
export interface ReadTarget extends ServiceTarget {
  readonly role: "read";
  readonly type: string;
}

/** The environment's database: the only one a copy writes into. */
export interface WriteTarget extends ServiceTarget {
  readonly role: "write";
  readonly type: string;
}

export function readTarget(type: string, target: ServiceTarget): ReadTarget {
  return { ...target, role: "read", type };
}

/** Called once, with the destination's row, after the guards. */
export function writeTarget(type: string, target: ServiceTarget): WriteTarget {
  return { ...target, role: "write", type };
}

function mysqlType(type: string): "mysql" | "mariadb" {
  return type === "mariadb" ? "mariadb" : "mysql";
}

/** `"name"`, for a database whose name the guards already held to letters, digits and `_`. */
function pgName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function myName(name: string): string {
  return "`" + name.replace(/`/g, "``") + "`";
}

/** A PostgreSQL string: the sessions keep `standard_conforming_strings` on, so only quotes double. */
function pgText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A MySQL string: backslashes and quotes escaped. */
function myText(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

// --- reading production --------------------------------------------------------------------------

/**
 * PostgreSQL, the database alone and into itself: no `--create` and no
 * `--clean`, which would name production's database and drop it on the way
 * in. Partitions load through their root, where the rules are.
 */
export function pgDumpCall(source: ReadTarget, database: string): DockerCall {
  const env = { PGPASSWORD: source.credentials.password };
  return {
    env,
    argv: [
      ...execArgs(source, env),
      "pg_dump",
      "-U", source.credentials.user,
      "--format=plain",
      "--no-owner",
      "--no-privileges",
      "--load-via-partition-root",
      "-d", database,
    ],
  };
}

/**
 * MySQL and MariaDB: one database without `--databases`, which would write
 * `CREATE DATABASE` and `USE` with production's name; every INSERT with its
 * columns, which the rules need; in one consistent snapshot, without a lock.
 */
export function mysqlDumpCall(source: ReadTarget, binary: string, database: string): DockerCall {
  const type = mysqlType(source.type);
  const env = clientAuthEnv(type, source.credentials.password);
  return {
    env,
    argv: [
      ...execArgs(source, env),
      binary,
      "-u", "root",
      "--single-transaction",
      "--quick",
      "--routines",
      "--triggers",
      "--events",
      "--hex-blob",
      "--default-character-set=utf8mb4",
      "--complete-insert",
      // MySQL only: MariaDB's dumper does not know it.
      ...(type === "mysql" ? ["--set-gtid-purged=OFF"] : []),
      database,
    ],
  };
}

/** The dumpers an image may ship, in the order they are tried. */
export function mysqlDumpers(type: string): readonly string[] {
  return SERVICE_ENGINES[mysqlType(type)].binaries.dump;
}

// --- writing the environment's database ------------------------------------------------------------

/**
 * The anonymised dump into the destination, in one transaction: a statement
 * that fails stops the script and nothing of it stays. `-f -` because
 * `--single-transaction` needs a file, and stdin is one.
 */
export function pgRestoreCall(target: WriteTarget, database: string): DockerCall {
  const env = { PGPASSWORD: target.credentials.password };
  return {
    env,
    argv: [
      ...execArgs(target, env, { interactive: true }),
      "psql", "-X", "-q",
      "-v", "ON_ERROR_STOP=1",
      "--single-transaction",
      "-U", target.credentials.user,
      "-d", database,
      "-f", "-",
    ],
  };
}

/** Statements on the destination's maintenance database, one transaction each. */
export function pgAdminCall(target: WriteTarget, statements: string[]): DockerCall {
  const env = { PGPASSWORD: target.credentials.password };
  return {
    env,
    argv: [
      ...execArgs(target, env),
      "psql", "-X", "-q", "-tA",
      "-v", "ON_ERROR_STOP=1",
      "-U", target.credentials.user,
      "-d", "postgres",
      ...statements.flatMap((statement) => ["-c", statement]),
    ],
  };
}

/** Who else is connected to the destination's database. */
export function pgSessionsSql(database: string): string {
  return `SELECT count(*) FROM pg_stat_activity WHERE datname = ${pgText(database)} AND pid <> pg_backend_pid()`;
}

/**
 * The destination's database dropped and made again, empty. `force` ends the
 * sessions still on it: only to clean up after a copy that wrote into it and
 * did not finish, which is what was confirmed — never before writing.
 */
export function pgEmptyStatements(database: string, force: boolean): string[] {
  return [`DROP DATABASE IF EXISTS ${pgName(database)}${force ? " WITH (FORCE)" : ""}`, `CREATE DATABASE ${pgName(database)}`];
}

export function mysqlRestoreCall(target: WriteTarget, database: string): DockerCall {
  const type = mysqlType(target.type);
  const env = clientAuthEnv(type, target.credentials.password);
  return {
    env,
    argv: [
      ...execArgs(target, env, { interactive: true }),
      SERVICE_ENGINES[type].binaries.client,
      "-u", "root",
      "--default-character-set=utf8mb4",
      database,
    ],
  };
}

export function mysqlAdminCall(target: WriteTarget, sql: string): DockerCall {
  const type = mysqlType(target.type);
  const env = clientAuthEnv(type, target.credentials.password);
  return {
    env,
    argv: [...execArgs(target, env), SERVICE_ENGINES[type].binaries.client, "-u", "root", "-N", "-B", "-e", sql],
  };
}

export function mysqlCharsetSql(database: string): string {
  return `SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${myText(database)}`;
}

export function mysqlSessionsSql(database: string): string {
  return `SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ${myText(database)} AND ID <> CONNECTION_ID()`;
}

const CHARSET = /^[a-z0-9_]{1,64}$/;

/** Dropped and made again with the character set it had, so what the app creates later is as before. */
export function mysqlEmptySql(database: string, charset: string | null, collation: string | null): string {
  const set = charset && CHARSET.test(charset) ? charset : "utf8mb4";
  const collate = collation && CHARSET.test(collation) ? ` COLLATE ${collation}` : "";
  return `DROP DATABASE IF EXISTS ${myName(database)}; CREATE DATABASE ${myName(database)} CHARACTER SET ${set}${collate}`;
}

/** Ends a connection still on the destination's database, by the id the server gave it. */
export function mysqlKillSql(id: string): string | null {
  return /^\d{1,20}$/.test(id) ? `KILL ${id}` : null;
}

/** MongoDB: production's database restored under the environment's name, every collection dropped first. */
export function mongoRestoreCall(target: WriteTarget, from: string, to: string): DockerCall {
  const { env, argv } = mongoToolCall(target, [
    "mongorestore",
    "--archive",
    "--gzip",
    "--drop",
    `--nsInclude=${from}.*`,
    `--nsFrom=${from}.*`,
    `--nsTo=${to}.*`,
  ]);
  return { env, argv: [...execArgs(target, env, { interactive: true }), ...argv] };
}

/**
 * Redis and Valkey: a snapshot over the replication protocol, to stdout. Never
 * the backups' BGSAVE fallback, which makes production fork and rewrite its
 * own file: a copy only reads, and a server too old for `--rdb -` says so.
 */
export function redisDumpCall(source: ReadTarget): DockerCall {
  const env = clientAuthEnv(source.type, source.credentials.password);
  const cli = source.type === "valkey" ? SERVICE_ENGINES.valkey.binaries.client : SERVICE_ENGINES.redis.binaries.client;
  return { env, argv: [...execArgs(source, env), cli, "--no-auth-warning", "--rdb", "-"] };
}

/** And read with its own tools, one database. */
export function mongoDumpCall(source: ReadTarget, database: string): DockerCall {
  const { env, argv } = mongoToolCall(source, ["mongodump", "--archive", "--gzip", `--db=${database}`]);
  return { env, argv: [...execArgs(source, env), ...argv] };
}
