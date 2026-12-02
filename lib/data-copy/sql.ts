/**
 * The SQL the copy reads with, built where it can be read and tested.
 *
 * Every statement here is a read. Run against production by the preview and
 * by the copy's own check, inside the data browser's read-only session
 * (`default_transaction_read_only` and `BEGIN READ ONLY` on PostgreSQL,
 * `SET SESSION TRANSACTION READ ONLY` on MySQL); and against the destination,
 * once it is written, to count its rows. Each row comes back as one JSON array
 * whose first element says what it is, as in `lib/db-browser/sql-build.ts`,
 * whose quoting this reuses.
 *
 * Imports only files with none: the unit suite loads it through its resolver.
 */

import { myIdent, myText, pgIdent, pgLiteral } from "../db-browser/sql-build";
import { mysqlKind, pgKind, type CopyRule, type SchemaColumn, type SchemaForeignKey, type SchemaInfo, type SchemaTable } from "./rules";

/** Tables read at most: past this the schema is cut, and the preview says so. */
export const MAX_TABLES = 2000;

const PG_USER_TABLE = "c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'";

/**
 * PostgreSQL: tables, columns, foreign keys and extensions, each row tagged
 * `t`, `c`, `f`, `e`. A table's size is what its files hold, without the
 * indexes a dump does not carry — a partitioned one's, its partitions' — read
 * from the files rather than from statistics a table never analysed lacks.
 */
export const PG_SCHEMA_SQL: readonly string[] = [
  [
    "SELECT json_build_array('t', n.nspname, c.relname, CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END,",
    "  CASE WHEN c.relkind = 'p' THEN (SELECT coalesce(sum(pg_catalog.pg_table_size(p.relid)), 0)::bigint",
    "    FROM pg_catalog.pg_partition_tree(c.oid) p WHERE p.isleaf) ELSE pg_catalog.pg_table_size(c.oid) END)",
    "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
    `WHERE ${PG_USER_TABLE}`,
    `ORDER BY n.nspname, c.relname LIMIT ${MAX_TABLES + 1}`,
  ].join("\n"),
  [
    "SELECT json_build_array('c', n.nspname, c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),",
    "  t.typcategory::text, t.typname::text, NOT a.attnotnull,",
    "  CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 4 THEN a.atttypmod - 4 END,",
    "  EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisunique",
    "    AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum AND i.indpred IS NULL),",
    "  a.attgenerated <> '')",
    "FROM pg_catalog.pg_attribute a",
    "JOIN pg_catalog.pg_class c ON c.oid = a.attrelid",
    "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
    "JOIN pg_catalog.pg_type t ON t.oid = a.atttypid",
    `WHERE ${PG_USER_TABLE} AND a.attnum > 0 AND NOT a.attisdropped`,
    "ORDER BY n.nspname, c.relname, a.attnum",
  ].join("\n"),
  [
    "SELECT json_build_array('f', cn.nspname, cc.relname, rn.nspname, rc.relname,",
    "  (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)",
    "   JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum))",
    "FROM pg_catalog.pg_constraint con",
    "JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace",
    "JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace",
    "WHERE con.contype = 'f' AND con.conparentid = 0",
  ].join("\n"),
  "SELECT json_build_array('e', extname) FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql' ORDER BY extname",
];

/** What a PostgreSQL destination can install, to say which of production's extensions it lacks. */
export const PG_AVAILABLE_EXTENSIONS_SQL = "SELECT json_build_array('a', name) FROM pg_catalog.pg_available_extensions ORDER BY name";

/** MySQL and MariaDB: the same, from `information_schema`, for the session's database. */
export const MYSQL_SCHEMA_SQL: readonly string[] = [
  [
    "SELECT JSON_ARRAY('t', TABLE_NAME, TABLE_ROWS, DATA_LENGTH)",
    "FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'",
    `ORDER BY TABLE_NAME LIMIT ${MAX_TABLES + 1}`,
  ].join("\n"),
  [
    "SELECT JSON_ARRAY('c', c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, c.DATA_TYPE, c.IS_NULLABLE = 'YES',",
    "  c.CHARACTER_MAXIMUM_LENGTH,",
    "  EXISTS (SELECT 1 FROM information_schema.STATISTICS s WHERE s.TABLE_SCHEMA = c.TABLE_SCHEMA",
    "    AND s.TABLE_NAME = c.TABLE_NAME AND s.COLUMN_NAME = c.COLUMN_NAME AND s.NON_UNIQUE = 0",
    "    AND (SELECT COUNT(*) FROM information_schema.STATISTICS s2 WHERE s2.TABLE_SCHEMA = s.TABLE_SCHEMA",
    "      AND s2.TABLE_NAME = s.TABLE_NAME AND s2.INDEX_NAME = s.INDEX_NAME) = 1),",
    "  COALESCE(c.GENERATION_EXPRESSION, '') <> '')",
    "FROM information_schema.COLUMNS c",
    "JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME",
    "WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'",
    "ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION",
  ].join("\n"),
  [
    "SELECT JSON_ARRAY('f', TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME)",
    "FROM information_schema.KEY_COLUMN_USAGE",
    "WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL",
    "ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
  ].join("\n"),
];

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "t" || value === "true";
}

export interface ParsedSchema {
  schema: SchemaInfo;
  /** More tables than `MAX_TABLES`: the rest were not read. */
  truncated: boolean;
  /** PostgreSQL's extensions, plpgsql aside. */
  extensions: string[];
}

/** The rows of `PG_SCHEMA_SQL` or `MYSQL_SCHEMA_SQL`, already parsed from JSON. */
export function parseSchemaRows(family: "postgresql" | "mysql", rows: readonly unknown[][]): ParsedSchema {
  const tables = new Map<string, SchemaTable>();
  const key = (schema: string, name: string) => JSON.stringify([schema, name]);
  const foreignKeys: SchemaForeignKey[] = [];
  const mysqlKeys = new Map<string, SchemaForeignKey>();
  const extensions: string[] = [];
  let tableRows = 0;

  for (const row of rows) {
    const tag = row[0];
    if (family === "postgresql") {
      if (tag === "t" && typeof row[1] === "string" && typeof row[2] === "string") {
        tableRows++;
        if (tableRows > MAX_TABLES) continue;
        tables.set(key(row[1], row[2]), { schema: row[1], name: row[2], rows: num(row[3]), bytes: num(row[4]), columns: [] });
      } else if (tag === "c" && typeof row[1] === "string" && typeof row[2] === "string" && typeof row[3] === "string") {
        const table = tables.get(key(row[1], row[2]));
        if (!table) continue;
        const column: SchemaColumn = {
          name: row[3],
          type: typeof row[4] === "string" ? row[4] : "",
          kind: pgKind(String(row[5] ?? ""), String(row[6] ?? "")),
          nullable: truthy(row[7]),
          maxLength: num(row[8]),
          unique: truthy(row[9]),
          generated: truthy(row[10]),
        };
        table.columns.push(column);
      } else if (tag === "f" && typeof row[1] === "string" && typeof row[2] === "string" && Array.isArray(row[5])) {
        foreignKeys.push({
          schema: row[1],
          table: row[2],
          refSchema: String(row[3] ?? ""),
          refTable: String(row[4] ?? ""),
          columns: row[5].filter((c): c is string => typeof c === "string"),
        });
      } else if (tag === "e" && typeof row[1] === "string") {
        extensions.push(row[1]);
      }
      continue;
    }

    if (tag === "t" && typeof row[1] === "string") {
      tableRows++;
      if (tableRows > MAX_TABLES) continue;
      tables.set(key("", row[1]), { schema: "", name: row[1], rows: num(row[2]), bytes: num(row[3]), columns: [] });
    } else if (tag === "c" && typeof row[1] === "string" && typeof row[2] === "string") {
      const table = tables.get(key("", row[1]));
      if (!table) continue;
      table.columns.push({
        name: row[2],
        type: typeof row[3] === "string" ? row[3] : "",
        kind: mysqlKind(String(row[4] ?? "")),
        nullable: truthy(row[5]),
        maxLength: num(row[6]),
        unique: truthy(row[7]),
        generated: truthy(row[8]),
      });
    } else if (tag === "f" && typeof row[1] === "string" && typeof row[2] === "string" && typeof row[3] === "string") {
      const id = JSON.stringify([row[1], row[2]]);
      const fk = mysqlKeys.get(id) ?? { schema: "", table: row[1], columns: [], refSchema: "", refTable: String(row[4] ?? "") };
      fk.columns.push(row[3]);
      mysqlKeys.set(id, fk);
    }
  }

  return {
    schema: { tables: [...tables.values()], foreignKeys: [...foreignKeys, ...mysqlKeys.values()] },
    truncated: tableRows > MAX_TABLES,
    extensions,
  };
}

// --- what each rule touches ------------------------------------------------------------------------

/** `"public"."users"` or `` `users` ``. */
function tableRef(family: "postgresql" | "mysql", rule: { schema: string; table: string }): string {
  return family === "postgresql" ? `${pgIdent(rule.schema)}.${pgIdent(rule.table)}` : myIdent(rule.table);
}

function columnRef(family: "postgresql" | "mysql", column: string): string {
  return family === "postgresql" ? pgIdent(column) : myIdent(column);
}

/** The column as text, the way the dump writes it: PostgreSQL's output function, MySQL's CAST. */
function asText(family: "postgresql" | "mysql", column: string): string {
  return family === "postgresql" ? `concat(${pgIdent(column)})` : `CAST(${myIdent(column)} AS CHAR)`;
}

function literal(family: "postgresql" | "mysql", value: string): string {
  return family === "postgresql" ? pgLiteral(value) : myText(value);
}

/** How many values or rows one rule touches, as a scalar subquery. */
export function ruleCountExpr(family: "postgresql" | "mysql", rule: CopyRule): string {
  const from = tableRef(family, rule);
  if (rule.action !== "remove") return `(SELECT count(${columnRef(family, rule.column ?? "")}) FROM ${from})`;
  if (!rule.condition) return `(SELECT count(*) FROM ${from})`;
  const column = rule.condition.column;
  const op = rule.condition.op === "=" ? "=" : "<>";
  return `(SELECT count(*) FROM ${from} WHERE ${columnRef(family, column)} IS NOT NULL AND ${asText(family, column)} ${op} ${literal(family, rule.condition.value)})`;
}

/**
 * One statement for every rule: `[index, count]` per row. Only the rules the
 * schema accepts, by their index in the set: the others name what is not there.
 */
export function ruleCountsSql(family: "postgresql" | "mysql", rules: readonly { index: number; rule: CopyRule }[]): string | null {
  if (rules.length === 0) return null;
  const array = family === "postgresql" ? "json_build_array" : "JSON_ARRAY";
  return rules.map(({ index, rule }) => `SELECT ${array}(${index}, ${ruleCountExpr(family, rule)})`).join("\nUNION ALL\n");
}

/** Characters of a sample value read at most: enough for the fake to be the copy's. */
export const SAMPLE_CHARS = 1000;

/** Three values of each column rule, for expert mode, to whoever has the console on production. */
export function ruleSamplesSql(family: "postgresql" | "mysql", rules: readonly { index: number; rule: CopyRule }[]): string | null {
  const columns = rules.filter(({ rule }) => rule.column !== null);
  if (columns.length === 0) return null;
  return columns
    .map(({ index, rule }) => {
      const column = rule.column ?? "";
      if (family === "postgresql") {
        return (
          `SELECT json_build_array(${index}, (SELECT json_agg(v) FROM (SELECT left(${asText(family, column)}, ${SAMPLE_CHARS}) AS v ` +
          `FROM ${tableRef(family, rule)} WHERE ${pgIdent(column)} IS NOT NULL LIMIT 3) AS rp_s))`
        );
      }
      return (
        `SELECT JSON_ARRAY(${index}, (SELECT JSON_ARRAYAGG(v) FROM (SELECT LEFT(${asText(family, column)}, ${SAMPLE_CHARS}) AS v ` +
        `FROM ${tableRef(family, rule)} WHERE ${myIdent(column)} IS NOT NULL LIMIT 3) AS rp_s))`
      );
    })
    .join("\nUNION ALL\n");
}

/** Rows per table in the destination, once written, `[index, count]`: what the copy checks against what it sent. */
export function tableCountsSql(family: "postgresql" | "mysql", tables: readonly { schema: string; table: string }[], offset = 0): string | null {
  if (tables.length === 0) return null;
  const array = family === "postgresql" ? "json_build_array" : "JSON_ARRAY";
  return tables.map((t, i) => `SELECT ${array}(${offset + i}, (SELECT count(*) FROM ${tableRef(family, t)}))`).join("\nUNION ALL\n");
}

/** `[index, value]` rows into a map, ignoring anything else. */
export function indexedRows(rows: readonly unknown[][]): Map<number, unknown> {
  const out = new Map<number, unknown>();
  for (const row of rows) {
    if (typeof row[0] === "number" && Number.isInteger(row[0])) out.set(row[0], row[1]);
  }
  return out;
}
