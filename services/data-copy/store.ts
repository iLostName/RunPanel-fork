import { getDb, nowIso } from "@/lib/db";
import type { DataCopiesTable, DataCopyRulesTable } from "@/lib/db/schema";
import { generateId } from "@/lib/utils";
import { CONDITION_OPS, isCopyAction, type CopyAction, type CopyRule, type RowCondition } from "@/lib/data-copy/rules";

/**
 * The rows of a copy: the rules a production keeps for each of its databases
 * (`data_copy_rules`), and every copy made from them (`data_copies`).
 * Migration 073.
 */

function conditionOf(value: string | null): RowCondition | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<RowCondition>;
    if (typeof parsed.column !== "string" || typeof parsed.value !== "string") return null;
    if (!(CONDITION_OPS as readonly unknown[]).includes(parsed.op)) return null;
    return { column: parsed.column, op: parsed.op as RowCondition["op"], value: parsed.value };
  } catch {
    return null;
  }
}

export function ruleFromRow(row: Pick<DataCopyRulesTable, "table_schema" | "table_name" | "column_name" | "action" | "value">): CopyRule | null {
  if (!isCopyAction(row.action)) return null;
  const action: CopyAction = row.action;
  return {
    schema: row.table_schema,
    table: row.table_name,
    column: action === "remove" ? null : row.column_name,
    action,
    value: action === "fixed" ? (row.value ?? "") : null,
    condition: action === "remove" ? conditionOf(row.value) : null,
  };
}

function storedValue(rule: CopyRule): string | null {
  if (rule.action === "fixed") return rule.value ?? "";
  if (rule.action === "remove" && rule.condition) return JSON.stringify(rule.condition);
  return null;
}

/** The rules of one production database and logical database, in their order. */
export async function rulesFor(serviceId: string, database: string): Promise<CopyRule[]> {
  const db = await getDb();
  const rows = await db
    .selectFrom("data_copy_rules")
    .selectAll()
    .where("service_id", "=", serviceId)
    .where("database", "=", database)
    .orderBy("position", "asc")
    .execute();
  return rows.map(ruleFromRow).filter((rule): rule is CopyRule => rule !== null);
}

export interface RuleSet {
  serviceId: string;
  database: string;
  rules: CopyRule[];
  updatedAt: string | null;
}

/** Every set a production keeps, one per database and logical database. */
export async function ruleSetsOf(productionId: string): Promise<RuleSet[]> {
  const db = await getDb();
  const rows = await db
    .selectFrom("data_copy_rules")
    .selectAll()
    .where("project_id", "=", productionId)
    .orderBy("service_id", "asc")
    .orderBy("database", "asc")
    .orderBy("position", "asc")
    .execute();
  const sets = new Map<string, RuleSet>();
  for (const row of rows) {
    const key = JSON.stringify([row.service_id, row.database]);
    const set = sets.get(key) ?? { serviceId: row.service_id, database: row.database, rules: [], updatedAt: null };
    const rule = ruleFromRow(row);
    if (rule) set.rules.push(rule);
    if (!set.updatedAt || row.updated_at > set.updatedAt) set.updatedAt = row.updated_at;
    sets.set(key, set);
  }
  return [...sets.values()];
}

/** The whole set of one database, replaced in one transaction: a set saved halfway is worse than none. */
export async function replaceRules(input: {
  productionId: string;
  serviceId: string;
  database: string;
  rules: readonly CopyRule[];
  userId: string | null;
}): Promise<void> {
  const db = await getDb();
  const now = nowIso();
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("data_copy_rules").where("service_id", "=", input.serviceId).where("database", "=", input.database).execute();
    if (input.rules.length === 0) return;
    await trx
      .insertInto("data_copy_rules")
      .values(
        input.rules.map((rule, position) => ({
          id: generateId(),
          project_id: input.productionId,
          service_id: input.serviceId,
          database: input.database,
          table_schema: rule.schema,
          table_name: rule.table,
          column_name: rule.column,
          action: rule.action,
          value: storedValue(rule),
          position,
          created_by: input.userId,
          created_at: now,
          updated_at: now,
        }))
      )
      .execute();
  });
}

// --- the configuration export ---------------------------------------------------------------------

/** One set as the configuration export carries it: the database by id and by name, for another server or project. */
export interface ExportedRuleSet {
  service: { id: string; name: string; type: string };
  database: string;
  rules: CopyRule[];
}

export async function exportedRules(projectId: string): Promise<ExportedRuleSet[]> {
  const db = await getDb();
  const sets = await ruleSetsOf(projectId);
  if (sets.length === 0) return [];
  const services = await db
    .selectFrom("services")
    .select(["id", "name", "type"])
    .where("id", "in", sets.map((set) => set.serviceId))
    .where("trashed_at", "is", null)
    .execute();
  return sets.flatMap((set) => {
    const service = services.find((s) => s.id === set.serviceId);
    return service ? [{ service: { id: service.id, name: service.name, type: service.type }, database: set.database, rules: set.rules }] : [];
  });
}

/**
 * Put back the sets of an exported project, under the project it is restored
 * into: each set replaces the one of the same database, found by id among the
 * project's databases, else by name. A set whose database is not there is
 * skipped and named. Returns how many sets came back, and which did not.
 */
export async function restoreRules(projectId: string, sets: readonly unknown[]): Promise<{ restored: number; missing: string[] }> {
  const db = await getDb();
  const services = await db
    .selectFrom("services")
    .select(["id", "name", "type"])
    .where("project_id", "=", projectId)
    .where("trashed_at", "is", null)
    .execute();
  let restored = 0;
  const missing: string[] = [];
  for (const raw of sets.slice(0, 100)) {
    const set = (raw ?? {}) as Partial<ExportedRuleSet>;
    const wanted = set.service;
    if (!wanted || typeof wanted.name !== "string" || typeof set.database !== "string" || !Array.isArray(set.rules)) continue;
    const service =
      services.find((s) => s.id === wanted.id && s.type === wanted.type) ?? services.find((s) => s.name === wanted.name && s.type === wanted.type);
    if (!service) {
      missing.push(wanted.name);
      continue;
    }
    const rules = set.rules
      .map((rule) => ruleFromRow({
        table_schema: typeof rule?.schema === "string" ? rule.schema : "",
        table_name: typeof rule?.table === "string" ? rule.table : "",
        column_name: typeof rule?.column === "string" ? rule.column : null,
        action: typeof rule?.action === "string" ? rule.action : "",
        value: rule?.action === "remove" ? (rule.condition ? JSON.stringify(rule.condition) : null) : typeof rule?.value === "string" ? rule.value : null,
      }))
      .filter((rule): rule is CopyRule => rule !== null && rule.table !== "" && (rule.action === "remove" || rule.column !== null));
    await replaceRules({ productionId: projectId, serviceId: service.id, database: set.database.slice(0, 63), rules, userId: null });
    restored++;
  }
  return { restored, missing };
}

// --- the copies ------------------------------------------------------------------------------------------

/** What a copy counted, saved with it: numbers and names, never a value. */
export interface CopyCounts {
  /** Per rule, in the order of the set: what it is, and how many values it changed or rows it removed. */
  rules: { label: string; action: CopyAction; count: number }[];
  /** Rows written per table. */
  tables: { label: string; rows: number; removed: number }[];
}

export function parseCounts(text: string | null): CopyCounts | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as CopyCounts;
    return Array.isArray(parsed.rules) && Array.isArray(parsed.tables) ? parsed : null;
  } catch {
    return null;
  }
}

export async function insertCopy(row: Omit<DataCopiesTable, "counts" | "error" | "finished_at" | "bytes_done">): Promise<void> {
  const db = await getDb();
  await db
    .insertInto("data_copies")
    .values({ ...row, counts: null, error: null, finished_at: null, bytes_done: null })
    .execute();
}

export async function updateCopy(id: string, patch: Partial<Omit<DataCopiesTable, "id">>): Promise<void> {
  const db = await getDb();
  await db.updateTable("data_copies").set(patch).where("id", "=", id).execute();
}

export async function getCopy(id: string): Promise<DataCopiesTable | null> {
  const db = await getDb();
  return (await db.selectFrom("data_copies").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

/** An environment's last copies, newest first. */
export async function copiesOf(environmentId: string, limit = 10): Promise<DataCopiesTable[]> {
  const db = await getDb();
  return db
    .selectFrom("data_copies")
    .selectAll()
    .where("environment_id", "=", environmentId)
    .orderBy("started_at", "desc")
    .limit(limit)
    .execute();
}

/** Every copy still marked running: at boot, the ones a restart cut short. */
export async function runningCopies(): Promise<DataCopiesTable[]> {
  const db = await getDb();
  return db.selectFrom("data_copies").selectAll().where("status", "=", "running").execute();
}
