/**
 * The rules of one copy as the transformers apply them: grouped by table,
 * each column with what to write and how long it may be, each rule with its
 * counter. Built from the saved rules and the schema the copy read, which
 * says how long a column is and whether a fixed value is a number.
 *
 * Zero imports but types and one sibling: the unit suite loads it through
 * its own resolver.
 */

import type { ColumnAction, ColumnKind, CopyRule, SchemaInfo } from "./rules";
import { tableKey } from "./rules";
import { utf8 } from "./lines";

export interface ColumnPlan {
  /** The rule's index in the set, for its counter. */
  rule: number;
  action: ColumnAction;
  /** «Valore fisso», as bytes and as written. */
  fixed: Uint8Array | null;
  fixedText: string | null;
  maxLength: number | null;
  kind: ColumnKind;
}

export interface RemovePlan {
  rule: number;
  column: string;
  op: "=" | "!=";
  value: Uint8Array;
}

export interface TablePlan {
  schema: string;
  table: string;
  columns: Map<string, ColumnPlan>;
  /** The «Rimuovi righe» with no condition, by index: no row arrives. */
  removeAll: number | null;
  removeWhere: RemovePlan[];
}

export interface TableCount {
  schema: string;
  table: string;
  /** Rows that went on to the destination. */
  rows: number;
  removed: number;
}

/** What a transformer counted: values changed or rows removed per rule, and rows per table. */
export interface TransformStats {
  rules: number[];
  tables: Map<string, TableCount>;
}

export function newStats(ruleCount: number): TransformStats {
  return { rules: new Array<number>(ruleCount).fill(0), tables: new Map() };
}

export function tableCount(stats: TransformStats, schema: string, table: string): TableCount {
  const key = tableKey(schema, table);
  let count = stats.tables.get(key);
  if (!count) {
    count = { schema, table, rows: 0, removed: 0 };
    stats.tables.set(key, count);
  }
  return count;
}

/** The plans of a set of rules, by `tableKey`. Rules the preview refused never get here. */
export function buildPlans(rules: readonly CopyRule[], schema: SchemaInfo | null): Map<string, TablePlan> {
  const plans = new Map<string, TablePlan>();
  rules.forEach((rule, index) => {
    const key = tableKey(rule.schema, rule.table);
    let plan = plans.get(key);
    if (!plan) {
      plan = { schema: rule.schema, table: rule.table, columns: new Map(), removeAll: null, removeWhere: [] };
      plans.set(key, plan);
    }
    if (rule.action === "remove") {
      if (!rule.condition) plan.removeAll = plan.removeAll ?? index;
      else plan.removeWhere.push({ rule: index, column: rule.condition.column, op: rule.condition.op, value: utf8(rule.condition.value) });
      return;
    }
    if (rule.column === null || plan.columns.has(rule.column)) return;
    const column = schema?.tables
      .find((t) => t.schema === rule.schema && t.name === rule.table)
      ?.columns.find((c) => c.name === rule.column);
    plan.columns.set(rule.column, {
      rule: index,
      action: rule.action,
      fixed: rule.action === "fixed" && rule.value !== null ? utf8(rule.value) : null,
      fixedText: rule.action === "fixed" ? rule.value : null,
      maxLength: column?.maxLength ?? null,
      kind: column?.kind ?? "text",
    });
  });
  return plans;
}
