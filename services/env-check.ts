import fs from "fs";
import { getDb } from "@/lib/db";
import type { ProjectsTable } from "@/lib/db/schema";
import { parseDotenv } from "@/lib/dotenv-parse";
import { parseContractJson, resolveContractJson, stripPanelOnlyFields, type DeployContract } from "@/lib/deploy-contract";
import { sanitizedProcessEnv } from "@/lib/env";
import type { EnvSource } from "@/lib/env-refs";
import {
  EXAMPLE_FILES,
  EXAMPLE_MAX_BYTES,
  EXAMPLE_MAX_KEYS,
  compareVars,
  exampleKeys,
  expectedLogLines,
  expectedVars,
  missingMessage,
  parseEnvCheck,
  stateOf,
  type ExampleKey,
  type ExpectedState,
  type VarComparison,
} from "@/lib/env-check";
import { resolveInside } from "@/lib/fs-safe";
import { normalizeRoot } from "@/lib/watch-paths";
import { appEnvOf } from "./env-preview";
import { readRepoContract } from "./deploy-presets";
import { projectWorkDir } from "./project-releases";
import { injectLinkedServiceEnv } from "./service-injection";

/**
 * «Variabili mancanti» on disk and in the store — the rules are lib/env-check.ts.
 *
 * Two readers. A deploy, once its code is on disk (`checkExpectedVars`): the
 * «Variabili attese» section of its log, and with the block on, the stop. The
 * Variables tab, against the version online (`expectedForProject`), for
 * `GET /api/projects/{id}/env/expected`. Both find the example file the same
 * way, and neither keeps or returns anything of it but names and comments.
 */

/** Runtimes started on the host, which hand the app the server's environment too (services/env-utils.ts). */
const NATIVE_RUNTIMES: ReadonlySet<string> = new Set(["node", "static", "custom"]);

export interface ExampleFile {
  /** `.env.example`, `.env.sample` or `.env.template`. */
  file: string;
  /** The folder it is in, from the root of the repository: "" for the root. */
  dir: string;
  keys: ExampleKey[];
  /** Over `EXAMPLE_MAX_BYTES` or `EXAMPLE_MAX_KEYS`: only the start was read. */
  truncated: boolean;
}

/** The file as a sentence names it: `apps/web/.env.example`. */
export function examplePath(example: Pick<ExampleFile, "file" | "dir">): string {
  return example.dir ? `${example.dir}/${example.file}` : example.file;
}

function readStart(file: string, max: number): { text: string; truncated: boolean } {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(max + 1);
    const read = fs.readSync(fd, buffer, 0, max + 1, 0);
    if (read <= max) return { text: buffer.subarray(0, read).toString("utf8"), truncated: false };
    // Cut at the last whole line: half a line would read as a name.
    const text = buffer.subarray(0, max).toString("utf8");
    const end = text.lastIndexOf("\n");
    return { text: end >= 0 ? text.slice(0, end) : "", truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The first example file there is: in the app's folder, then at the root of
 * `root`, the repository as it is on disk. A link that leads out of it is not
 * followed. Names and comments only: the values are dropped right here, as
 * soon as the file is parsed.
 */
export function readExampleFile(root: string, appRoot: string | null): ExampleFile | null {
  for (const dir of appRoot ? [appRoot, ""] : [""]) {
    for (const file of EXAMPLE_FILES) {
      const full = resolveInside(root, dir ? `${dir}/${file}` : file);
      if (!full) continue;
      try {
        if (!fs.statSync(full).isFile()) continue;
        const { text, truncated } = readStart(full, EXAMPLE_MAX_BYTES);
        const parsed = parseDotenv(text);
        return { file, dir, keys: exampleKeys(parsed), truncated: truncated || parsed.vars.length > EXAMPLE_MAX_KEYS };
      } catch {
        /* not there, or not readable: the next one */
      }
    }
  }
  return null;
}

/** Where the expected names come from, for a sentence: the file, the contract, or both. */
function sourceOf(example: ExampleFile | null, contract: DeployContract, contractFrom: string): string {
  const parts: string[] = [];
  if (example) parts.push(examplePath(example));
  if (contract.variables.required.length > 0 || contract.variables.optional.length > 0) parts.push(contractFrom);
  return parts.join(" e ");
}

/** The server's own environment, for a native runtime: what PM2 hands the app under its variables. */
function serverEnv(runtimeType: string): Record<string, string | undefined> {
  return NATIVE_RUNTIMES.has(runtimeType) ? sanitizedProcessEnv() : {};
}

// --- in a deploy ------------------------------------------------------------------------------

export interface DeployCheckInput {
  project: Pick<ProjectsTable, "id" | "runtime_type" | "env_check">;
  contract: DeployContract;
  /** The repository on disk, as this deploy builds it. */
  sourceDir: string;
  /** «Cartella dell'app», "" or null for the root. */
  appRoot: string | null;
  /** What the app receives, PORT and NODE_ENV included; the database links are added here. */
  envVars: Record<string, string>;
  /** Inherited names held back (services/project-env.ts). */
  withheld: readonly string[];
  /** Whether the repository's runpanel.json set `variables`: the sentence says where the names come from. */
  repoSetVariables: boolean;
  log: (line: string) => void;
}

/**
 * The «Variabili attese» section of a deploy's log, and the stop when the
 * block is on. Called once the contract is resolved and before anything is
 * built, stopped or copied: a deploy it stops leaves the app online as it
 * was. Without an example file and without `variables`, it does nothing at
 * all, not even a line in the log.
 */
export async function checkExpectedVars(input: DeployCheckInput): Promise<void> {
  const settings = parseEnvCheck(input.project.env_check);
  const example = readExampleFile(input.sourceDir, input.appRoot || null);
  const expected = expectedVars({ exampleKeys: example?.keys ?? [], contract: input.contract.variables, ignore: settings.ignore });
  if (expected.length === 0) return;

  // The database links, on a copy: the names they set are known before the
  // network the deploy settles on later, and only the names are wanted here.
  const env = { ...input.envVars };
  await injectLinkedServiceEnv(input.project, input.contract.docker.network, env);

  const provided = new Map<string, { empty: boolean }>();
  for (const [key, value] of Object.entries(serverEnv(input.project.runtime_type))) provided.set(key, { empty: !value });
  // Sealed or not, only whether there is a value: nothing is opened here.
  for (const [key, value] of Object.entries(input.contract.buildEnv)) provided.set(key, { empty: !value });
  for (const [key, value] of Object.entries(env)) provided.set(key, { empty: !value });

  const comparison = compareVars(expected, provided, new Set(input.withheld));
  const source = sourceOf(example, input.contract, input.repoSetVariables ? "runpanel.json" : "le impostazioni del deploy");
  input.log("\n--- Variabili attese ---");
  for (const line of expectedLogLines({ source, expected: expected.length, comparison, block: settings.block })) input.log(line);
  if (example?.truncated) input.log(`Letto solo l'inizio di ${examplePath(example)}: al massimo ${EXAMPLE_MAX_BYTES / 1024} KB e ${EXAMPLE_MAX_KEYS} nomi.`);

  if (settings.block && comparison.missing.length > 0) throw new Error(missingMessage(comparison.missing, source));
}

// --- for the Variables tab -------------------------------------------------------------------------

/** Where a received name comes from: the app's variables, or the server and the build arguments. */
export type ProvidedSource = EnvSource | { kind: "server" } | { kind: "build" };

export interface ExpectedKey {
  key: string;
  required: boolean;
  comment: string | null;
  state: ExpectedState;
  /** Null when the app does not receive it. */
  source: ProvidedSource | null;
  /** Why an inherited name is held back. */
  reason: string | null;
}

export interface ExpectedReport {
  /** The example file read, null without one. */
  file: string | null;
  /** Its folder from the root of the repository, "" for the root. */
  dir: string | null;
  /** The commit of the version online the file was read from, when one is known. */
  commit: string | null;
  truncated: boolean;
  block: boolean;
  ignore: string[];
  keys: ExpectedKey[];
  counts: { missing: number; empty: number; ignored: number; ok: number; optional: number };
}

/**
 * The expected names against what the app will receive at its next deploy or
 * restart, read from the version online (a project from a ZIP too) and from
 * the contract its last good deploy recorded. Names, states and sources:
 * never a value, of the example file or of a variable.
 */
export async function expectedForProject(projectId: string): Promise<ExpectedReport | null> {
  const db = await getDb();
  const project = await db
    .selectFrom("projects")
    .select(["id", "slug", "runtime_type", "builder_config", "env_check"])
    .where("id", "=", projectId)
    .executeTakeFirst();
  if (!project) return null;

  const settings = parseEnvCheck(project.env_check);
  const appRoot = normalizeRoot(parseContractJson(project.builder_config).repo.root);
  const root = projectWorkDir(project.slug);
  const onDisk = fs.existsSync(root);
  const example = onDisk ? readExampleFile(root, appRoot || null) : null;
  // `variables` as the next deploy will resolve them: the panel's over the
  // runpanel.json of the version on disk, as the example file is read there.
  const appDir = onDisk ? (appRoot ? resolveInside(root, appRoot) : root) : null;
  const repoRaw = appDir && fs.existsSync(appDir) ? readRepoContract(appDir) : null;
  const variables = resolveContractJson(project.builder_config, repoRaw === null ? {} : stripPanelOnlyFields(repoRaw).contract).variables;
  const expected = expectedVars({ exampleKeys: example?.keys ?? [], contract: variables, ignore: settings.ignore });
  // Most projects say nothing: answered without opening a single variable.
  if (expected.length === 0) {
    return {
      file: null,
      dir: null,
      commit: null,
      truncated: false,
      block: settings.block,
      ignore: settings.ignore,
      keys: [],
      counts: { missing: 0, empty: 0, ignored: 0, ok: 0, optional: 0 },
    };
  }

  const app = await appEnvOf(projectId);
  const provided = new Map<string, { empty: boolean; source: ProvidedSource }>();
  for (const [key, value] of Object.entries(serverEnv(project.runtime_type))) provided.set(key, { empty: !value, source: { kind: "server" } });
  for (const [key, value] of Object.entries(app.contract.buildEnv)) provided.set(key, { empty: !value, source: { kind: "build" } });
  // A value that does not resolve is still a name the app is given: the
  // problem is said where the variables are, and stops the deploy on its own.
  for (const v of app.vars) provided.set(v.key, { empty: v.value === "", source: v.source });

  const withheld = new Map(app.withheld.map((v) => [v.key, v.reason]));
  const comparison: VarComparison = compareVars(expected, provided, new Set(withheld.keys()));
  return {
    file: example?.file ?? null,
    dir: example ? example.dir : null,
    commit: app.commit,
    truncated: example?.truncated ?? false,
    block: settings.block,
    ignore: settings.ignore,
    keys: expected.map((v) => {
      const state = stateOf(v.key, comparison);
      return {
        key: v.key,
        required: v.required,
        comment: v.comment,
        state,
        source: provided.get(v.key)?.source ?? null,
        reason: state === "withheld" ? (withheld.get(v.key) ?? null) : null,
      };
    }),
    counts: {
      missing: comparison.missing.length,
      empty: comparison.empty.length,
      ignored: comparison.ignored.length,
      ok: comparison.ok.length,
      optional: comparison.optional.length,
    },
  };
}
