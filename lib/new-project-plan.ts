/**
 * What "Crea e metti online" does, worked out before anything is sent.
 *
 * The new project wizard collects every answer first and creates the project
 * only at the end, so an abandoned wizard leaves nothing behind. The end is a
 * short sequence of calls to the routes that already exist (create, configure,
 * upload, variables, database, address, deploy); this file decides which of
 * them run and with what body, so the order and the bodies can be tested
 * without a browser.
 *
 * Zero imports but a type, which the loader erases: the unit suite loads this
 * file directly.
 */

import type { ServiceType } from "./service-versions";

export type WizardRuntime = "node" | "static" | "docker" | "compose" | "custom";
/**
 * Any engine: the wizard offers the four everyone knows, and MariaDB or Valkey
 * only when the repository's driver asks for them (lib/app-detect.ts).
 */
export type WizardDatabase = ServiceType;

export interface NewProjectChoices {
  /** `accountId`: the GitHub account to go through, null or absent for automatic. */
  source: { kind: "github"; url: string; branch: string; accountId?: string | null } | { kind: "zip" };
  runtime: WizardRuntime;
  presetId: string | null;
  /** False for bots and workers: no port, no health check, no address. */
  web: boolean;
  port: number | null;
  commands: { install: string; build: string; start: string };
  /** Only for GitHub, and only when the panel can talk to GitHub. */
  autoDeploy: boolean;
  env: { key: string; value: string }[];
  database: WizardDatabase | null;
  address: { domainId: string; subdomain: string } | null;
  /**
   * «Cartella dell'app» (lib/watch-paths.ts): the folder of a monorepo the
   * app is built from. Absent or empty is the root of the repository.
   */
  appRoot?: string;
}

/**
 * A folder inside the repository, as the deploy contract accepts it: the
 * rule of `normalizeRoot` in lib/watch-paths.ts, written again because this
 * file imports nothing. "" for the root, null when it cannot be one.
 */
export function wizardAppRoot(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  if (value.includes("\\") || value.length > 200) return null;
  const parts = value.replace(/^(?:\.\/|\/)+/, "").split("/").filter((part) => part !== "");
  if (parts.length === 0 || (parts.length === 1 && parts[0] === ".")) return "";
  const safe = parts.every(
    (part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !part.startsWith("-") && /^[A-Za-z0-9._@+-]+$/.test(part)
  );
  return safe ? parts.join("/") : null;
}

export type LaunchStep = "create" | "configure" | "upload" | "env" | "database" | "address" | "deploy";

export const LAUNCH_STEP_LABEL: Record<LaunchStep, string> = {
  create: "Creo il progetto",
  configure: "Collego la sorgente",
  upload: "Carico l'archivio",
  env: "Salvo le variabili",
  database: "Creo il database",
  address: "Assegno l'indirizzo",
  deploy: "Avvio il primo deploy",
};

/** The engine table's labels (lib/service-versions.ts), written again because this file imports nothing. */
export const DATABASE_LABEL: Record<WizardDatabase, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  redis: "Redis",
  mongodb: "MongoDB",
  mariadb: "MariaDB",
  valkey: "Valkey",
};

/**
 * The first step's answer, from a «Deploy su RunPanel» link already checked
 * by `parseDeployLink` (lib/deploy-link.ts): the repository's address on
 * GitHub and its branch, as if typed by hand, with the account left to the
 * panel. Only a starting point: the step shows it, and nothing goes on until
 * someone presses «Continua».
 */
export function sourceFromDeployLink(link: { repo: string; branch: string | null }): {
  kind: "github";
  url: string;
  branch: string;
  repo: null;
  accountId: null;
  accountLogin: null;
} {
  return { kind: "github", url: `https://github.com/${link.repo}`, branch: link.branch ?? "", repo: null, accountId: null, accountLogin: null };
}

/** Runtimes whose app the panel starts itself and hands a PORT to. */
export function isNativeRuntime(runtime: WizardRuntime): boolean {
  return runtime === "node" || runtime === "static" || runtime === "custom";
}

/** The calls to make, in order. */
export function launchSteps(choices: NewProjectChoices): LaunchStep[] {
  const steps: LaunchStep[] = ["create", "configure"];
  if (choices.source.kind === "zip") steps.push("upload");
  if (choices.env.length > 0) steps.push("env");
  if (choices.database) steps.push("database");
  if (choices.address && choices.web) steps.push("address");
  steps.push("deploy");
  return steps;
}

/** The body of `PATCH /api/projects/:id` that turns an empty project into this one. */
export function configureBody(choices: NewProjectChoices): Record<string, unknown> {
  const body: Record<string, unknown> = { runtimeType: choices.runtime };
  // A new project already is an upload, and the source fields are guarded by
  // the host permission (lib/host-guard.ts): sending an unchanged "upload"
  // would refuse a ZIP to someone allowed to make one.
  if (choices.source.kind === "github") {
    body.sourceType = "github";
    body.sourceUrl = choices.source.url.trim();
    body.sourceBranch = choices.source.branch.trim() || "main";
    // The account whose list the repository came from, or the one that could
    // read it: a private repository of a second account clones through it.
    if (choices.source.accountId) body.githubAccountId = choices.source.accountId;
    if (choices.autoDeploy) {
      body.autoDeploy = true;
      // Tried first; the wizard falls back to polling when the panel cannot
      // be reached from GitHub (the route then answers with a warning).
      body.deployTrigger = "webhook";
    }
  }
  if (choices.web && choices.port !== null) body.port = choices.port;
  if (choices.presetId) body.presetId = choices.presetId;

  const contract: Record<string, unknown> = {};
  const commands: Record<string, string> = {};
  for (const slot of ["install", "build", "start"] as const) {
    const value = choices.commands[slot].trim();
    if (value) commands[slot] = value;
  }
  if (Object.keys(commands).length > 0) contract.commands = commands;
  // A bot or a worker answers no HTTP request: the default check would wait
  // thirty seconds for one and fail a deploy that worked.
  if (!choices.web) contract.healthcheck = { enabled: false };
  const root = wizardAppRoot(choices.appRoot);
  if (root) contract.repo = { root };
  if (Object.keys(contract).length > 0) body.builderConfig = { version: 1, ...contract };

  return body;
}

/** The first thing that stops the launch, in Italian, or null. */
export function choicesProblem(choices: NewProjectChoices, name: string): string | null {
  if (!name.trim()) return "Serve un nome per il progetto";
  if (name.trim().length > 100) return "Il nome può avere al massimo 100 caratteri";
  if (choices.source.kind === "github") {
    const url = choices.source.url.trim();
    if (!url) return "Serve l'indirizzo del repository";
    if (!/^(https?:\/\/|git@)/i.test(url)) return "L'indirizzo del repository deve iniziare con https:// o git@";
  }
  if (choices.runtime === "custom" && !choices.commands.start.trim()) {
    return "Con il runtime personalizzato serve il comando di avvio";
  }
  if (choices.web && choices.port !== null && (!Number.isInteger(choices.port) || choices.port < 1 || choices.port > 65535)) {
    return "La porta deve essere un numero tra 1 e 65535";
  }
  if (choices.address && choices.web && choices.port === null) {
    return "Per un indirizzo pubblico l'app deve avere una porta";
  }
  if (choices.address && !choices.address.subdomain.trim() && !choices.address.domainId) {
    return "Scegli il dominio per l'indirizzo";
  }
  if (choices.env.length > 500) return "Al massimo 500 variabili";
  if (wizardAppRoot(choices.appRoot) === null) return "La cartella dell'app deve stare dentro il repository, con / come separatore";
  return null;
}

/** A project name from where the code comes from: `utente/mio-sito.git` → `mio-sito`. */
export function suggestProjectName(from: string): string {
  const trimmed = from.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const last = trimmed.split(/[/\\:]/).pop() ?? "";
  return last
    .replace(/\.(git|zip)$/i, "")
    // GitHub names a downloaded archive after the branch: `mio-sito-main.zip`.
    .replace(/-(main|master)$/i, "")
    .slice(0, 100);
}
