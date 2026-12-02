/**
 * The rules that anonymise production's data on its way into a staging copy
 * or a preview, without a database: what each one does, how a set is checked,
 * which columns look personal, and what the preview says about a set once it
 * has read the schema.
 *
 * A rule belongs to production — to one of its databases, and to one logical
 * database inside it — and applies to every copy from there: the staging's
 * and every preview's. It changes a whole column, or removes rows. It never
 * reaches inside a text or a JSON, which is why the preview lists the columns
 * that look personal and that no rule changes, and asks for a «Va bene così».
 *
 * Zero imports: the unit suite loads this file directly, and the dialog runs
 * it in the browser.
 */

export const COPY_ACTIONS = ["email", "name", "hash", "null", "fixed", "remove"] as const;
export type CopyAction = (typeof COPY_ACTIONS)[number];
/** What a rule on a column does: every action but «Rimuovi righe». */
export type ColumnAction = Exclude<CopyAction, "remove">;

export function isCopyAction(value: unknown): value is CopyAction {
  return typeof value === "string" && (COPY_ACTIONS as readonly string[]).includes(value);
}

export const ACTION_LABEL: Record<CopyAction, string> = {
  email: "Email finta",
  name: "Nome finto",
  hash: "Hash",
  null: "Vuota",
  fixed: "Valore fisso",
  remove: "Rimuovi righe",
};

export const ACTION_HINT: Record<CopyAction, string> = {
  email: "Un indirizzo su esempio.invalid, dove nessuna email arriva.",
  name: "Un nome e un cognome presi da un elenco fisso.",
  hash: "Una stringa che non riporta al valore vero: valori uguali danno lo stesso hash.",
  null: "Il valore diventa vuoto (NULL).",
  fixed: "Lo stesso valore in ogni riga.",
  remove: "Le righe non arrivano: tutte, o quelle che rispettano una condizione.",
};

export const CONDITION_OPS = ["=", "!="] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

/** Which rows «Rimuovi righe» takes: the column's value, as text, compared with `value`. NULL never matches. */
export interface RowCondition {
  column: string;
  op: ConditionOp;
  value: string;
}

export interface CopyRule {
  /** PostgreSQL's schema (`public`…); empty for MySQL and MariaDB, whose database is the schema. */
  schema: string;
  table: string;
  /** Null only for «Rimuovi righe», which acts on rows. */
  column: string | null;
  action: CopyAction;
  /** «Valore fisso» only. */
  value: string | null;
  /** «Rimuovi righe» only: which rows, or null for all of them. */
  condition: RowCondition | null;
}

/** The families whose dumps a rule can be applied to. MongoDB, Redis and Valkey are copied as they are. */
export type RuleFamily = "postgresql" | "mysql";

export function familyHasRules(family: string | null | undefined): family is RuleFamily {
  return family === "postgresql" || family === "mysql";
}

export const MAX_RULES = 200;
const NAME_MAX = 128;
export const VALUE_MAX = 1000;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface RuleProblem {
  index: number;
  message: string;
}

function nameProblem(value: unknown, what: string, required: boolean): string | null {
  if (value === null || value === undefined || value === "") return required ? `Manca ${what}.` : null;
  if (typeof value !== "string") return `${what.charAt(0).toUpperCase()}${what.slice(1)} non è un testo.`;
  if (value.length > NAME_MAX) return `${what.charAt(0).toUpperCase()}${what.slice(1)} è troppo lungo: al massimo ${NAME_MAX} caratteri.`;
  if (CONTROL.test(value)) return `${what.charAt(0).toUpperCase()}${what.slice(1)} contiene caratteri di controllo.`;
  return null;
}

/** One rule as it came in, checked and with every field it does not use set to null. */
export function normalizeRule(raw: unknown, family: RuleFamily): CopyRule | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Regola non valida.";
  const r = raw as Record<string, unknown>;
  if (!isCopyAction(r.action)) return "Scegli cosa fare.";
  const action = r.action;

  const table = r.table;
  const tableProblem = nameProblem(table, "il nome della tabella", true);
  if (tableProblem) return tableProblem;
  const schemaRaw = r.schema ?? "";
  const schemaProblem = nameProblem(schemaRaw, "lo schema", false);
  if (schemaProblem) return schemaProblem;
  // MySQL and MariaDB have no schema inside a database: whatever came is dropped.
  const schema = family === "mysql" ? "" : String(schemaRaw || "public");

  if (action === "remove") {
    if (r.column !== null && r.column !== undefined && r.column !== "") {
      return "«Rimuovi righe» agisce sulle righe, non su una colonna: usa una condizione.";
    }
    let condition: RowCondition | null = null;
    if (r.condition !== null && r.condition !== undefined) {
      if (typeof r.condition !== "object" || Array.isArray(r.condition)) return "Condizione non valida.";
      const c = r.condition as Record<string, unknown>;
      const columnProblem = nameProblem(c.column, "la colonna della condizione", true);
      if (columnProblem) return columnProblem;
      if (!(CONDITION_OPS as readonly unknown[]).includes(c.op)) return "La condizione è «=» o «!=».";
      if (typeof c.value !== "string") return "Manca il valore della condizione.";
      if (c.value.length > VALUE_MAX) return `Il valore della condizione è troppo lungo: al massimo ${VALUE_MAX} caratteri.`;
      condition = { column: c.column as string, op: c.op as ConditionOp, value: c.value };
    }
    return { schema, table: table as string, column: null, action, value: null, condition };
  }

  const columnProblem = nameProblem(r.column, "la colonna", true);
  if (columnProblem) return columnProblem;
  let value: string | null = null;
  if (action === "fixed") {
    if (typeof r.value !== "string") return "Scrivi il valore fisso.";
    if (r.value.length > VALUE_MAX) return `Il valore fisso è troppo lungo: al massimo ${VALUE_MAX} caratteri.`;
    value = r.value;
  }
  return { schema, table: table as string, column: r.column as string, action, value, condition: null };
}

/**
 * A whole set, as `PUT …/data-copy/rules` receives it: each rule checked,
 * one rule per column, one «Rimuovi tutte le righe» per table.
 */
export function validateRules(raw: unknown, family: RuleFamily): { rules: CopyRule[]; problems: RuleProblem[] } {
  if (!Array.isArray(raw)) return { rules: [], problems: [{ index: -1, message: "Le regole sono un elenco." }] };
  if (raw.length > MAX_RULES) {
    return { rules: [], problems: [{ index: -1, message: `Al massimo ${MAX_RULES} regole per database.` }] };
  }
  const rules: CopyRule[] = [];
  const problems: RuleProblem[] = [];
  const columns = new Set<string>();
  const emptied = new Set<string>();
  raw.forEach((item, index) => {
    const rule = normalizeRule(item, family);
    if (typeof rule === "string") {
      problems.push({ index, message: rule });
      return;
    }
    if (rule.column !== null) {
      const key = JSON.stringify([rule.schema, rule.table, rule.column]);
      if (columns.has(key)) {
        problems.push({ index, message: `C'è già una regola per ${columnLabel(rule.schema, rule.table, rule.column)}.` });
        return;
      }
      columns.add(key);
    } else if (rule.condition === null) {
      const key = JSON.stringify([rule.schema, rule.table]);
      if (emptied.has(key)) {
        problems.push({ index, message: `Le righe di ${tableLabel(rule.schema, rule.table)} vengono già rimosse tutte.` });
        return;
      }
      emptied.add(key);
    }
    rules.push(rule);
  });
  return { rules, problems };
}

/** `orders`, or `sales.orders` outside PostgreSQL's `public`. */
export function tableLabel(schema: string, table: string): string {
  return schema && schema !== "public" ? `${schema}.${table}` : table;
}

export function columnLabel(schema: string, table: string, column: string): string {
  return `${tableLabel(schema, table)}.${column}`;
}

/** How a rule is named in a list: «orders.email», «orders (tutte le righe)». */
export function ruleLabel(rule: CopyRule): string {
  if (rule.column !== null) return columnLabel(rule.schema, rule.table, rule.column);
  if (!rule.condition) return `${tableLabel(rule.schema, rule.table)} (tutte le righe)`;
  return `${tableLabel(rule.schema, rule.table)} dove ${rule.condition.column} ${rule.condition.op} «${rule.condition.value}»`;
}

/** The identity of a column across the API: a column's name may contain dots. */
export function columnKey(schema: string, table: string, column: string): string {
  return JSON.stringify([schema, table, column]);
}

export function tableKey(schema: string, table: string): string {
  return JSON.stringify([schema, table]);
}

/**
 * A short fingerprint of a set, in its order: what the preview showed, sent
 * back with the copy, so rules changed in between are not applied unseen.
 * Not a security measure — two 32-bit FNV-1a passes, enough to tell sets apart.
 */
export function rulesHash(rules: readonly CopyRule[]): string {
  const text = JSON.stringify(
    rules.map((r) => [r.schema, r.table, r.column, r.action, r.value, r.condition ? [r.condition.column, r.condition.op, r.condition.value] : null])
  );
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((code * 31 + i) & 0xffff), 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

// --- the schema, as the preview reads it ------------------------------------------------

/** What a column holds, as far as a rule is concerned. */
export type ColumnKind = "text" | "number" | "boolean" | "date" | "json" | "binary" | "other";

export interface SchemaColumn {
  name: string;
  /** The type as the engine writes it: `character varying(255)`, `varchar(255)`. */
  type: string;
  kind: ColumnKind;
  nullable: boolean;
  /** Alone in a unique index or a single-column primary key. */
  unique: boolean;
  /** Characters at most, for a bounded text type. */
  maxLength: number | null;
  /** Computed by the database: never in a dump's data. */
  generated: boolean;
}

export interface SchemaTable {
  schema: string;
  name: string;
  /** The engine's estimate. */
  rows: number | null;
  bytes: number | null;
  columns: SchemaColumn[];
}

export interface SchemaForeignKey {
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
}

export interface SchemaInfo {
  tables: SchemaTable[];
  foreignKeys: SchemaForeignKey[];
}

/** PostgreSQL's `pg_type.typcategory`, as a kind. */
export function pgKind(category: string, typeName: string): ColumnKind {
  if (typeName === "bytea") return "binary";
  if (typeName === "json" || typeName === "jsonb") return "json";
  switch (category) {
    case "S":
      return "text";
    case "N":
      return "number";
    case "B":
      return "boolean";
    case "D":
      return "date";
    default:
      return "other";
  }
}

const MYSQL_TEXT = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext"]);
const MYSQL_NUMBER = new Set(["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "decimal", "numeric", "float", "double", "real"]);
const MYSQL_DATE = new Set(["date", "datetime", "timestamp", "time", "year"]);
const MYSQL_BINARY = new Set(["binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob", "bit"]);

/** MySQL's and MariaDB's `information_schema.COLUMNS.DATA_TYPE`, as a kind. An enum is not free text. */
export function mysqlKind(dataType: string): ColumnKind {
  const type = dataType.toLowerCase();
  if (MYSQL_TEXT.has(type)) return "text";
  if (MYSQL_NUMBER.has(type)) return "number";
  if (MYSQL_DATE.has(type)) return "date";
  if (MYSQL_BINARY.has(type)) return "binary";
  if (type === "json") return "json";
  return "other";
}

// --- columns that look personal ----------------------------------------------------------

export type PersonalKind =
  | "email"
  | "phone"
  | "first-name"
  | "last-name"
  | "name"
  | "address"
  | "iban"
  | "tax-id"
  | "ip"
  | "token"
  | "password";

/** The words of a name: `userEmail`, `user_email` and `user-email` alike. */
export function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Tables whose bare `name` is a person's. Elsewhere it is a product's or a category's. */
const PEOPLE_TABLES =
  /(^|_)(users?|utenti|utente|customers?|clienti|cliente|clients?|members?|membri|people|persons?|persone|contacts?|contatti|employees?|dipendenti|accounts?|subscribers?|iscritti|authors?|autori|profiles?|profili|patients?|pazienti|students?|studenti|guests?|ospiti|leads?)$/;

/**
 * Whether a column looks like it holds something about a person, and what.
 * By its name and its table's only: the preview asks about what it finds,
 * and a list of names cannot know a column called `notes` holds addresses.
 */
export function personalKind(table: string, column: string): PersonalKind | null {
  const words = nameTokens(column);
  const has = (...list: string[]) => list.some((word) => words.includes(word));
  const joined = words.join("_");
  if (has("email", "mail", "emails") || joined.includes("e_mail")) return "email";
  if (has("password", "passwd", "pwd", "passwort") || joined.includes("password")) return "password";
  if (has("token", "tokens", "secret", "apikey") || /(^|_)api_key($|_)/.test(joined) || /token($|_)/.test(joined)) return "token";
  if (has("iban")) return "iban";
  if (
    has("ssn", "cf", "piva") ||
    joined === "vat" ||
    /(^|_)(codice_?fiscale|codicefiscale|fiscal_?code|tax_?(id|code|number)|partita_?iva|vat_?(id|number|code))($|_)/.test(joined)
  ) {
    return "tax-id";
  }
  if (has("ip", "ipv4", "ipv6") || /(^|_)(ip_?address|remote_?addr)($|_)/.test(joined)) return "ip";
  if (has("phone", "telefono", "tel", "cellulare", "mobile", "cell", "fax", "phonenumber")) return "phone";
  if (/(^|_)(first_?name|firstname|given_?name|nome_?proprio)($|_)/.test(joined)) return "first-name";
  if (/(^|_)(last_?name|lastname|family_?name|surname|cognome)($|_)/.test(joined)) return "last-name";
  if (/(^|_)(full_?name|fullname|nominativo|display_?name|contact_?name|customer_?name|nome_?completo)($|_)/.test(joined)) {
    return "name";
  }
  // A bare `name` is a person's only in a table of people: elsewhere a product's.
  if ((joined === "name" || joined === "nome") && PEOPLE_TABLES.test(table.toLowerCase())) return "name";
  if (has("address", "indirizzo", "street", "addr", "address1", "address2") || /(^|_)address_?line/.test(joined)) return "address";
  return null;
}

/**
 * `personalKind`, for a column whose type can hold it: `is_mobile`, a
 * yes-or-no, is not a phone, nor `tokens_used`, a number, a token.
 */
export function personalColumn(table: string, column: SchemaColumn): PersonalKind | null {
  if (column.generated) return null;
  const kind = personalKind(table, column.name);
  if (!kind) return null;
  switch (column.kind) {
    case "text":
    case "json":
      return kind;
    case "number":
      return kind === "phone" || kind === "iban" || kind === "tax-id" ? kind : null;
    case "other":
      // PostgreSQL's `inet`, `citext` in an extension, a domain over text.
      return kind === "ip" || kind === "email" || kind === "phone" ? kind : null;
    default:
      return null;
  }
}

/** The rule «Suggerisci» proposes for a personal column, or null when none fits its type. */
export function suggestedRule(column: SchemaColumn, kind: PersonalKind): { action: ColumnAction; value: string | null } | null {
  if (column.generated) return null;
  const text = column.kind === "text";
  const empty = column.nullable ? { action: "null" as const, value: null } : null;
  switch (kind) {
    case "email":
      return text && (column.maxLength === null || column.maxLength >= MIN_FAKE_EMAIL) ? { action: "email", value: null } : empty;
    case "first-name":
    case "last-name":
    case "name":
      return text && !column.unique ? { action: "name", value: null } : text ? { action: "hash", value: null } : empty;
    case "ip":
      if (column.nullable) return empty;
      return text || column.kind === "other" ? { action: "fixed", value: "127.0.0.1" } : null;
    case "token":
      return column.nullable ? empty : text ? { action: "hash", value: null } : null;
    default:
      // Phone, address, IBAN, tax code, password: unreadable, and still unique if they were.
      return text && (column.maxLength === null || column.maxLength >= MIN_FAKE_HASH) ? { action: "hash", value: null } : empty;
  }
}

/** The shortest column an email finta fits in: `u` + 8 hex + `@esempio.invalid`. */
export const MIN_FAKE_EMAIL = 25;
/** The shortest a hash may be cut to. */
export const MIN_FAKE_HASH = 8;

const NUMBER_TEXT = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOLEAN_TEXT = /^(?:t|f|true|false|y|n|yes|no|on|off|1|0)$/i;

/** Why a fixed value does not fit its column, or null. */
export function fixedValueProblem(column: SchemaColumn, value: string): string | null {
  if (column.kind === "number" && !NUMBER_TEXT.test(value.trim())) {
    return `«${value}» non è un numero, e ${column.name} è ${column.type}.`;
  }
  if (column.kind === "boolean" && !BOOLEAN_TEXT.test(value.trim())) {
    return `${column.name} è un sì o no: scrivi true o false.`;
  }
  if (column.kind === "binary") return `${column.name} contiene dati binari: un valore fisso non si scrive come testo.`;
  if (column.maxLength !== null && [...value].length > column.maxLength) {
    return `Il valore è più lungo dei ${column.maxLength} caratteri di ${column.name}.`;
  }
  return null;
}

// --- the preview ----------------------------------------------------------------------------

export interface RuleReport {
  index: number;
  rule: CopyRule;
  /** Values the rule changes, or rows it removes; null when the database did not say in time. */
  rows: number | null;
  problems: string[];
}

export interface ForeignKeyNote {
  message: string;
  /** On PostgreSQL the constraint is checked when the copy ends, and the copy fails. */
  blocking: boolean;
}

export interface PlainColumn {
  /** `columnKey`, what a copy sends back in `acceptedPlain`. */
  key: string;
  label: string;
  kind: PersonalKind;
}

export interface CopyAnalysis {
  rules: RuleReport[];
  foreignKeys: ForeignKeyNote[];
  plain: PlainColumn[];
  /** What stops the copy, in words: the rule's problems and the broken keys. */
  errors: string[];
  warnings: string[];
}

function findTable(schema: SchemaInfo, name: { schema: string; table: string }): SchemaTable | undefined {
  return schema.tables.find((t) => t.schema === name.schema && t.name === name.table);
}

/** Why a rule cannot apply to the column it names, in its schema. */
export function ruleProblems(rule: CopyRule, table: SchemaTable | undefined): string[] {
  const where = tableLabel(rule.schema, rule.table);
  if (!table) return [`La tabella ${where} non c'è più.`];
  if (rule.action === "remove") {
    if (!rule.condition) return [];
    const column = table.columns.find((c) => c.name === rule.condition?.column);
    if (!column) return [`La colonna ${columnLabel(rule.schema, rule.table, rule.condition.column)} della condizione non c'è più.`];
    if (column.kind === "binary") return [`${column.name} contiene dati binari: la condizione non si confronta con un testo.`];
    return [];
  }
  const column = table.columns.find((c) => c.name === rule.column);
  const label = columnLabel(rule.schema, rule.table, rule.column ?? "");
  if (!column) return [`La colonna ${label} non c'è più.`];
  if (column.generated) return [`${label} la calcola il database: una copia non la contiene, e non si cambia.`];
  const problems: string[] = [];
  const action = ACTION_LABEL[rule.action];
  if ((rule.action === "email" || rule.action === "name" || rule.action === "hash") && column.kind !== "text") {
    problems.push(`«${action}» vale solo per una colonna di testo: ${label} è ${column.type}.`);
  }
  if (rule.action === "null" && !column.nullable) {
    problems.push(`«Vuota» su ${label}, che è NOT NULL: la scrittura nello staging fallirebbe.`);
  }
  if (rule.action === "name" && column.unique) {
    problems.push(`«Nome finto» su ${label}, che è unica: due righe avrebbero lo stesso nome. Usa «Hash».`);
  }
  if (rule.action === "fixed" && column.unique) {
    problems.push(`«Valore fisso» su ${label}, che è unica: tutte le righe avrebbero lo stesso valore.`);
  }
  if (rule.action === "fixed" && rule.value !== null) {
    const problem = fixedValueProblem(column, rule.value);
    if (problem) problems.push(problem);
  }
  if (rule.action === "email" && column.kind === "text" && column.maxLength !== null && column.maxLength < MIN_FAKE_EMAIL) {
    problems.push(`${label} tiene ${column.maxLength} caratteri: un'email finta ne vuole almeno ${MIN_FAKE_EMAIL}.`);
  }
  if (rule.action === "hash" && column.kind === "text" && column.maxLength !== null && column.maxLength < MIN_FAKE_HASH) {
    problems.push(`${label} tiene ${column.maxLength} caratteri: un hash ne vuole almeno ${MIN_FAKE_HASH}.`);
  }
  return problems;
}

/**
 * The preview, from the schema the copy will read: each rule's problems, the
 * foreign keys a removal would break, the columns that look personal and stay
 * as they are. `counts` are the rows each rule touches, by index, as the
 * database counted them.
 */
export function analyzeRules(input: {
  family: RuleFamily;
  schema: SchemaInfo;
  rules: readonly CopyRule[];
  counts?: readonly (number | null)[];
}): CopyAnalysis {
  const { family, schema, rules } = input;
  const reports: RuleReport[] = rules.map((rule, index) => ({
    index,
    rule,
    rows: input.counts?.[index] ?? null,
    problems: ruleProblems(rule, findTable(schema, rule)),
  }));

  // Tables whose every row stays behind, and the ones losing some.
  const emptied = new Set(rules.filter((r) => r.action === "remove" && !r.condition).map((r) => tableKey(r.schema, r.table)));
  const thinned = reports.filter(
    (report) => report.rule.action === "remove" && report.problems.length === 0 && (report.rows === null || report.rows > 0)
  );

  const foreignKeys: ForeignKeyNote[] = [];
  const seen = new Set<string>();
  for (const report of thinned) {
    const parent = report.rule;
    for (const fk of schema.foreignKeys) {
      if (fk.refSchema !== parent.schema || fk.refTable !== parent.table) continue;
      if (emptied.has(tableKey(fk.schema, fk.table))) continue;
      // A table emptied by its own rule breaks nothing that points into it from itself.
      if (fk.schema === parent.schema && fk.table === parent.table && !parent.condition) continue;
      const key = JSON.stringify([fk.schema, fk.table, fk.columns, parent.schema, parent.table]);
      if (seen.has(key)) continue;
      seen.add(key);
      const child = `${tableLabel(fk.schema, fk.table)}.${fk.columns.join(", ")}`;
      const from = tableLabel(parent.schema, parent.table);
      foreignKeys.push(
        family === "postgresql"
          ? {
              blocking: true,
              message: `Rimuovere righe da ${from} lascerebbe ${child} senza la riga a cui punta, e la copia fallirebbe alla fine: rimuovi anche tutte le righe di ${tableLabel(fk.schema, fk.table)}, oppure togli la regola.`,
            }
          : {
              blocking: false,
              message: `Rimuovere righe da ${from} lascia in ${child} riferimenti a righe che nello staging non ci sono.`,
            }
      );
    }
  }

  const changed = new Set(rules.filter((r) => r.column !== null).map((r) => columnKey(r.schema, r.table, r.column ?? "")));
  const plain: PlainColumn[] = [];
  for (const table of schema.tables) {
    if (emptied.has(tableKey(table.schema, table.name))) continue;
    for (const column of table.columns) {
      const kind = personalColumn(table.name, column);
      if (!kind) continue;
      const key = columnKey(table.schema, table.name, column.name);
      if (changed.has(key)) continue;
      plain.push({ key, label: columnLabel(table.schema, table.name, column.name), kind });
    }
  }

  const errors: string[] = [];
  for (const report of reports) {
    for (const problem of report.problems) errors.push(`${ruleLabel(report.rule)}: ${problem}`);
  }
  for (const note of foreignKeys) if (note.blocking) errors.push(note.message);

  const warnings: string[] = foreignKeys.filter((note) => !note.blocking).map((note) => note.message);
  for (const rule of rules) {
    if (rule.action !== "remove" && emptied.has(tableKey(rule.schema, rule.table))) {
      warnings.push(`${ruleLabel(rule)}: le righe di ${tableLabel(rule.schema, rule.table)} non arrivano, la regola non serve.`);
    }
  }

  return { rules: reports, foreignKeys, plain, errors, warnings };
}

/** The rules «Suggerisci» adds: one per personal column that has none and takes one. */
export function suggestRules(schema: SchemaInfo, existing: readonly CopyRule[]): CopyRule[] {
  const taken = new Set(existing.filter((r) => r.column !== null).map((r) => columnKey(r.schema, r.table, r.column ?? "")));
  const emptied = new Set(existing.filter((r) => r.action === "remove" && !r.condition).map((r) => tableKey(r.schema, r.table)));
  const out: CopyRule[] = [];
  for (const table of schema.tables) {
    if (emptied.has(tableKey(table.schema, table.name))) continue;
    for (const column of table.columns) {
      const kind = personalColumn(table.name, column);
      if (!kind || taken.has(columnKey(table.schema, table.name, column.name))) continue;
      const suggestion = suggestedRule(column, kind);
      if (!suggestion) continue;
      out.push({ schema: table.schema, table: table.name, column: column.name, action: suggestion.action, value: suggestion.value, condition: null });
    }
  }
  return out;
}

/** Plain columns the copy would carry that nobody accepted: what stops it. */
export function unacceptedPlain(plain: readonly PlainColumn[], accepted: readonly string[]): PlainColumn[] {
  const ok = new Set(accepted);
  return plain.filter((column) => !ok.has(column.key));
}
