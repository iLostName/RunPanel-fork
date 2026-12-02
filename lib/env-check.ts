/**
 * «Variabili mancanti»: the names the code says it expects, against the ones
 * the app receives.
 *
 * A repository usually lists what its app reads in a `.env.example` (or
 * `.env.sample`, `.env.template`), and the deploy contract may add to it with
 * `variables` — from `runpanel.json` too: `required` adds names, `optional`
 * takes names out of what blocks a deploy. A deploy compares them once the
 * code is on disk and says in its log what is missing; with «Blocca il deploy
 * se mancano» on it stops there, before anything is built or stopped. The
 * Variables tab compares them against the version online.
 *
 * Only names, ever. The example file's values are read by nobody, stored
 * nowhere and printed nowhere: a real secret written there by mistake stays
 * where it is.
 *
 * Zero imports: the unit suite loads this file directly, and the browser uses it.
 */

/** Looked for in this order, in the app's folder and then at the root of the repository. */
export const EXAMPLE_FILES = [".env.example", ".env.sample", ".env.template"] as const;
/** At most this much of the file is read, and at most this many names taken from it. */
export const EXAMPLE_MAX_BYTES = 64 * 1024;
export const EXAMPLE_MAX_KEYS = 500;
/** Names «Ignora» can hold. */
export const IGNORE_MAX = 500;

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A variable's name as the variables API takes it. */
export function isEnvName(value: unknown): value is string {
  return typeof value === "string" && NAME.test(value);
}

function cleanNames(values: unknown, max: number): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isEnvName))].slice(0, max);
}

// --- the setting: projects.env_check (migration 068) ---------------------------------------

export interface EnvCheckSettings {
  /** «Blocca il deploy se mancano»: off by default, so a missing name is only said. */
  block: boolean;
  /** «Ignora»: names the app does without. */
  ignore: string[];
}

/** NULL in the column: a warning without a block, and nothing ignored. */
export function parseEnvCheck(json: string | null | undefined): EnvCheckSettings {
  if (!json) return { block: false, ignore: [] };
  try {
    const raw: unknown = JSON.parse(json);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { block: false, ignore: [] };
    const { block, ignore } = raw as { block?: unknown; ignore?: unknown };
    return { block: block === true, ignore: cleanNames(ignore, IGNORE_MAX) };
  } catch {
    return { block: false, ignore: [] };
  }
}

/** A change from the settings over what is stored: fields left out keep their value. */
export function mergeEnvCheck(before: EnvCheckSettings, change: { block?: boolean; ignore?: readonly string[] }): EnvCheckSettings {
  return {
    block: change.block ?? before.block,
    ignore: change.ignore !== undefined ? cleanNames(change.ignore, IGNORE_MAX).sort() : before.ignore,
  };
}

/** What the column holds: NULL again once everything is back to its default. */
export function envCheckColumn(settings: EnvCheckSettings): string | null {
  return !settings.block && settings.ignore.length === 0 ? null : JSON.stringify({ block: settings.block, ignore: settings.ignore });
}

// --- what the code expects -------------------------------------------------------------------

/** A name of the example file, with the comment written next to it (`parseDotenv`'s `comments`). */
export interface ExampleKey {
  key: string;
  comment: string | null;
}

/** The part of an example file that is read: whole lines, at most `EXAMPLE_MAX_BYTES` characters. */
export function exampleText(text: string): { text: string; truncated: boolean } {
  if (text.length <= EXAMPLE_MAX_BYTES) return { text, truncated: false };
  const start = text.slice(0, EXAMPLE_MAX_BYTES);
  const end = start.lastIndexOf("\n");
  return { text: end >= 0 ? start.slice(0, end) : "", truncated: true };
}

/** The names of a parsed example file (`parseDotenv`), each with its help, at most `EXAMPLE_MAX_KEYS`. */
export function exampleKeys(parsed: { vars: readonly { key: string }[]; comments: Readonly<Record<string, string>> }): ExampleKey[] {
  return parsed.vars.slice(0, EXAMPLE_MAX_KEYS).map((v) => ({
    key: v.key,
    comment: Object.prototype.hasOwnProperty.call(parsed.comments, v.key) ? parsed.comments[v.key] : null,
  }));
}

/** `variables` of the deploy contract: names only. */
export interface ContractVariables {
  required: readonly string[];
  optional: readonly string[];
}

export interface ExpectedVar {
  key: string;
  /** Counts for the block: every name but those in `variables.optional`. */
  required: boolean;
  /** The help the example file gives it. */
  comment: string | null;
  /** Where the name comes from: the example file, or only the contract. */
  from: "example" | "contract";
  /** «Ignora». */
  ignored: boolean;
}

/**
 * The names the code expects: the example file's in its order, then the
 * contract's own. `optional` wins over the file and over `required`: saying
 * the app does without a name is what it is for.
 */
export function expectedVars(input: { exampleKeys: readonly ExampleKey[]; contract: ContractVariables; ignore: readonly string[] }): ExpectedVar[] {
  const optional = new Set(input.contract.optional.filter(isEnvName));
  const ignore = new Set(input.ignore);
  const seen = new Set<string>();
  const out: ExpectedVar[] = [];
  const add = (key: string, comment: string | null, from: ExpectedVar["from"]) => {
    if (!isEnvName(key) || seen.has(key)) return;
    seen.add(key);
    out.push({ key, required: !optional.has(key), comment: comment || null, from, ignored: ignore.has(key) });
  };
  for (const { key, comment } of input.exampleKeys.slice(0, EXAMPLE_MAX_KEYS)) add(key, comment, "example");
  for (const key of input.contract.required) add(key, null, "contract");
  for (const key of input.contract.optional) add(key, null, "contract");
  return out;
}

// --- against what the app receives --------------------------------------------------------------

export interface VarComparison {
  /** Required and not received, the held-back ones included: what the block stops on. */
  missing: string[];
  /** Of `missing`, those an environment does not inherit because they read production's databases. */
  withheld: string[];
  /** Received with an empty value: said, never a reason to block. */
  empty: string[];
  /** Not received, and «Ignora» says the app does without. */
  ignored: string[];
  /** Received. */
  ok: string[];
  /** Not received, and `variables.optional` says the app does without. */
  optional: string[];
}

/**
 * `provided`: every name the app receives — its variables after the groups,
 * the inherited ones, the database links and the panel's own (PORT,
 * NODE_ENV), the build arguments, and for a native runtime the server's
 * environment — and whether its value is empty. A name received is fine
 * whatever «Ignora» says.
 */
export function compareVars(
  expected: readonly ExpectedVar[],
  provided: ReadonlyMap<string, { empty: boolean }>,
  withheld: ReadonlySet<string> = new Set()
): VarComparison {
  const out: VarComparison = { missing: [], withheld: [], empty: [], ignored: [], ok: [], optional: [] };
  for (const v of expected) {
    const got = provided.get(v.key);
    if (got) (got.empty ? out.empty : out.ok).push(v.key);
    else if (v.ignored) out.ignored.push(v.key);
    else if (!v.required) out.optional.push(v.key);
    else {
      out.missing.push(v.key);
      if (withheld.has(v.key)) out.withheld.push(v.key);
    }
  }
  return out;
}

export type ExpectedState = "ok" | "missing" | "empty" | "ignored" | "withheld";

/** One name's state, for the API. An optional name not received is `missing`, with `required: false`. */
export function stateOf(key: string, comparison: VarComparison): ExpectedState {
  if (comparison.withheld.includes(key)) return "withheld";
  if (comparison.ok.includes(key)) return "ok";
  if (comparison.empty.includes(key)) return "empty";
  if (comparison.ignored.includes(key)) return "ignored";
  return "missing";
}

// --- in words -----------------------------------------------------------------------------------

/** Names in a sentence: all of them up to `max`, then how many more. */
export function namesList(names: readonly string[], max = 10): string {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} e altre ${names.length - max}`;
}

/**
 * The error of a deploy the block stopped, which `env-missing` in
 * lib/deploy-explain.ts recognises: «Mancano 2 variabili richieste da
 * .env.example — STRIPE_SECRET_KEY, SMTP_URL».
 */
export function missingMessage(missing: readonly string[], source: string): string {
  const n = missing.length;
  return `${n === 1 ? "Manca 1 variabile richiesta" : `Mancano ${n} variabili richieste`} da ${source} — ${namesList(missing)}`;
}

/**
 * The deploy log's «Variabili attese» section, after the header: names and
 * counts, never a value.
 */
export function expectedLogLines(input: { source: string; expected: number; comparison: VarComparison; block: boolean }): string[] {
  const { source, expected, comparison: c } = input;
  const present = c.ok.length + c.empty.length;
  const lines = [
    `${source}: ${expected === 1 ? "1 variabile" : `${expected} variabili`}, ${present === expected ? (expected === 1 ? "presente" : "tutte presenti") : `${present} ${present === 1 ? "presente" : "presenti"}`}.`,
  ];
  if (c.missing.length > 0) {
    lines.push(
      c.missing.length === 1
        ? `Manca ${c.missing[0]}: aggiungila nella scheda Variabili.`
        : `Mancano ${namesList(c.missing, 30)}: aggiungile nella scheda Variabili.`
    );
  }
  if (c.withheld.length > 0) lines.push(`Non ereditate, perché leggono un database di produzione: ${namesList(c.withheld, 30)}.`);
  if (c.empty.length > 0) lines.push(`Vuote: ${namesList(c.empty, 30)}.`);
  if (c.optional.length > 0) lines.push(`Facoltative, non impostate: ${namesList(c.optional, 30)}.`);
  if (c.ignored.length > 0) lines.push(`Ignorate: ${namesList(c.ignored, 30)}.`);
  if (c.missing.length > 0 && !input.block) lines.push("Il deploy continua: il blocco per le variabili mancanti è spento.");
  return lines;
}
