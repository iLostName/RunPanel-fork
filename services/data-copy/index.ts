import fs from "fs";
import { createHmac } from "crypto";
import { SERVICE_ACTIONS, satisfies, serviceAccess, type Principal, type ServiceAction } from "@/lib/authz";
import { config } from "@/lib/config";
import { decrypt, purposeKey } from "@/lib/crypto";
import { getDb } from "@/lib/db";
import type { DataCopiesTable, ProjectsTable, ServicesTable } from "@/lib/db/schema";
import { parseValue } from "@/lib/env-refs";
import { environmentKindOf } from "@/lib/environments";
import { serviceRef } from "@/lib/principal";
import { engineName, serviceFamily } from "@/lib/service-versions";
import { getSetting } from "@/lib/settings";
import { fakeValue } from "@/lib/data-copy/fake";
import { utf8 } from "@/lib/data-copy/lines";
import { copyBlocker, databaseNameProblem, engineFamily, environmentProblem } from "@/lib/data-copy/guards";
import {
  analyzeRules,
  familyHasRules,
  rulesHash,
  suggestRules,
  type CopyAnalysis,
  type CopyRule,
  type RuleFamily,
  type SchemaTable,
} from "@/lib/data-copy/rules";
import {
  MAX_GB_SETTING,
  countsByAction,
  estimateSentence,
  maxBytesOf,
  outcomeSentence,
  sizeProblem,
  spaceProblem,
} from "@/lib/data-copy/text";
import { readTarget } from "@/lib/data-copy/commands";
import { loadEntries } from "../env-writes";
import { serviceTarget } from "../service-databases";
import { FREE_SPACE_RESERVE } from "../backup/paths";
import { activeDataCopy } from "./active";
import { containerRunning, missingExtensions, plainSize, readSchema, ruleCounts, ruleSamples, CopyReadError } from "./inspect";
import { copiesOf, parseCounts, ruleSetsOf, rulesFor } from "./store";

/**
 * «Copia i dati da produzione», seen from the routes: what an environment can
 * copy from where to where (`overview`), what a copy would do (`preview`,
 * which writes nothing), and the checks before one starts. The copy itself is
 * `run.ts`; the rows, `store.ts`.
 */

export interface CopyFamily {
  environment: ProjectsTable;
  production: ProjectsTable | null;
}

/** The environment and its production, by the environment's id; null for a project that is not there. */
export async function copyFamily(environmentId: string): Promise<CopyFamily | null> {
  const db = await getDb();
  const environment = await db.selectFrom("projects").selectAll().where("id", "=", environmentId).executeTakeFirst();
  if (!environment) return null;
  const production = environment.environment_of
    ? ((await db.selectFrom("projects").selectAll().where("id", "=", environment.environment_of).executeTakeFirst()) ?? null)
    : null;
  return { environment, production };
}

/** Whether this principal may do `action` on a database, the way `requireService` decides. */
export async function serviceAllows(principal: Principal, serviceId: string, action: ServiceAction): Promise<boolean> {
  const ref = await serviceRef(serviceId);
  if (!ref) return false;
  return satisfies(serviceAccess(principal, ref), SERVICE_ACTIONS[action]);
}

function credentialsDatabase(service: ServicesTable): string | null {
  try {
    const parsed = JSON.parse(decrypt(service.credentials)) as { database?: unknown };
    return typeof parsed.database === "string" && parsed.database ? parsed.database : null;
  } catch {
    return null;
  }
}

export interface CopyDatabase {
  id: string;
  name: string;
  /** The technical name, fixed for life: what a `${{ db.… }}` reference names. */
  serviceName: string;
  type: string;
  engine: string;
  version: string;
  status: string;
  family: string | null;
  /** Whether rules apply: PostgreSQL, MySQL and MariaDB. */
  rulesApply: boolean;
  /** The logical database the app uses, the one copied by default; null for Redis and Valkey. */
  database: string | null;
  /** Others the panel knows of in it (`service_databases`). */
  databases: string[];
}

async function describe(services: readonly ServicesTable[]): Promise<CopyDatabase[]> {
  if (services.length === 0) return [];
  const db = await getDb();
  const named = await db.selectFrom("service_databases").select(["service_id", "name"]).where("service_id", "in", services.map((s) => s.id)).execute();
  return services.map((service) => {
    const family = serviceFamily(service.type);
    const main = family === "redis" ? null : credentialsDatabase(service);
    const others = named.filter((row) => row.service_id === service.id).map((row) => row.name);
    return {
      id: service.id,
      name: service.display_name || service.name,
      serviceName: service.name,
      type: service.type,
      engine: engineName(service.type),
      version: service.version,
      status: service.status,
      family,
      rulesApply: familyHasRules(family),
      database: main,
      databases: family === "redis" ? [] : [...new Set([...(main ? [main] : []), ...others])],
    };
  });
}

/** The databases of a project that a copy can use, out of the trash. */
async function databasesOf(projectId: string): Promise<ServicesTable[]> {
  const db = await getDb();
  return db
    .selectFrom("services")
    .selectAll()
    .where("project_id", "=", projectId)
    .where("trashed_at", "is", null)
    .orderBy("created_at", "asc")
    .execute();
}

/**
 * The environment's own variables that read a database of production: with
 * one of them the app does not use what a copy writes. A preview's include
 * the variables every preview receives.
 */
async function readsProduction(environment: ProjectsTable, production: ProjectsTable): Promise<{ key: string; service: string }[]> {
  const entries = [
    ...(await loadEntries({ scope: "project", projectId: environment.id })),
    ...(environmentKindOf(environment) === "preview" ? await loadEntries({ scope: "previews", projectId: production.id }) : []),
  ];
  const out: { key: string; service: string }[] = [];
  for (const entry of entries) {
    if (!("value" in entry)) continue;
    for (const ref of parseValue(entry.value).refs) {
      if (ref.kind === "db" && ref.project === production.slug) out.push({ key: entry.key, service: ref.service });
    }
  }
  return out;
}

export interface CopyView {
  id: string;
  sourceId: string;
  targetId: string;
  sourceName: string;
  targetName: string;
  sourceDatabase: string | null;
  targetDatabase: string | null;
  status: string;
  phase: string;
  plain: boolean;
  bytesTotal: number | null;
  bytesDone: number | null;
  startedAt: string;
  finishedAt: string | null;
  heartbeatAt: string | null;
  error: string | null;
  /** «12.400 email sostituite, 380 righe rimosse.», for a copy that worked. */
  outcome: string | null;
  counts: ReturnType<typeof parseCounts>;
}

export function copyView(row: DataCopiesTable, names: ReadonlyMap<string, string>): CopyView {
  const counts = parseCounts(row.counts);
  return {
    id: row.id,
    sourceId: row.source_service_id,
    targetId: row.target_service_id,
    sourceName: names.get(row.source_service_id) ?? "database eliminato",
    targetName: names.get(row.target_service_id) ?? "database eliminato",
    sourceDatabase: row.source_database,
    targetDatabase: row.target_database,
    status: row.status,
    phase: row.phase,
    plain: row.plain === 1,
    bytesTotal: row.bytes_total,
    bytesDone: row.bytes_done,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    heartbeatAt: row.heartbeat_at,
    error: row.error,
    outcome:
      row.status === "success" && counts
        ? outcomeSentence(countsByAction(counts.rules.map((r) => r.action), counts.rules.map((r) => r.count)), row.plain === 1)
        : null,
    counts,
  };
}

/** Names of the databases a list of copies mentions, deleted ones aside. */
export async function serviceNames(ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const db = await getDb();
  // A copy names the database it used wherever it is now, in the trash said so.
  const rows = await db
    .selectFrom("services")
    .select(["id", "name", "display_name", "trashed_at"])
    .where("id", "in", [...new Set(ids)])
    .execute();
  return new Map(rows.map((row) => [row.id, `${row.display_name || row.name}${row.trashed_at ? " (nel cestino)" : ""}`]));
}

/** What the dialog opens on: who can be copied where, the rules, the last copies. */
export async function overview(family: CopyFamily, principal: Principal) {
  const { environment, production } = family;
  const blocker = environmentProblem(environment, production);
  const kind = environmentKindOf(environment);
  const [sources, targets] = production && !blocker ? await Promise.all([databasesOf(production.id), databasesOf(environment.id)]) : [[], []];
  const copies = await copiesOf(environment.id);
  const names = await serviceNames(copies.flatMap((c) => [c.source_service_id, c.target_service_id]));
  const active = activeDataCopy();
  return {
    environment: { id: environment.id, name: environment.name, kind },
    production: production ? { id: production.id, name: production.name } : null,
    blocker,
    sources: await describe(sources),
    targets: await describe(targets),
    ruleSets: production && !blocker ? (await ruleSetsOf(production.id)).map((set) => ({ ...set, hash: rulesHash(set.rules) })) : [],
    copies: copies.map((row) => copyView(row, names)),
    /** A copy running on this server, this environment's or another's. */
    busy: active ? { mine: copies.some((c) => c.id === active.id && c.status === "running") } : null,
    readsProduction: production && !blocker ? await readsProduction(environment, production) : [],
    limit: { maxBytes: maxBytesOf(await getSetting(MAX_GB_SETTING)), setting: await getSetting(MAX_GB_SETTING), canChange: principal.isOwner },
  };
}

// --- choosing ------------------------------------------------------------------------------------------

export interface CopyChoice {
  sourceId: string;
  targetId: string;
  sourceDatabase?: string | null;
  targetDatabase?: string | null;
}

export type ChoiceOutcome =
  | {
      ok: true;
      environment: ProjectsTable;
      production: ProjectsTable;
      source: ServicesTable;
      target: ServicesTable;
      family: string;
      sourceDatabase: string | null;
      targetDatabase: string | null;
    }
  | { ok: false; status: number; error: string; code: string };

/**
 * The two databases a request names, checked: both there, the guards passed,
 * the logical databases named by the panel's rules. A database the principal
 * cannot see answers 404, like any other.
 */
export async function resolveChoice(family: CopyFamily, choice: CopyChoice, principal: Principal): Promise<ChoiceOutcome> {
  const { environment, production } = family;
  const problem = environmentProblem(environment, production);
  if (problem || !production) return { ok: false, status: 409, error: problem ?? "La produzione non c'è più.", code: "not_environment" };
  const db = await getDb();
  const [source, target] = await Promise.all([
    db.selectFrom("services").selectAll().where("id", "=", choice.sourceId).executeTakeFirst(),
    db.selectFrom("services").selectAll().where("id", "=", choice.targetId).executeTakeFirst(),
  ]);
  if (!source || !(await serviceAllows(principal, source.id, "view"))) {
    return { ok: false, status: 404, error: "Database di origine non trovato", code: "not_found" };
  }
  if (!target || !(await serviceAllows(principal, target.id, "view"))) {
    return { ok: false, status: 404, error: "Database di destinazione non trovato", code: "not_found" };
  }
  const blocker = copyBlocker({ environment, production, source, target });
  if (blocker) return { ok: false, status: 400, error: blocker, code: "refused" };
  const engine = engineFamily(source.type) as string;
  const sourceDatabase = engine === "redis" ? null : (choice.sourceDatabase ?? credentialsDatabase(source));
  const targetDatabase = engine === "redis" ? null : (choice.targetDatabase ?? credentialsDatabase(target));
  for (const [role, name] of [["source", sourceDatabase], ["target", targetDatabase]] as const) {
    const named = databaseNameProblem(engine, name, role);
    if (named) return { ok: false, status: 400, error: named, code: "database" };
  }
  return { ok: true, environment, production, source, target, family: engine, sourceDatabase, targetDatabase };
}

// --- the preview -----------------------------------------------------------------------------------------

export interface PreviewRule {
  index: number;
  rule: CopyRule;
  rows: number | null;
  problems: string[];
  /** Expert mode, with the console on production: values before and after. */
  samples?: { before: string; after: string }[];
}

export interface CopyPreview {
  rulesApply: boolean;
  /** For MongoDB, Redis and Valkey: copied as it is, and Redis and Valkey often hold sessions. */
  plainWarning: string | null;
  tables: { schema: string; name: string; rows: number | null; columns: { name: string; type: string; kind: string; nullable: boolean; unique: boolean }[] }[];
  truncated: boolean;
  suggestions: CopyRule[];
  rules: PreviewRule[];
  foreignKeys: CopyAnalysis["foreignKeys"];
  plain: CopyAnalysis["plain"];
  missingExtensions: string[];
  estimate: { bytes: number | null; text: string; problem: string | null };
  rulesHash: string;
  errors: string[];
  warnings: string[];
  canStart: boolean;
  /** The rows conditions remove were not counted: only with production's console. */
  conditionCountsHidden: boolean;
}

const SAMPLE_SHOWN = 80;

function shown(value: string): string {
  return [...value].length > SAMPLE_SHOWN ? `${[...value].slice(0, SAMPLE_SHOWN).join("")}…` : value;
}

/**
 * A copy without the copy: production read in its read-only session, the
 * rules checked against what it holds, and nothing written anywhere. With
 * `samples`, for expert mode and only for whoever has the console on
 * production, three values of each column with what they would become.
 */
export async function preview(input: {
  choice: Extract<ChoiceOutcome, { ok: true }>;
  rules: CopyRule[];
  samples: boolean;
  /**
   * Whether rows a condition removes are counted. A condition is a value typed
   * by whoever asks, and its count says whether production holds it: only to
   * whoever may read production's data anyway, with its console.
   */
  conditionCounts: boolean;
}): Promise<CopyPreview> {
  const { choice, rules } = input;
  const { source, target, family, production, environment } = choice;
  const kind = environmentKindOf(environment);
  const limit = maxBytesOf(await getSetting(MAX_GB_SETTING));
  const free = (() => {
    try {
      const stat = fs.statfsSync(config.dataDir);
      return Number(stat.bsize) * Number(stat.bavail);
    } catch {
      return null;
    }
  })();
  const hash = rulesHash(rules);
  const errors: string[] = [];
  if (!(await containerRunning(source.container_name))) throw new CopyReadError("Il database della produzione è fermo: avvialo e riprova.", 409);
  if (!(await containerRunning(target.container_name))) errors.push("Il database dell'ambiente è fermo: avvialo prima della copia.");
  const sourceAccess = readTarget(source.type, serviceTarget(source));

  if (!familyHasRules(family)) {
    const bytes = await plainSize(source, sourceAccess, choice.sourceDatabase);
    const problem = sizeProblem(bytes, limit) ?? spaceProblem(bytes, free, FREE_SPACE_RESERVE);
    if (problem) errors.push(problem);
    return {
      rulesApply: false,
      plainWarning:
        family === "redis"
          ? "Si copia così com'è: le regole non valgono. Sconsigliato: Redis e Valkey spesso contengono sessioni e token degli utenti."
          : "Si copia così com'è: le regole non valgono per MongoDB.",
      tables: [],
      truncated: false,
      suggestions: [],
      rules: [],
      foreignKeys: [],
      plain: [],
      missingExtensions: [],
      estimate: { bytes, text: estimateSentence(bytes, kind), problem },
      rulesHash: hash,
      errors,
      warnings: [],
      canStart: errors.length === 0,
      conditionCountsHidden: false,
    };
  }

  const ruleFamily = family as RuleFamily;
  const database = choice.sourceDatabase as string;
  const parsed = await readSchema(ruleFamily, source.type, sourceAccess, database);
  const valid = analyzeRules({ family: ruleFamily, schema: parsed.schema, rules });
  const countable = valid.rules
    .filter((report) => report.problems.length === 0)
    .filter((report) => input.conditionCounts || !(report.rule.action === "remove" && report.rule.condition))
    .map((report) => ({ index: report.index, rule: report.rule }));
  const counts = await ruleCounts(ruleFamily, source.type, sourceAccess, database, countable, rules.length);
  const analysis = analyzeRules({ family: ruleFamily, schema: parsed.schema, rules, counts });

  const samples = input.samples
    ? await ruleSamples(ruleFamily, source.type, sourceAccess, database, countable.filter(({ rule }) => rule.column !== null))
    : new Map<number, string[]>();
  const key = input.samples && samples.size > 0 ? purposeKey(`data-copy:${production.id}`) : null;
  const tableOf = (rule: CopyRule): SchemaTable | undefined => parsed.schema.tables.find((t) => t.schema === rule.schema && t.name === rule.table);

  const missing = ruleFamily === "postgresql" ? await missingExtensions(serviceTarget(target), parsed.extensions) : [];
  if (missing && missing.length > 0) errors.push(`Il database dell'ambiente non ha le estensioni ${missing.join(", ")}, che la produzione usa: la copia fallirebbe.`);
  if (parsed.truncated) errors.push("La produzione ha più di 2000 tabelle: una copia con regole non le legge tutte.");
  const bytes = parsed.schema.tables.reduce((sum, table) => sum + (table.bytes ?? 0), 0);
  const sizeIssue = sizeProblem(bytes, limit) ?? spaceProblem(bytes, free, FREE_SPACE_RESERVE);
  if (sizeIssue) errors.push(sizeIssue);
  errors.push(...analysis.errors);

  return {
    rulesApply: true,
    plainWarning: null,
    tables: parsed.schema.tables.map((t) => ({
      schema: t.schema,
      name: t.name,
      rows: t.rows,
      columns: t.columns.filter((c) => !c.generated).map((c) => ({ name: c.name, type: c.type, kind: c.kind, nullable: c.nullable, unique: c.unique })),
    })),
    truncated: parsed.truncated,
    suggestions: suggestRules(parsed.schema, rules),
    rules: analysis.rules.map((report) => {
      const values = samples.get(report.index);
      const rule = report.rule;
      const column = rule.column ? tableOf(rule)?.columns.find((c) => c.name === rule.column) : undefined;
      return {
        index: report.index,
        rule,
        rows: report.rows,
        problems: report.problems,
        ...(values && key && rule.column
          ? {
              samples: values.map((value) => {
                let after: string;
                if (rule.action === "null") after = "NULL";
                else if (rule.action === "fixed") after = rule.value ?? "";
                else if (rule.action === "remove") after = "";
                else after = fakeValue(rule.action, new Uint8Array(createHmac("sha256", key).update(utf8(value)).digest()), column?.maxLength ?? null);
                return { before: shown(value), after: shown(after) };
              }),
            }
          : {}),
      };
    }),
    foreignKeys: analysis.foreignKeys,
    plain: analysis.plain,
    missingExtensions: missing ?? [],
    estimate: { bytes, text: estimateSentence(bytes, kind), problem: sizeIssue },
    rulesHash: hash,
    errors,
    warnings: analysis.warnings,
    canStart: errors.length === 0,
    conditionCountsHidden: !input.conditionCounts && rules.some((rule) => rule.action === "remove" && rule.condition !== null),
  };
}

/** The saved set of a source, the one a copy applies. */
export async function savedRules(serviceId: string, database: string | null): Promise<CopyRule[]> {
  return rulesFor(serviceId, database ?? "");
}
