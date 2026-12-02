#!/usr/bin/env node
// @ts-check
/**
 * runpanel — a RunPanel panel from a terminal and from CI: deploy and follow
 * it, read the app's log, pull and push its variables.
 *
 * One file and no dependencies, for Node 18+ and Bun, on Windows, macOS and
 * Linux. The panel serves it at /cli/runpanel.mjs with its own build written
 * into BUILD below, so a copy knows which build of the panel it came from;
 * `runpanel install` puts it on the PATH and `runpanel upgrade` takes the
 * panel's current one.
 *
 * It only calls the panel's REST API with an API token, as the token's user:
 * what it may do is the panel's to decide, never this file's. The token is
 * never printed (`--verbose` shows rpk_…abcd), is kept in a file only its
 * user can read, and never goes into the arguments of a process this file
 * starts. Messages are Italian, as the panel's are; the API's errors are
 * printed as they arrive.
 *
 * Imported as a module it runs nothing and hands out its pieces, for
 * tests/suites/cli-unit.mjs.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** The contract with the panel; lib/cli-protocol.ts says the same number. */
export const PROTOCOL = 1;

/** The panel's build this file came from, written in by the panel; "dev" in the repository. */
export const BUILD = "dev"; // runpanel:build

const MASK = "••••••••";
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a deploy or a log is read again when the live stream is gone. */
const POLL_MS = 2_000;
/** The panel sends a keepalive every 25 seconds: this much silence is a dead stream. */
const SILENT_STREAM_MS = 70_000;

const RUNTIME = typeof process.versions.bun === "string" ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`;
const USER_AGENT = `runpanel/${PROTOCOL} (${RUNTIME})`;

/** A failure to report in one line, and the exit code to end with. */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} [code]
   */
  constructor(message, code = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = code;
  }
}

// --- output ----------------------------------------------------------------------------------

/** @param {NodeJS.WriteStream} stream */
function colorOn(stream) {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
}

/** @param {string} code */
function paint(code) {
  /** @param {string} text @param {NodeJS.WriteStream} [stream] */
  return (text, stream = process.stderr) => (colorOn(stream) ? `\x1b[${code}m${text}\x1b[0m` : text);
}

const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const dim = paint("2");

/** @param {string} [text] */
function out(text = "") {
  process.stdout.write(`${text}\n`);
}

/** @param {string} [text] */
function say(text = "") {
  process.stderr.write(`${text}\n`);
}

/** @param {unknown} value */
function printJson(value) {
  out(JSON.stringify(value, null, 2));
}

/**
 * `rpk_…abcd`: enough to tell two tokens apart, never enough to use one.
 * @param {string} token
 */
export function maskToken(token) {
  return typeof token === "string" && token.length > 8 ? `rpk_…${token.slice(-4)}` : "rpk_…";
}

/**
 * "3 min fa", "ieri", "2 dic 2026".
 * @param {string | null | undefined} iso
 * @param {number} [now]
 */
export function ago(iso, now = Date.now()) {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return "—";
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 45) return "adesso";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min fa`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "un'ora fa" : `${hours} ore fa`;
  const days = Math.round(hours / 24);
  if (days === 1) return "ieri";
  if (days < 30) return `${days} giorni fa`;
  return new Date(at).toLocaleDateString("it-IT", { day: "numeric", month: "short", year: "numeric" });
}

/** @param {number | null | undefined} seconds */
function uptimeWords(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}g ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** @param {number | null | undefined} bytes */
function bytesWords(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1).replace(".", ",")} ${units[unit]}`;
}

/** The panel's words for a status (lib/status.ts). */
const STATUS_WORDS = /** @type {Record<string, string>} */ ({
  running: "In esecuzione",
  stopped: "Fermo",
  deploying: "Deploy in corso",
  building: "Build in corso",
  pending: "In attesa",
  error: "Errore",
  failed: "Fallito",
  superseded: "Sostituito",
  skipped: "Saltato",
  waiting: "In attesa della CI",
  sleeping: "Dormiente",
});

/** @param {any} project */
function projectStatus(project) {
  const status = project?.status === "stopped" && (project?.asleepSince || project?.asleep_since) ? "sleeping" : String(project?.status ?? "");
  return STATUS_WORDS[status] ?? (status || "—");
}

/** @param {string[][]} rows */
function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join("  ").trimEnd());
}

// --- the command line --------------------------------------------------------------------------

const OPTIONS = /** @type {const} */ ({
  server: { type: "string" },
  panel: { type: "string" },
  json: { type: "boolean" },
  verbose: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  check: { type: "boolean" },
  name: { type: "string" },
  "token-stdin": { type: "boolean" },
  "keep-token": { type: "boolean" },
  wait: { type: "boolean" },
  "wait-ci": { type: "boolean" },
  commit: { type: "string" },
  rebuild: { type: "boolean" },
  lines: { type: "string", short: "n" },
  follow: { type: "boolean", short: "f" },
  stderr: { type: "boolean" },
  grep: { type: "string" },
  deploy: { type: "boolean" },
  resolved: { type: "boolean" },
  prune: { type: "boolean" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  app: { type: "boolean" },
});

/** What every command takes. */
const COMMON = ["server", "panel", "json", "verbose", "help"];

/**
 * Each command: the options of its own, and how many words after its name.
 * @type {Record<string, { options: string[], min: number, max: number, usage: string }>}
 */
const COMMANDS = {
  login: { options: ["name", "token-stdin"], min: 1, max: 1, usage: "runpanel login <indirizzo> [--name casa] [--token-stdin]" },
  logout: { options: ["keep-token"], min: 0, max: 0, usage: "runpanel logout [--keep-token]" },
  projects: { options: [], min: 0, max: 0, usage: "runpanel projects" },
  status: { options: [], min: 0, max: 1, usage: "runpanel status [progetto]" },
  deploy: { options: ["wait", "wait-ci", "commit", "rebuild"], min: 1, max: 1, usage: "runpanel deploy <progetto> [--wait] [--wait-ci] [--commit <sha>] [--rebuild]" },
  logs: { options: ["lines", "follow", "stderr", "grep", "deploy"], min: 1, max: 1, usage: "runpanel logs <progetto> [-n 200] [-f] [--stderr] [--grep testo] [--deploy]" },
  "env pull": { options: ["resolved", "yes"], min: 1, max: 2, usage: "runpanel env pull <progetto> [file] [--resolved] [--yes]" },
  "env push": { options: ["prune", "dry-run", "yes"], min: 1, max: 2, usage: "runpanel env push <progetto> [file] [--prune] [--dry-run] [--yes]" },
  open: { options: ["app"], min: 1, max: 1, usage: "runpanel open <progetto> [--app]" },
  install: { options: [], min: 0, max: 0, usage: "runpanel install" },
  upgrade: { options: [], min: 0, max: 0, usage: "runpanel upgrade" },
};

/** @param {unknown} error */
function parseErrorText(error) {
  const code = /** @type {{ code?: string }} */ (error)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const option = /(--[\w-]+)/.exec(message)?.[1] ?? /'(-[^']+)'/.exec(message)?.[1] ?? "";
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") return `Opzione sconosciuta: ${option}. runpanel help le elenca.`;
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return `Manca il valore di ${option}.`;
  return `Riga di comando non valida: ${message}`;
}

/**
 * @typedef {Record<string, string | boolean | undefined>} Options
 * @typedef {{ command: string, args: string[], options: Options }} Parsed
 */

/**
 * The command, its words and its options; a `CliError` with exit code 2 for a
 * line that does not make sense.
 * @param {string[]} argv
 * @returns {Parsed}
 */
export function parseCommandLine(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new CliError(parseErrorText(error), 2);
  }
  const options = /** @type {Options} */ ({ ...parsed.values });
  const words = parsed.positionals;
  if (options.check) return { command: "check", args: [], options };
  if (options.version) return { command: "version", args: [], options };
  if (words.length === 0 || words[0] === "help" || options.help) return { command: "help", args: [], options };

  let command = words[0];
  let args = words.slice(1);
  if (command === "env") {
    const sub = words[1];
    if (sub !== "pull" && sub !== "push") throw new CliError("runpanel env vuole pull o push: runpanel env pull <progetto>.", 2);
    command = `env ${sub}`;
    args = words.slice(2);
  }
  const spec = COMMANDS[command];
  if (!spec) throw new CliError(`Comando sconosciuto: ${words[0]}. runpanel help elenca i comandi.`, 2);
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined || COMMON.includes(name) || spec.options.includes(name)) continue;
    throw new CliError(`--${name} non vale per runpanel ${command}. Si usa così: ${spec.usage}`, 2);
  }
  if (args.length < spec.min || args.length > spec.max) throw new CliError(`Si usa così: ${spec.usage}`, 2);
  return { command, args, options };
}

const HELP = `runpanel — il tuo pannello RunPanel dal terminale

Comandi:
  login <indirizzo>             salva un token per un pannello (--name casa, --token-stdin)
  logout                        revoca il token e lo toglie da questo computer (--keep-token)
  projects                      i progetti di tutti i server
  status [progetto]             lo stato dei server, o quello di un progetto
  deploy <progetto>             avvia un deploy; --wait lo segue dal vivo, --wait-ci aspetta la CI verde,
                                --commit <sha> distribuisce quel commit, --rebuild ricostruisce da zero
  logs <progetto>               le ultime righe dell'app (-n 200); -f le segue, --stderr solo gli errori,
                                --grep testo filtra, --deploy mostra il log dell'ultimo deploy
  env pull <progetto> [file]    scarica le variabili in .env (--resolved: come le riceve l'app)
  env push <progetto> [file]    carica un .env: mostra cosa cambia e chiede conferma
                                (--prune toglie quelle che il file non ha, --dry-run, --yes)
  open <progetto>               apre il progetto nel pannello (--app: il sito dell'app)
  install                       mette runpanel nel PATH
  upgrade                       prende la versione del pannello
  help                          questo aiuto

Per tutti:
  --server <nome|id>    un progetto di un altro server del cluster
  --panel <nome>        quale pannello salvato usare
  --json                la risposta dell'API così com'è, per gli script
  --verbose             le richieste fatte, con il token come rpk_…abcd
  --version             la versione di runpanel

In CI: RUNPANEL_URL e RUNPANEL_TOKEN al posto di login. RUNPANEL_CONFIG sposta il file della configurazione.`;

// --- configuration -------------------------------------------------------------------------------

/**
 * @typedef {{ url: string, token: string, hint: string, account: string | null, access: string | null, checkedAt?: string, build?: string, warnedFor?: string }} PanelEntry
 * @typedef {{ version: 1, current: string | null, panels: Record<string, PanelEntry> }} Config
 * @typedef {{ platform: string, env: Record<string, string | undefined>, home: string }} Place
 */

/**
 * Where the configuration lives: `%APPDATA%\RunPanel\config.json` on Windows,
 * `~/.config/runpanel/config.json` (or under `$XDG_CONFIG_HOME`) elsewhere,
 * or wherever `RUNPANEL_CONFIG` says.
 * @param {Place} place
 */
export function configPath({ platform, env, home }) {
  if (env.RUNPANEL_CONFIG) return path.resolve(env.RUNPANEL_CONFIG);
  if (platform === "win32") {
    return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "RunPanel", "config.json");
  }
  const base = env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.posix.join(home, ".config");
  return path.posix.join(base, "runpanel", "config.json");
}

/**
 * Where `install` puts the file and the command.
 * @param {Place} place
 */
export function installPaths({ platform, env, home }) {
  if (platform === "win32") {
    const dir = path.win32.join(env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "RunPanel");
    const binDir = path.win32.join(dir, "bin");
    return { dir, file: path.win32.join(dir, "runpanel.mjs"), binDir, launcher: path.win32.join(binDir, "runpanel.cmd") };
  }
  const data = env.XDG_DATA_HOME && path.posix.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.posix.join(home, ".local", "share");
  const dir = path.posix.join(data, "runpanel");
  const binDir = path.posix.join(home, ".local", "bin");
  return { dir, file: path.posix.join(dir, "runpanel.mjs"), binDir, launcher: path.posix.join(binDir, "runpanel") };
}

/**
 * The command `install` writes: the runtime that ran it, Node or Bun, on the
 * installed file.
 * @param {string} platform
 * @param {string} runtime
 * @param {string} file
 */
export function launcherText(platform, runtime, file) {
  if (platform === "win32") return `@echo off\r\n"${runtime}" "${file}" %*\r\n`;
  /** @param {string} text */
  const quote = (text) => `'${text.replace(/'/g, "'\\''")}'`;
  return `#!/bin/sh\n# Scritto da runpanel install.\nexec ${quote(runtime)} ${quote(file)} "$@"\n`;
}

/** @returns {Config} */
function emptyConfig() {
  return { version: 1, current: null, panels: {} };
}

/**
 * @param {unknown} data
 * @returns {Config}
 */
function configFrom(data) {
  const config = emptyConfig();
  if (!data || typeof data !== "object") return config;
  const raw = /** @type {{ current?: unknown, panels?: unknown }} */ (data);
  if (raw.panels && typeof raw.panels === "object") {
    for (const [name, value] of Object.entries(/** @type {Record<string, any>} */ (raw.panels))) {
      if (!value || typeof value.url !== "string" || typeof value.token !== "string") continue;
      config.panels[name] = {
        url: value.url,
        token: value.token,
        hint: typeof value.hint === "string" ? value.hint : value.token.slice(-4),
        account: typeof value.account === "string" ? value.account : null,
        access: typeof value.access === "string" ? value.access : null,
        ...(typeof value.checkedAt === "string" ? { checkedAt: value.checkedAt } : {}),
        ...(typeof value.build === "string" ? { build: value.build } : {}),
        ...(typeof value.warnedFor === "string" ? { warnedFor: value.warnedFor } : {}),
      };
    }
  }
  config.current = typeof raw.current === "string" && config.panels[raw.current] ? raw.current : null;
  return config;
}

/**
 * The configuration, or an empty one when there is none yet. Found readable
 * by others, it is put back to 0600 with a word, as ssh does.
 * @param {string} file
 * @returns {Config}
 */
export function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return emptyConfig();
    throw new CliError(`Non riesco a leggere ${file}: ${/** @type {Error} */ (error).message}`);
  }
  if (process.platform !== "win32") {
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode & 0o077) {
        fs.chmodSync(file, 0o600);
        say(yellow(`Attenzione: ${file} era leggibile da altri utenti (${mode.toString(8)}): l'ho rimesso a 600.`));
      }
    } catch {
      /* a file that cannot be checked is still read */
    }
  }
  try {
    return configFrom(JSON.parse(text));
  } catch {
    throw new CliError(`${file} non è un JSON valido: correggilo, o cancellalo e rifai runpanel login.`);
  }
}

/**
 * A file only its user can read, written whole or not at all: a temporary
 * file in the same folder, then a rename over the old one.
 * @param {string} file
 * @param {string} text
 * @param {number} mode
 */
function writeFileAtomic(file, text, mode) {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temp, text, { mode });
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* nothing left to clean */
    }
    throw error;
  }
}

/**
 * @param {string} file
 * @param {Config} config
 */
export function writeConfig(file, config) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  } catch (error) {
    throw new CliError(`Non riesco a scrivere ${file}: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * A panel's address as runpanel keeps it: scheme, host and port, https when
 * none is given.
 * @param {string} input
 */
export function normalizePanelUrl(input) {
  const raw = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CliError(`Indirizzo non valido: ${input}`, 2);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new CliError(`L'indirizzo deve iniziare con https:// o http://: ${input}`, 2);
  if (url.username || url.password) throw new CliError("Niente nome utente o password nell'indirizzo: il token si incolla dopo.", 2);
  return url.origin;
}

/**
 * Loopback and private networks, as lib/validation.ts judges them for the
 * panel: plain http there is a choice, on the internet a leak.
 * @param {string} hostname
 */
export function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(":")) return host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  return false;
}

/**
 * @typedef {{ name: string, url: string, token: string, fromEnv: boolean, entry: PanelEntry | null }} Panel
 */

/**
 * The panel a command talks to: `--panel`, else `RUNPANEL_URL` with
 * `RUNPANEL_TOKEN` (CI: nothing is written), else the one in use.
 * @param {() => Config} config
 * @param {Record<string, string | undefined>} env
 * @param {string | null} wanted
 * @returns {Panel}
 */
export function selectPanel(config, env, wanted) {
  if (!wanted) {
    const url = env.RUNPANEL_URL?.trim();
    const token = env.RUNPANEL_TOKEN?.trim();
    if (url || token) {
      if (!url || !token) throw new CliError("Servono tutte e due: RUNPANEL_URL e RUNPANEL_TOKEN.");
      return { name: "RUNPANEL_URL", url: normalizePanelUrl(url), token, fromEnv: true, entry: null };
    }
  }
  const saved = config();
  const names = Object.keys(saved.panels);
  if (wanted) {
    const entry = saved.panels[wanted];
    if (!entry) {
      throw new CliError(
        names.length > 0
          ? `Nessun pannello salvato come «${wanted}»: ci sono ${names.join(", ")}.`
          : `Nessun pannello salvato come «${wanted}»: runpanel login <indirizzo> --name ${wanted}`
      );
    }
    return { name: wanted, url: entry.url, token: entry.token, fromEnv: false, entry };
  }
  const name = saved.current ?? (names.length === 1 ? names[0] : null);
  if (!name) {
    throw new CliError(
      names.length === 0
        ? "Nessun pannello: runpanel login https://pannello.esempio.it"
        : `Più pannelli salvati (${names.join(", ")}): scegline uno con --panel.`
    );
  }
  const entry = saved.panels[name];
  return { name, url: entry.url, token: entry.token, fromEnv: false, entry };
}

// --- talking to the panel ------------------------------------------------------------------------

/**
 * @typedef {{ id: string, name: string, self: boolean, url: string | null }} Member
 * @typedef {{ solo: boolean, selfId: string | null, members: Member[] }} Cluster
 * @typedef {{ status: number, headers: Headers, body: any }} Reply
 * @typedef {{ body?: unknown, member?: Member | null, headers?: Record<string, string>, timeoutMs?: number }} CallOptions
 * @typedef {{ command: string, args: string[], options: Options, verbose: boolean, json: boolean, configFile: string, config: () => Config, panel: () => Panel, cache: { cluster?: Cluster } }} Ctx
 */

/**
 * An API path on the panel, or on another server of its cluster through the
 * token forward, `/api/cluster/forward/<id>/…`.
 * @param {string} base
 * @param {string} apiPath
 * @param {Member | null | undefined} member
 */
export function apiUrl(base, apiPath, member) {
  if (!member || member.self) return `${base}${apiPath}`;
  return `${base}/api/cluster/forward/${encodeURIComponent(member.id)}/${apiPath.replace(/^\/api\//, "")}`;
}

/**
 * What went wrong on the way, in words.
 * @param {unknown} error
 * @param {string} base
 */
function networkText(error, base) {
  const cause = /** @type {any} */ (error)?.cause ?? error;
  const code = String(cause?.code ?? "");
  const name = /** @type {any} */ (error)?.name;
  if (name === "TimeoutError" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return `${base} non ha risposto in tempo.`;
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return `${base} non risponde: connessione rifiutata.`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `Non trovo ${new URL(base).hostname}: controlla l'indirizzo.`;
  if (/CERT|SSL|TLS/i.test(code)) return `Il certificato HTTPS di ${base} non è valido (${code}).`;
  return `${base} non è raggiungibile: ${cause?.message ?? String(error)}`;
}

/**
 * The API's error as it came, with what to do about a token that no longer works.
 * @param {Reply} reply
 * @param {Panel} panel
 */
export function apiErrorText(reply, panel) {
  if (reply.status >= 300 && reply.status < 400) {
    return `Il pannello rimanda a ${reply.headers.get("location") ?? "un altro indirizzo"}: rifai runpanel login con quell'indirizzo.`;
  }
  const body = reply.body;
  const message =
    body && typeof body === "object" && typeof body.error === "string"
      ? body.error
      : typeof body === "string" && body.trim() && body.length < 300
        ? body.trim()
        : `HTTP ${reply.status}`;
  if (reply.status === 401) {
    const fix = panel.fromEnv ? "controlla RUNPANEL_TOKEN" : `crea un token nuovo e rifai runpanel login ${panel.url}`;
    return `${message}: il token non vale più (revocato, scaduto, o l'accesso via token è spento). ${fix[0].toUpperCase()}${fix.slice(1)}.`;
  }
  return message;
}

/**
 * One call to the panel, as the token's user. Never throws on a status: the
 * reply says it.
 * @param {Ctx} ctx
 * @param {string} method
 * @param {string} apiPath
 * @param {CallOptions} [opts]
 * @returns {Promise<Reply>}
 */
async function call(ctx, method, apiPath, opts = {}) {
  const panel = ctx.panel();
  const url = apiUrl(panel.url, apiPath, opts.member);
  /** @type {Record<string, string>} */
  const headers = { authorization: `Bearer ${panel.token}`, accept: "application/json", "user-agent": USER_AGENT, ...opts.headers };
  let payload;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(opts.body);
  }
  if (ctx.verbose) say(dim(`→ ${method} ${url} (${maskToken(panel.token)})`));
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
  } catch (error) {
    throw new CliError(networkText(error, panel.url));
  }
  const text = await res.text();
  let body = /** @type {any} */ (text);
  if ((res.headers.get("content-type") ?? "").includes("json")) {
    try {
      body = JSON.parse(text);
    } catch {
      /* the text, then */
    }
  }
  if (ctx.verbose) say(dim(`← ${res.status} in ${Date.now() - started} ms`));
  return { status: res.status, headers: res.headers, body };
}

/**
 * A call that has to work: an error status becomes a `CliError` with the API's words.
 * @param {Ctx} ctx
 * @param {string} method
 * @param {string} apiPath
 * @param {CallOptions} [opts]
 */
async function callOk(ctx, method, apiPath, opts = {}) {
  const reply = await call(ctx, method, apiPath, opts);
  if (reply.status >= 300) throw new CliError(apiErrorText(reply, ctx.panel()));
  return reply;
}

/**
 * The cluster as the panel sees it, asked once per run.
 * @param {Ctx} ctx
 * @returns {Promise<Cluster>}
 */
async function clusterInfo(ctx) {
  if (ctx.cache.cluster) return ctx.cache.cluster;
  const { body } = await callOk(ctx, "GET", "/api/cluster");
  const members = Array.isArray(body?.members)
    ? body.members.map((/** @type {any} */ m) => ({ id: String(m.id), name: String(m.name), self: m.self === true, url: typeof m.url === "string" ? m.url : null }))
    : [];
  return (ctx.cache.cluster = { solo: body?.solo === true || members.length === 0, selfId: typeof body?.selfId === "string" ? body.selfId : null, members });
}

/**
 * `--server`: by id, or by name ignoring case.
 * @param {Member[]} members
 * @param {string} query
 */
export function pickServer(members, query) {
  const wanted = query.trim();
  const byId = members.filter((m) => m.id === wanted);
  if (byId.length === 1) return byId[0];
  const byName = members.filter((m) => m.name.toLowerCase() === wanted.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new CliError(`Più server si chiamano «${wanted}»: usa il loro id (${byName.map((m) => m.id).join(", ")}).`, 2);
  throw new CliError(`Nessun server «${wanted}»${members.length > 0 ? `: ci sono ${members.map((m) => m.name).join(", ")}` : ""}.`, 2);
}

/**
 * @param {Ctx} ctx
 * @returns {Promise<Member | null>}
 */
async function serverOption(ctx) {
  const wanted = ctx.options.server;
  if (typeof wanted !== "string") return null;
  const cluster = await clusterInfo(ctx);
  if (cluster.solo) throw new CliError("Questo pannello non fa parte di un cluster: --server non serve.", 2);
  return pickServer(cluster.members, wanted);
}

/**
 * The project a word names: its id, then its slug, then its name ignoring
 * case. On several servers the same word may name several: then it says so.
 * @param {any[]} projects
 * @param {string} query
 * @returns {{ project: any } | { ambiguous: any[] } | { missing: true }}
 */
export function pickProject(projects, query) {
  const wanted = query.trim();
  const tiers = [
    (/** @type {any} */ p) => p?.id === wanted,
    (/** @type {any} */ p) => p?.slug === wanted,
    (/** @type {any} */ p) => typeof p?.name === "string" && p.name.toLowerCase() === wanted.toLowerCase(),
  ];
  for (const tier of tiers) {
    const found = projects.filter(tier);
    if (found.length === 1) return { project: found[0] };
    if (found.length > 1) return { ambiguous: found };
  }
  return { missing: true };
}

/**
 * Every project the token's user sees: on every server with a cluster, on
 * this one alone without, on one with `--server`.
 * @param {Ctx} ctx
 */
async function listProjects(ctx) {
  const server = await serverOption(ctx);
  const cluster = await clusterInfo(ctx);
  if (server) {
    const reply = await callOk(ctx, "GET", "/api/projects", { member: server });
    const items = (Array.isArray(reply.body) ? reply.body : []).map((/** @type {any} */ p) => ({ ...p, memberId: server.id, memberName: server.name }));
    return { raw: reply.body, items, cluster, unreachable: /** @type {string[]} */ ([]) };
  }
  if (cluster.solo) {
    const reply = await callOk(ctx, "GET", "/api/projects");
    return { raw: reply.body, items: Array.isArray(reply.body) ? reply.body : [], cluster, unreachable: /** @type {string[]} */ ([]) };
  }
  const reply = await callOk(ctx, "GET", "/api/cluster/projects");
  const items = Array.isArray(reply.body?.items) ? reply.body.items : [];
  const unreachable = (Array.isArray(reply.body?.members) ? reply.body.members : [])
    .filter((/** @type {any} */ m) => m && m.reachable === false)
    .map((/** @type {any} */ m) => String(m.name));
  return { raw: reply.body, items, cluster, unreachable };
}

/**
 * @param {Ctx} ctx
 * @param {string} query
 * @returns {Promise<{ project: any, member: Member | null }>}
 */
async function findProject(ctx, query) {
  const listing = await listProjects(ctx);
  const pick = pickProject(listing.items, query);
  if ("project" in pick) {
    const memberId = pick.project.memberId;
    const member = listing.cluster.solo ? null : (listing.cluster.members.find((m) => m.id === memberId) ?? null);
    return { project: pick.project, member };
  }
  if ("ambiguous" in pick) {
    const where = pick.ambiguous.map((p) => `${p.name} su ${p.memberName ?? "?"}`).join(", ");
    throw new CliError(`Più progetti si chiamano così: aggiungi --server (${where}).`, 2);
  }
  const silent = listing.unreachable.length > 0 ? ` Non rispondono: ${listing.unreachable.join(", ")}.` : "";
  throw new CliError(`Progetto non trovato: ${query}.${silent} runpanel projects li elenca.`);
}

/** @param {any} project @param {Member | null} member */
function projectLabel(project, member) {
  return `«${project?.name ?? project?.id}»${member && !member.self ? ` su ${member.name}` : ""}`;
}

/** @param {string} id */
function projectPath(id) {
  return `/api/projects/${encodeURIComponent(id)}`;
}

// --- the version --------------------------------------------------------------------------------

/**
 * What `GET /api/cli` means for this copy: an error when its protocol is under
 * the panel's minimum, a warning once per build when the panel was updated
 * since the file came from it.
 * @param {{ protocol: number, build: string }} own
 * @param {any} server
 * @param {{ warnedFor?: string }} remembered
 * @returns {{ error?: string, warn?: string, warnedFor?: string }}
 */
export function versionVerdict(own, server, remembered) {
  if (typeof server?.minProtocol === "number" && own.protocol < server.minProtocol) {
    return { error: "Questa versione di runpanel è troppo vecchia per il pannello: aggiornala con runpanel upgrade." };
  }
  const build = typeof server?.build === "string" ? server.build : null;
  if (typeof server?.protocol === "number" && own.protocol > server.protocol) {
    if (build && remembered.warnedFor === build) return {};
    return { warn: "Il pannello è più vecchio di questo runpanel: qualche comando potrebbe non funzionare finché non lo aggiorni.", warnedFor: build ?? undefined };
  }
  if (own.build !== "dev" && build && build !== own.build && remembered.warnedFor !== build) {
    return { warn: "Il pannello è stato aggiornato: runpanel upgrade", warnedFor: build };
  }
  return {};
}

/**
 * @param {Ctx} ctx
 * @param {string} name
 * @param {Partial<PanelEntry>} patch
 */
function updateEntry(ctx, name, patch) {
  try {
    const fresh = readConfig(ctx.configFile);
    const entry = fresh.panels[name];
    if (!entry) return;
    fresh.panels[name] = { ...entry, ...patch };
    writeConfig(ctx.configFile, fresh);
  } catch {
    /* remembering when the version was checked is not worth failing a command for */
  }
}

/**
 * At most once a day per panel: the panel's build and protocol against this
 * file's. With RUNPANEL_TOKEN nothing is written, so it asks every time.
 * @param {Ctx} ctx
 */
async function checkVersion(ctx) {
  const panel = ctx.panel();
  const entry = panel.entry;
  if (entry?.checkedAt && Date.now() - Date.parse(entry.checkedAt) < DAY_MS) return;
  let reply;
  try {
    reply = await call(ctx, "GET", "/api/cli", { timeoutMs: 15_000 });
  } catch {
    return;
  }
  if (reply.status !== 200 || !reply.body || typeof reply.body !== "object") return;
  const verdict = versionVerdict({ protocol: PROTOCOL, build: BUILD }, reply.body, entry ?? {});
  if (verdict.warn) say(yellow(verdict.warn));
  if (verdict.error) throw new CliError(verdict.error);
  if (!panel.fromEnv) {
    updateEntry(ctx, panel.name, {
      checkedAt: new Date().toISOString(),
      ...(typeof reply.body.build === "string" ? { build: reply.body.build } : {}),
      ...(verdict.warnedFor ? { warnedFor: verdict.warnedFor } : {}),
    });
  }
}

// --- the live stream ----------------------------------------------------------------------------

/**
 * Server-sent events, from chunks cut anywhere: `data:` lines joined, a
 * blank line ending an event, comments (the keepalive) skipped.
 * @param {(data: string) => void} onEvent
 */
export function createSseParser(onEvent) {
  let buffer = "";
  /** @type {string[]} */
  let data = [];
  /** @param {string} line */
  const take = (line) => {
    if (line === "") {
      if (data.length > 0) onEvent(data.join("\n"));
      data = [];
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
  };
  return {
    /** @param {string} chunk */
    push(chunk) {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        take(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
    },
    end() {
      if (buffer) take(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      buffer = "";
      take("");
    },
  };
}

/**
 * @typedef {{ done: Promise<void>, close: () => void }} EventStream
 */

/**
 * A project's live stream. Resolves once the panel says `ready` — from then
 * on it is subscribed and misses nothing — or null when no stream comes in
 * time: a proxy that holds it back, an old panel. The caller then reads by
 * polling.
 * @param {Ctx} ctx
 * @param {string} apiPath
 * @param {Member | null} member
 * @param {(event: any) => void} onEvent
 * @returns {Promise<EventStream | null>}
 */
async function openEvents(ctx, apiPath, member, onEvent) {
  const panel = ctx.panel();
  const url = apiUrl(panel.url, apiPath, member);
  const controller = new AbortController();
  /** @type {(ready: boolean) => void} */
  let settle = () => {};
  const ready = new Promise((resolve) => {
    settle = resolve;
  });
  const readyTimer = setTimeout(() => settle(false), 10_000);
  if (ctx.verbose) say(dim(`→ GET ${url} (stream, ${maskToken(panel.token)})`));

  let res;
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${panel.token}`, accept: "text/event-stream", "user-agent": USER_AGENT },
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(readyTimer);
    if (ctx.verbose) say(dim(`stream non aperto: ${networkText(error, panel.url)}`));
    return null;
  }
  const body = res.body;
  if (!res.ok || !body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    clearTimeout(readyTimer);
    if (ctx.verbose) say(dim(`stream non aperto: HTTP ${res.status}`));
    await body?.cancel().catch(() => undefined);
    return null;
  }

  const parser = createSseParser((data) => {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.type === "ready") settle(true);
    onEvent(event);
  });
  let heard = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - heard > SILENT_STREAM_MS) controller.abort();
  }, 5_000);
  watchdog.unref?.();

  const done = (async () => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        heard = Date.now();
        parser.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* cut: the caller goes on by polling */
    } finally {
      clearInterval(watchdog);
      clearTimeout(readyTimer);
      settle(false);
    }
  })();

  if (!(await ready)) {
    controller.abort();
    await done;
    if (ctx.verbose) say(dim("stream non pronto in 10 secondi: leggo ogni 2 secondi"));
    return null;
  }
  return { done, close: () => controller.abort() };
}

/**
 * Wait, unless `stop` resolves first.
 * @param {number} ms
 * @param {Promise<unknown>} stop
 */
function pause(ms, stop) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void stop.then(() => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

// --- lines already seen -------------------------------------------------------------------------

/**
 * How many lines at the start of `next` are the last lines of `previous`.
 * @template T
 * @param {readonly T[]} previous
 * @param {readonly T[]} next
 */
export function overlapCount(previous, next) {
  for (let k = Math.min(previous.length, next.length); k > 0; k--) {
    let same = true;
    for (let i = 0; i < k; i++) {
      if (previous[previous.length - k + i] !== next[i]) {
        same = false;
        break;
      }
    }
    if (same) return k;
  }
  return 0;
}

/**
 * Whether `run` sits whole, in order, somewhere in `lines`.
 * @template T
 * @param {readonly T[]} lines
 * @param {readonly T[]} run
 */
function containsRun(lines, run) {
  outer: for (let start = lines.length - run.length; start >= 0; start--) {
    for (let i = 0; i < run.length; i++) if (lines[start + i] !== run[i]) continue outer;
    return true;
  }
  return false;
}

/**
 * The lines of a fresh read that were not printed yet. `printed` ends where the
 * printing stopped; `fetched` is the end of the log as it is now, which may
 * be ahead of it (new lines), behind it (the log on disk lags the stream by a
 * moment), or so far ahead that nothing overlaps — then all of it, marked as
 * a gap.
 * @param {readonly string[]} printed
 * @param {readonly string[]} fetched
 * @returns {{ lines: string[], gap: boolean }}
 */
export function unseenLines(printed, fetched) {
  if (fetched.length === 0) return { lines: [], gap: false };
  if (printed.length === 0) return { lines: [...fetched], gap: false };
  const k = overlapCount(printed, fetched);
  if (k > 0) return { lines: fetched.slice(k), gap: false };
  if (containsRun(printed, fetched)) return { lines: [], gap: false };
  return { lines: [...fetched], gap: true };
}

/** The last `size` lines printed, to recognise them in a later read. */
function recentLines(size = 1000) {
  /** @type {string[]} */
  const lines = [];
  return {
    /** @param {string} line */
    push(line) {
      lines.push(line);
      if (lines.length > size) lines.splice(0, lines.length - size);
    },
    all: () => lines,
  };
}

/** @param {unknown} log */
function logLines(log) {
  if (typeof log !== "string" || log === "") return [];
  const lines = log.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// --- following a deploy -------------------------------------------------------------------------

/**
 * @typedef {{ kind: "line", text: string } | { kind: "started", deploymentId: string } | { kind: "waiting" } | { kind: "resumed" } | { kind: "done", ok: boolean, status: string, message: string | null }} Step
 */

/**
 * What a deploy's events mean for whoever follows it, one event at a time.
 *
 * With an id (a deploy that started, a push waiting for the CI) it follows
 * that row. Without one — the request was queued behind a deploy in progress
 * — it takes the first deploy that starts and is not among the `known` ones:
 * the rows that were there before the request. A push waiting for its CI
 * (`waiting`, `skipped`) is never that deploy.
 * @param {{ deploymentId?: string | null, known?: Iterable<string> }} [start]
 */
export function createDeployFollower({ deploymentId = null, known = [] } = {}) {
  const ignored = new Set(known);
  /** @type {string | null} */
  let target = deploymentId;
  let waitingShown = false;
  let wasWaiting = false;
  let finished = false;

  /**
   * @param {string} value
   * @param {string | null} [message]
   * @returns {Step[]}
   */
  function status(value, message = null) {
    if (finished) return [];
    switch (value) {
      case "waiting":
        wasWaiting = true;
        if (waitingShown) return [];
        waitingShown = true;
        return [{ kind: "waiting" }];
      case "pending":
      case "building":
        if (!wasWaiting) return [];
        wasWaiting = false;
        return [{ kind: "resumed" }];
      case "running":
      case "superseded":
        finished = true;
        return [{ kind: "done", ok: true, status: value, message: null }];
      case "failed":
      case "skipped":
        finished = true;
        return [{ kind: "done", ok: false, status: value, message: message ?? null }];
      default:
        return [];
    }
  }

  /**
   * @param {string} id
   * @returns {Step[]}
   */
  function latch(id) {
    if (target !== null) return [];
    target = id;
    return [{ kind: "started", deploymentId: id }];
  }

  /**
   * @param {any} event
   * @returns {Step[]}
   */
  function handle(event) {
    if (finished || !event || typeof event !== "object") return [];
    const id = typeof event.deploymentId === "string" ? event.deploymentId : null;
    if (!id) return [];
    /** @type {Step[]} */
    const steps = [];
    if (target === null) {
      if (ignored.has(id)) return [];
      const real = event.type === "deploy:log" || (event.type === "deploy:status" && event.status !== "waiting" && event.status !== "skipped");
      if (!real) {
        ignored.add(id);
        return [];
      }
      steps.push(...latch(id));
    }
    if (id !== target) return steps;
    if (event.type === "deploy:log" && typeof event.line === "string") steps.push({ kind: "line", text: event.line });
    else if (event.type === "deploy:status" && typeof event.status === "string") {
      steps.push(...status(event.status, typeof event.message === "string" ? event.message : null));
    }
    return steps;
  }

  return {
    handle,
    status,
    latch,
    get target() {
      return target;
    },
    get finished() {
      return finished;
    },
  };
}

/**
 * The queued deploy in the project's history: the oldest row not known before
 * the request that is a deploy, not a push waiting for its CI.
 * @param {any[]} rows newest first, as the API lists them
 * @param {Set<string>} known
 */
export function pickQueuedDeploy(rows, known) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || typeof row.id !== "string" || known.has(row.id)) continue;
    if (row.status === "waiting" || row.status === "skipped") continue;
    return row;
  }
  return null;
}

/**
 * Print a deploy as it goes, from the stream and, when there is none or it
 * drops, from a read every two seconds. Ctrl+C stops watching, not the deploy.
 * @param {Ctx} ctx
 * @param {{ project: any, member: Member | null, follower: ReturnType<typeof createDeployFollower>, known: Set<string>, stream: EventStream | null, printed: ReturnType<typeof recentLines>, write: (text: string) => void, backlog?: any[], onEvent?: ((event: any) => void) | null }} run
 * @returns {Promise<{ kind: "done", ok: boolean, status: string, message: string | null } | { kind: "interrupted" }>}
 */
async function followDeploy(ctx, run) {
  const { follower, printed, write } = run;
  /** @type {(result: any) => void} */
  let finish = () => {};
  const outcome = new Promise((resolve) => {
    finish = resolve;
  });
  let over = false;
  void outcome.then(() => {
    over = true;
  });

  /** @param {Step[]} steps */
  const apply = (steps) => {
    for (const step of steps) {
      if (step.kind === "line") {
        write(step.text);
        printed.push(step.text);
      } else if (step.kind === "waiting") say(yellow("In attesa della CI…"));
      else if (step.kind === "resumed") say("La CI è verde: parte il deploy.");
      else if (step.kind === "started" && ctx.verbose) say(dim(`deploy ${step.deploymentId}`));
      else if (step.kind === "done") finish(step);
    }
  };
  run.onEvent = (/** @type {any} */ event) => apply(follower.handle(event));
  for (const event of run.backlog ?? []) apply(follower.handle(event));

  const interrupt = () => {
    say("");
    say("Smetto di seguire: il deploy continua sul pannello.");
    finish({ kind: "interrupted" });
  };
  process.once("SIGINT", interrupt);

  const base = projectPath(run.project.id);
  const poll = async () => {
    if (follower.target === null) {
      const list = await callOk(ctx, "GET", `${base}/logs`, { member: run.member });
      const found = pickQueuedDeploy(Array.isArray(list.body) ? list.body : [], run.known);
      if (!found) return;
      apply(follower.latch(found.id));
    }
    const target = follower.target;
    if (target === null) return;
    const { body } = await callOk(ctx, "GET", `/api/deployments/${encodeURIComponent(target)}?tail=200`, { member: run.member });
    const fresh = unseenLines(printed.all(), logLines(body?.build_log));
    if (fresh.gap) say(dim("[…]"));
    for (const line of fresh.lines) {
      write(line);
      printed.push(line);
    }
    if (typeof body?.status === "string") apply(follower.status(body.status, typeof body.error_message === "string" ? body.error_message : null));
  };

  void (async () => {
    if (run.stream) await Promise.race([run.stream.done, outcome]);
    if (over) return;
    if (run.stream) say(dim("Il collegamento in diretta si è interrotto: continuo a leggere il deploy ogni 2 secondi."));
    let failures = 0;
    while (!over) {
      try {
        await poll();
        failures = 0;
      } catch (error) {
        failures++;
        const message = error instanceof Error ? error.message : String(error);
        if (failures >= 5) finish({ kind: "done", ok: false, status: "unknown", message });
        else if (ctx.verbose) say(dim(message));
      }
      if (!over) await pause(POLL_MS, outcome);
    }
  })();

  const result = await outcome;
  process.off("SIGINT", interrupt);
  run.stream?.close();
  return result;
}

/**
 * The end of a followed deploy, in a line, and its exit code.
 * @param {Ctx} ctx
 * @param {any} result
 * @param {{ project: any, member: Member | null, deploymentId: string | null }} about
 */
async function reportDeploy(ctx, result, about) {
  if (result.kind === "interrupted") return 130;
  let record = null;
  if (about.deploymentId) {
    const reply = await call(ctx, "GET", `/api/deployments/${encodeURIComponent(about.deploymentId)}?tail=200`, { member: about.member }).catch(() => null);
    if (reply && reply.status === 200) record = reply.body;
  }
  if (ctx.json && record) printJson(record);
  const label = projectLabel(about.project, about.member);
  if (result.ok) {
    const sha = typeof record?.commit_sha === "string" ? ` (${record.commit_sha.slice(0, 7)})` : "";
    say(green(`✓ Deploy riuscito: ${label} è online${sha}.`));
    return 0;
  }
  if (result.status === "skipped") {
    say(red(`✗ Deploy non eseguito: ${result.message ?? record?.error_message ?? "saltato"}`));
    return 1;
  }
  if (result.status === "unknown") {
    say(red(`✗ Non riesco più a seguire il deploy, che continua sul pannello: ${result.message}`));
    return 1;
  }
  const explanation = record?.explanation;
  if (explanation && typeof explanation.title === "string") {
    say(red(`✗ Deploy fallito: ${explanation.title} — ${explanation.hint ?? ""}`.trimEnd()));
  } else {
    say(red(`✗ Deploy fallito: ${result.message ?? record?.error_message ?? "motivo sconosciuto"}`));
  }
  return 1;
}

// --- .env files ---------------------------------------------------------------------------------

/*
  parseDotenv below is lib/dotenv-parse.ts, the parser of the panel's own
  Variables tab, copied as it is so a file reads here exactly as it reads
  there. cli-unit runs both on the same files and fails when they disagree.
*/

/** Same rule as the variables API (`envVarsSchema`), so nothing parsed here is refused there. */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_KEY = 64;
const MAX_VALUE = 65_536;
/** A comment that is a variable switched off, `# KEY=value`: never help. */
const COMMENTED_ASSIGNMENT = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/;
const MAX_COMMENT = 300;

/** @param {string} raw */
function commentText(raw) {
  return raw.replace(/^#+/, "").trim();
}

/** @type {Record<string, string>} */
const ESCAPES = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

/** @param {string} raw */
function unescapeDouble(raw) {
  return raw.replace(/\\([nrt"\\])/g, (_, /** @type {string} */ ch) => ESCAPES[ch]);
}

/**
 * @param {string} text
 * @returns {{ vars: { key: string, value: string }[], invalid: { line: number, text: string, reason: string }[], duplicates: string[], comments: Record<string, string> }}
 */
export function parseDotenv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  /** @type {string[]} */
  const order = [];
  const values = new Map();
  const duplicates = new Set();
  /** @type {{ line: number, text: string, reason: string }[]} */
  const invalid = [];
  /** @type {Record<string, string>} */
  const comments = Object.create(null);
  /** @type {string[]} */
  let above = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed) {
      above = [];
      continue;
    }
    if (trimmed.startsWith("#")) {
      const text = commentText(trimmed);
      if (COMMENTED_ASSIGNMENT.test(text)) above = [];
      else if (text) above.push(text);
      continue;
    }
    const help = above.join(" ");
    above = [];

    const body = trimmed.replace(/^export\s+/, "");
    const eq = body.indexOf("=");
    if (eq <= 0) {
      invalid.push({ line: lineNo, text: trimmed, reason: eq === 0 ? "manca il nome prima di =" : "manca il segno =" });
      continue;
    }

    const key = body.slice(0, eq).trim();
    if (!KEY_PATTERN.test(key) || key.length > MAX_KEY) {
      invalid.push({ line: lineNo, text: trimmed, reason: "nome non valido: lettere, numeri e _, senza iniziare con un numero" });
      continue;
    }

    let rest = body.slice(eq + 1).trimStart();
    let value;
    let inline = "";
    const quote = rest[0];

    if (quote === '"' || quote === "'" || quote === "`") {
      let collected = rest.slice(1);
      let close = findClose(collected, quote);
      let j = i;
      while (close < 0 && j + 1 < lines.length) {
        j++;
        collected += "\n" + lines[j];
        close = findClose(collected, quote);
      }
      if (close < 0) {
        invalid.push({ line: lineNo, text: trimmed, reason: `virgolette ${quote} non chiuse` });
        continue;
      }
      i = j;
      const inner = collected.slice(0, close);
      value = quote === '"' ? unescapeDouble(inner) : inner;
      rest = collected.slice(close + 1).trim();
      if (rest && !rest.startsWith("#")) {
        invalid.push({ line: lineNo, text: trimmed, reason: "testo dopo le virgolette di chiusura" });
        continue;
      }
      inline = commentText(rest);
    } else {
      const comment = rest.search(/\s#/);
      value = (comment >= 0 ? rest.slice(0, comment) : rest).trim();
      if (comment >= 0) inline = commentText(rest.slice(comment).trim());
    }

    if (value.length > MAX_VALUE) {
      invalid.push({ line: lineNo, text: `${key}=…`, reason: "valore troppo lungo" });
      continue;
    }

    if (values.has(key)) duplicates.add(key);
    else order.push(key);
    values.set(key, value);
    const said = help || (COMMENTED_ASSIGNMENT.test(inline) ? "" : inline);
    if (said && !(key in comments)) comments[key] = said.length > MAX_COMMENT ? `${said.slice(0, MAX_COMMENT - 1).trimEnd()}…` : said;
  }

  return {
    vars: order.map((key) => ({ key, value: values.get(key) ?? "" })),
    invalid,
    duplicates: [...duplicates],
    comments,
  };
}

/**
 * @param {string} text
 * @param {string} quote
 */
function findClose(text, quote) {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * A value as a `.env` line writes it, so that `parseDotenv` reads back exactly
 * the same: bare when it is plain, in single quotes (literal, and left alone
 * by shells and dotenv's expansion) when it has spaces, `$`, `#` or new
 * lines, in double quotes with escapes only when it holds a single quote or a
 * carriage return.
 * @param {string} value
 */
export function envValueText(value) {
  if (/^[A-Za-z0-9_\-.,/:@%+=~^]*$/.test(value)) return value;
  if (!value.includes("'") && !value.includes("\r")) return `'${value}'`;
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

const REVISION_LINE = /^# runpanel-revision: ("[^"\r\n]*") project=(\S+)[ \t]*$/m;
const RESOLVED_LINE = /^# runpanel-resolved:/m;

/**
 * What `env pull` left in a file for `env push`: the revision of the list it
 * read and whose list it was, or that the values are the resolved ones.
 * @param {string} text
 */
export function envFileMarks(text) {
  const revision = REVISION_LINE.exec(text);
  return { revision: revision ? revision[1] : null, project: revision ? revision[2] : null, resolved: RESOLVED_LINE.test(text) };
}

/**
 * @param {string} text
 * @param {string} revision
 */
export function withRevision(text, revision) {
  return text.replace(REVISION_LINE, (line, _old, project) => `# runpanel-revision: ${revision} project=${project}`);
}

/**
 * A pulled `.env`: a header saying where it came from, then one line per variable.
 * @param {{ key: string, value: string }[]} vars
 * @param {{ project: any, member: Member | null, panelUrl: string, revision: string | null, resolved: boolean, now?: Date }} from
 */
export function envFileText(vars, from) {
  const when = (from.now ?? new Date()).toISOString().slice(0, 16).replace("T", " ");
  const where = `${from.project?.name ?? from.project?.id}${from.member && !from.member.self ? ` su ${from.member.name}` : ""}`;
  const lines = [`# Variabili di «${where}» da ${from.panelUrl}, ${when} UTC (runpanel env pull${from.resolved ? " --resolved" : ""}).`];
  if (from.resolved) {
    lines.push("# runpanel-resolved: i valori come li riceve l'app, riferimenti risolti. runpanel env push non li carica.");
  } else if (from.revision) {
    lines.push("# La riga qui sotto serve a runpanel env push per accorgersi delle modifiche fatte nel frattempo sul pannello.");
    lines.push(`# runpanel-revision: ${from.revision} project=${from.project.id}`);
  }
  lines.push("");
  for (const v of vars) lines.push(`${v.key}=${envValueText(v.value)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The list `env push` sends: the panel's, with the file's values over it and
 * the file's new names after it; with `prune`, without what the file lacks.
 * Names only in the answer, never values.
 * @param {{ key: string, value: string }[]} current
 * @param {{ key: string, value: string }[]} incoming
 * @param {{ prune: boolean }} opts
 */
export function envDiff(current, incoming, { prune }) {
  const now = new Map(current.map((v) => [v.key, v.value]));
  const next = new Map(incoming.map((v) => [v.key, v.value]));
  /** @type {string[]} */ const added = [];
  /** @type {string[]} */ const changed = [];
  /** @type {string[]} */ const removed = [];
  /** @type {string[]} */ const kept = [];
  for (const [key, value] of next) {
    if (!now.has(key)) added.push(key);
    else if (now.get(key) !== value) changed.push(key);
  }
  for (const key of now.keys()) {
    if (next.has(key)) continue;
    if (prune) removed.push(key);
    else kept.push(key);
  }
  const vars = [
    ...current.filter((v) => !prune || next.has(v.key)).map((v) => (next.has(v.key) ? { key: v.key, value: String(next.get(v.key)) } : { key: v.key, value: v.value })),
    ...incoming.filter((v) => !now.has(v.key)).map((v) => ({ key: v.key, value: v.value })),
  ];
  return { vars, added, changed, removed, kept };
}

/**
 * Whether git ignores a file: true, false, or null outside a repository or without git.
 * @param {string} file
 */
function gitIgnores(file) {
  try {
    const result = spawnSync("git", ["check-ignore", "-q", "--", path.basename(file)], {
      cwd: path.dirname(file),
      stdio: "ignore",
      timeout: 5_000,
      windowsHide: true,
    });
    if (result.error) return null;
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    return null;
  } catch {
    return null;
  }
}

/** @param {string} file */
function shown(file) {
  const relative = path.relative(process.cwd(), file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
}

// --- asking ------------------------------------------------------------------------------------

function interactive() {
  return Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY);
}

/**
 * A yes or no, `fallback` on Invio.
 * @param {string} question
 * @param {boolean} fallback
 */
async function confirm(question, fallback) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise((resolve) => rl.question(question, resolve));
    const text = String(answer).trim().toLowerCase();
    if (!text) return fallback;
    return ["s", "si", "sì", "y", "yes"].includes(text);
  } finally {
    rl.close();
  }
}

/**
 * The token, typed or pasted without being shown. Only what a token can hold
 * is kept, so a stray arrow key or a paste with a newline does not end up in it.
 * @param {string} question
 * @returns {Promise<string>}
 */
function promptHidden(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new CliError("Per chiedere il token serve un terminale. In alternativa: echo $TOKEN | runpanel login <indirizzo> --token-stdin", 2);
  }
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const end = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
    };
    /** @param {string} chunk */
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          end();
          resolve(value.replace(/[^A-Za-z0-9_-]/g, ""));
          return;
        }
        if (ch === "\u0003") {
          end();
          reject(new CliError("Annullato.", 130));
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
}

// --- commands -----------------------------------------------------------------------------------

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdLogin(ctx, args) {
  const url = normalizePanelUrl(args[0]);
  const host = new URL(url).hostname;
  if (url.startsWith("http:") && !isPrivateHost(host)) {
    say(yellow("Attenzione: senza HTTPS il token viaggia in chiaro. Usa l'indirizzo https del pannello, se ce l'ha."));
  }

  let token;
  if (ctx.options["token-stdin"]) token = (await readStdin()).trim();
  else {
    say(`Crea un token in ${url}/mcp (Impostazioni › AI e API), uno per computer, e incollalo qui.`);
    token = await promptHidden("Token: ");
  }
  if (!token.startsWith("rpk_")) throw new CliError("Questo non è un token di RunPanel: inizia con rpk_.", 2);

  /** @type {Panel} */
  const panel = { name: "login", url, token, fromEnv: false, entry: null };
  const probe = { ...ctx, panel: () => panel };
  const reply = await call(probe, "GET", "/api/cli", { timeoutMs: 30_000 });
  if (reply.status === 401) {
    const check = await call(probe, "GET", "/api/auth/check", { timeoutMs: 15_000 }).catch(() => null);
    const managedBy = Array.isArray(check?.body?.managedBy) ? check.body.managedBy : [];
    if (check?.body?.role === "node") {
      const where = managedBy.map((/** @type {any} */ m) => `${m.name} (${m.url})`).join(", ");
      throw new CliError(`Questo server è un nodo del cluster: i token valgono sul pannello che lo gestisce${where ? `, ${where}` : ""}. Fai login lì.`);
    }
    throw new CliError("Il pannello non accetta il token: controlla di averlo copiato tutto, che non sia scaduto o revocato, e che l'accesso via token sia acceso (Impostazioni › AI e API).");
  }
  if (reply.status === 404) throw new CliError(`${url} non ha la riga di comando: aggiorna il pannello, o controlla l'indirizzo.`);
  if (reply.status >= 300) throw new CliError(apiErrorText(reply, panel));
  const info = reply.body ?? {};
  const verdict = versionVerdict({ protocol: PROTOCOL, build: BUILD }, info, {});
  if (verdict.error) throw new CliError(verdict.error);

  const config = ctx.config();
  const sameUrl = Object.entries(config.panels).find(([, entry]) => entry.url === url)?.[0];
  const name = typeof ctx.options.name === "string" && ctx.options.name.trim() ? ctx.options.name.trim() : (sameUrl ?? host);
  if (sameUrl && sameUrl !== name) delete config.panels[sameUrl];
  const access = info.token?.access === "read" ? "read" : "full";
  config.panels[name] = {
    url,
    token,
    hint: token.slice(-4),
    account: typeof info.user?.email === "string" ? info.user.email : null,
    access,
    checkedAt: new Date().toISOString(),
    ...(typeof info.build === "string" ? { build: info.build } : {}),
  };
  config.current = name;
  writeConfig(ctx.configFile, config);

  const who = [config.panels[name].account, access === "read" ? "sola lettura" : "controllo completo"].filter(Boolean).join(", ");
  if (ctx.json) printJson({ panel: name, url, account: config.panels[name].account, access, expiresAt: info.token?.expiresAt ?? null });
  say(green(`Token salvato per ${url} (${who}).`));
  if (typeof info.token?.expiresAt === "string") say(`Scade il ${new Date(info.token.expiresAt).toLocaleDateString("it-IT", { day: "numeric", month: "long", year: "numeric" })}.`);
  if (verdict.warn) say(yellow(verdict.warn));
  return 0;
}

/** @param {Ctx} ctx */
async function cmdLogout(ctx) {
  const panel = ctx.panel();
  if (panel.fromEnv) throw new CliError("Il token è in RUNPANEL_TOKEN, non salvato: non c'è niente da togliere da qui. Per revocarlo, usa il pannello.", 2);

  let revoked = null;
  if (!ctx.options["keep-token"]) {
    const reply = await call(ctx, "DELETE", "/api/api-tokens?self=1");
    if (reply.status === 200) revoked = typeof reply.body?.name === "string" ? reply.body.name : "";
    else if (reply.status === 401) revoked = null;
    else throw new CliError(`${apiErrorText(reply, panel)}\nIl token resta salvato: riprova, o usa --keep-token per toglierlo solo da questo computer.`);
  }

  const config = readConfig(ctx.configFile);
  delete config.panels[panel.name];
  if (config.current === panel.name) config.current = Object.keys(config.panels)[0] ?? null;
  writeConfig(ctx.configFile, config);

  if (ctx.json) printJson({ panel: panel.name, revoked: revoked !== null });
  if (ctx.options["keep-token"]) say(`Token tolto da questo computer: sul pannello resta valido finché non lo revochi.`);
  else if (revoked === null) say("Il token non funzionava già più: l'ho tolto da questo computer.");
  else say(green(`Il token${revoked ? ` «${revoked}»` : ""} è revocato: smette di funzionare ovunque.`));
  return 0;
}

/** @param {Ctx} ctx */
async function cmdProjects(ctx) {
  const listing = await listProjects(ctx);
  if (ctx.json) {
    printJson(listing.raw);
    return 0;
  }
  const many = !listing.cluster.solo;
  if (listing.items.length === 0) say("Nessun progetto.");
  else {
    const rows = [["NOME", ...(many ? ["SERVER"] : []), "STATO", "INDIRIZZO", "ULTIMO DEPLOY"]];
    for (const p of listing.items) {
      const address = Array.isArray(p.hosts) && typeof p.hosts[0]?.url === "string" ? p.hosts[0].url : p.port ? `porta ${p.port}` : "—";
      rows.push([String(p.name ?? p.id), ...(many ? [String(p.memberName ?? "—")] : []), projectStatus(p), address, p.last_deploy_at ? ago(p.last_deploy_at) : "mai"]);
    }
    for (const line of table(rows)) out(line);
  }
  if (listing.unreachable.length > 0) say(yellow(`Non rispondono: ${listing.unreachable.join(", ")}.`));
  return 0;
}

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdStatus(ctx, args) {
  if (args.length === 0) return statusOfServers(ctx);
  const { project, member } = await findProject(ctx, args[0]);
  const base = projectPath(project.id);
  const [full, live] = await Promise.all([
    callOk(ctx, "GET", base, { member }),
    call(ctx, "GET", `${base}/status`, { member }).catch(() => null),
  ]);
  if (ctx.json) {
    printJson(full.body);
    return 0;
  }
  const p = full.body ?? {};
  const processInfo = live?.status === 200 ? live.body?.process : null;
  const uptime = uptimeWords(processInfo?.uptime);
  out(`${p.name ?? project.name}${member && !member.self ? ` · ${member.name}` : ""}`);
  out(`  Stato          ${projectStatus(p)}${uptime && p.status === "running" ? ` da ${uptime}` : ""}`);
  const host = Array.isArray(p.hosts) ? p.hosts.find((/** @type {any} */ h) => typeof h?.hostname === "string") : null;
  if (host) out(`  Indirizzo      ${host.hostname}`);
  if (p.ci_wait) out(`  CI             ${p.ci_wait.done ?? 0} controlli su ${p.ci_wait.total ?? "?"} finiti`);
  const last = p.last_deployment;
  if (last) {
    const sha = typeof last.commit_sha === "string" ? ` · ${last.commit_sha.slice(0, 7)}` : "";
    const message = typeof last.commit_message === "string" && last.commit_message ? ` ${last.commit_message.split("\n")[0].slice(0, 60)}` : "";
    out(`  Ultimo deploy  ${(STATUS_WORDS[last.status] ?? last.status ?? "").toLowerCase()}, ${ago(last.finished_at ?? last.started_at)}${sha}${message}`);
    if (last.status === "failed") {
      const why = last.explanation?.title ? `${last.explanation.title} — ${last.explanation.hint ?? ""}`.trimEnd() : (last.error_message ?? "motivo sconosciuto");
      out(red(`  ✗ ${why}`, process.stdout));
    }
  } else out("  Ultimo deploy  mai");
  return 0;
}

/** @param {Ctx} ctx */
async function statusOfServers(ctx) {
  const cluster = await clusterInfo(ctx);
  if (cluster.solo) {
    const { body } = await callOk(ctx, "GET", "/api/server-summary");
    if (ctx.json) {
      printJson(body);
      return 0;
    }
    out(`Questo server${typeof body?.version === "string" ? ` · ${body.version}` : ""}`);
    if (body?.projects) out(`  Progetti   ${body.projects.running} su ${body.projects.total} in esecuzione`);
    if (body?.services) out(`  Database   ${body.services.running} su ${body.services.total} avviati`);
    if (body?.metrics?.disk) out(`  Disco      ${bytesWords(body.metrics.disk.free)} liberi su ${bytesWords(body.metrics.disk.total)}`);
    if (typeof body?.problems === "number" && body.problems > 0) out(yellow(`  Problemi   ${body.problems} (Salute › Diagnostica)`, process.stdout));
    if (body?.update?.behind > 0) out(`  Aggiornamento disponibile: ${body.update.behind} commit`);
    return 0;
  }
  const { body } = await callOk(ctx, "GET", "/api/cluster/servers");
  const server = await serverOption(ctx);
  const servers = (Array.isArray(body?.servers) ? body.servers : []).filter((/** @type {any} */ s) => !server || s.memberId === server.id);
  if (ctx.json) {
    printJson(server ? { servers } : body);
    return 0;
  }
  const rows = [["SERVER", "STATO", "PROGETTI", "AVVISI"]];
  for (const s of servers) {
    const projects = s.summary?.projects ? `${s.summary.projects.running} su ${s.summary.projects.total}` : "—";
    const warnings = Array.isArray(s.warnings) ? s.warnings.map((/** @type {any} */ w) => w.text).join(", ") : "";
    rows.push([`${s.memberName}${s.self ? " (questo)" : ""}`, s.reachable ? "raggiungibile" : "non raggiungibile", projects, warnings || "—"]);
  }
  for (const line of table(rows)) out(line);
  return 0;
}

/**
 * @param {any} answer
 * @param {string} label
 */
function deployStartText(answer, label) {
  if (answer?.status === "queued") return `Deploy di ${label} in coda: parte appena finisce quello in corso.`;
  if (answer?.status === "waiting") return `Deploy di ${label} in attesa della CI: parte quando è verde.`;
  return answer?.mode === "rebuild" ? `Re-build di ${label} avviato.` : `Deploy di ${label} avviato.`;
}

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdDeploy(ctx, args) {
  /** @type {Record<string, unknown>} */
  const request = {};
  if (ctx.options.rebuild) request.mode = "rebuild";
  if (typeof ctx.options.commit === "string") {
    if (!/^[0-9a-f]{7,40}$/i.test(ctx.options.commit)) throw new CliError("--commit vuole lo sha del commit: da 7 a 40 caratteri esadecimali.", 2);
    request.commitSha = ctx.options.commit.toLowerCase();
  }
  if (ctx.options["wait-ci"]) request.waitForCi = true;

  const { project, member } = await findProject(ctx, args[0]);
  const label = projectLabel(project, member);
  const base = projectPath(project.id);

  if (!ctx.options.wait) {
    const reply = await callOk(ctx, "POST", `${base}/deploy`, { body: request, member });
    const server = typeof ctx.options.server === "string" ? ` --server ${ctx.options.server}` : "";
    if (ctx.json) printJson(reply.body);
    else say(`${deployStartText(reply.body, label)} Seguilo con: runpanel logs ${args[0]} --deploy -f${server}`);
    return 0;
  }

  // The stream opens first, so not a line of the deploy is lost: what it says
  // before the request goes out is about deploys that were there already.
  /** @type {any[]} */
  const before = [];
  /** @type {any[]} */
  const meanwhile = [];
  /** @type {any} */
  const run = { onEvent: null };
  let phase = "before";
  const stream = await openEvents(ctx, `${base}/stream`, member, (event) => {
    if (phase === "before") before.push(event);
    else if (run.onEvent) run.onEvent(event);
    else meanwhile.push(event);
  });
  const history = await callOk(ctx, "GET", `${base}/logs`, { member });
  const known = new Set((Array.isArray(history.body) ? history.body : []).map((/** @type {any} */ d) => String(d.id)));
  for (const event of before) if (typeof event?.deploymentId === "string") known.add(event.deploymentId);
  phase = "meanwhile";

  let reply;
  try {
    reply = await callOk(ctx, "POST", `${base}/deploy`, { body: request, member });
  } catch (error) {
    stream?.close();
    throw error;
  }
  const answer = reply.body ?? {};
  say(deployStartText(answer, label));
  const follower = createDeployFollower({ deploymentId: typeof answer.deploymentId === "string" ? answer.deploymentId : null, known });
  // Already said with the start: not again with the first event.
  if (answer.status === "waiting") follower.status("waiting");
  if (!stream) say(dim("Niente collegamento in diretta: leggo il deploy ogni 2 secondi."));

  Object.assign(run, { project, member, follower, known, stream, printed: recentLines(), write: ctx.json ? say : out, backlog: meanwhile });
  const result = await followDeploy(ctx, run);
  return reportDeploy(ctx, result, { project, member, deploymentId: follower.target });
}

/** @param {Options} options */
function linesOption(options) {
  if (options.lines === undefined) return 200;
  const n = Number(options.lines);
  if (!Number.isInteger(n) || n < 1 || n > 5000) throw new CliError("-n vuole un numero di righe tra 1 e 5000.", 2);
  return n;
}

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdLogs(ctx, args) {
  const lines = linesOption(ctx.options);
  const { project, member } = await findProject(ctx, args[0]);
  if (ctx.options.deploy) return deployLog(ctx, project, member, lines);

  const grep = typeof ctx.options.grep === "string" ? ctx.options.grep : null;
  const onlyStderr = Boolean(ctx.options.stderr);
  /** @param {number} count */
  const appPath = (count) => {
    const query = new URLSearchParams({ lines: String(count) });
    if (grep) query.set("q", grep);
    if (onlyStderr) query.set("stream", "stderr");
    return `${projectPath(project.id)}/logs/app?${query}`;
  };
  /** @param {{ stream?: string, text: string, at?: string | null }} entry */
  const show = (entry) => {
    if (ctx.json) out(JSON.stringify(entry));
    else out(entry.stream === "stderr" ? red(entry.text, process.stdout) : entry.text);
  };
  /** @param {{ stream?: string, text: string }} entry */
  const key = (entry) => `${entry.stream ?? "stdout"}\u0000${entry.text}`;
  /** @param {{ stream?: string, text: string }} entry */
  const wanted = (entry) => (!onlyStderr || entry.stream === "stderr") && (!grep || entry.text.toLowerCase().includes(grep.toLowerCase()));

  if (!ctx.options.follow) {
    const { body } = await callOk(ctx, "GET", appPath(lines), { member });
    if (ctx.json) {
      printJson(body);
      return 0;
    }
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    if (entries.length === 0) say("Nessuna riga.");
    for (const entry of entries) show(entry);
    return 0;
  }

  // -f: the stream first, then the saved lines, then what the stream said
  // meanwhile minus what the saved lines already had; again after a drop.
  const printed = recentLines();
  let stopped = false;
  /** @type {() => void} */
  let stopNow = () => {};
  const stop = new Promise((resolve) => {
    stopNow = () => resolve(undefined);
  });
  const interrupt = () => {
    stopped = true;
    stopNow();
  };
  process.once("SIGINT", interrupt);
  let first = true;
  try {
    while (!stopped) {
      /** @type {any[]} */
      const buffered = [];
      let live = false;
      /** @param {any} event */
      const onLive = (event) => {
        if (event?.type === "process:reset") {
          if (!ctx.json) say(dim("— l'app riparte —"));
        } else if (event?.type === "process:log" && typeof event.line === "string") {
          const entry = { stream: event.stream === "stderr" ? "stderr" : "stdout", text: event.line, at: new Date().toISOString() };
          if (!wanted(entry)) return;
          show(entry);
          printed.push(key(entry));
        }
      };
      const stream = await openEvents(ctx, `${projectPath(project.id)}/stream`, member, (event) => (live ? onLive(event) : buffered.push(event)));
      const { body } = await callOk(ctx, "GET", appPath(first ? lines : 200), { member });
      const entries = Array.isArray(body?.entries) ? body.entries : [];
      const saved = unseenLines(printed.all(), entries.map(key));
      for (const entry of entries.slice(entries.length - saved.lines.length)) {
        show(entry);
        printed.push(key(entry));
      }
      const pending = buffered
        .filter((event) => event?.type === "process:log" && typeof event.line === "string")
        .map((event) => ({ stream: event.stream === "stderr" ? "stderr" : "stdout", text: String(event.line), at: new Date().toISOString() }))
        .filter(wanted);
      const fresh = unseenLines(printed.all(), pending.map(key));
      for (const entry of pending.slice(pending.length - fresh.lines.length)) {
        show(entry);
        printed.push(key(entry));
      }
      live = true;
      first = false;

      if (stream) {
        await Promise.race([stream.done, stop]);
        stream.close();
        if (stopped) break;
        say(dim("Il collegamento in diretta si è interrotto: riprovo tra 3 secondi…"));
        await pause(3_000, stop);
      } else {
        // No stream at all: the saved lines, read again every 2 seconds.
        say(dim("Niente collegamento in diretta: rileggo il log ogni 2 secondi."));
        while (!stopped) {
          await pause(POLL_MS, stop);
          if (stopped) break;
          const reread = await callOk(ctx, "GET", appPath(200), { member }).catch(() => null);
          const again = Array.isArray(reread?.body?.entries) ? reread.body.entries : [];
          const unseen = unseenLines(printed.all(), again.map(key));
          for (const entry of again.slice(again.length - unseen.lines.length)) {
            show(entry);
            printed.push(key(entry));
          }
        }
      }
    }
  } finally {
    process.off("SIGINT", interrupt);
  }
  return 0;
}

/**
 * `logs --deploy`: the last deploy's log, and with `-f` the rest of it while it runs.
 * @param {Ctx} ctx
 * @param {any} project
 * @param {Member | null} member
 * @param {number} lines
 */
async function deployLog(ctx, project, member, lines) {
  const base = projectPath(project.id);
  /** @type {any[]} */
  const buffered = [];
  /** @type {any} */
  const run = { onEvent: null };
  const follow = Boolean(ctx.options.follow);
  const stream = follow ? await openEvents(ctx, `${base}/stream`, member, (event) => (run.onEvent ? run.onEvent(event) : buffered.push(event))) : null;

  const { body: full } = await callOk(ctx, "GET", base, { member });
  const last = full?.last_deployment;
  if (!last?.id) {
    stream?.close();
    say(`Nessun deploy ancora per ${projectLabel(project, member)}.`);
    return 0;
  }
  const { body: record } = await callOk(ctx, "GET", `/api/deployments/${encodeURIComponent(last.id)}?tail=${lines}`, { member });
  const settled = record?.status !== "pending" && record?.status !== "building";
  if (ctx.json && (!follow || settled)) {
    stream?.close();
    printJson(record);
    return 0;
  }
  const write = ctx.json ? say : out;
  const printed = recentLines();
  for (const line of logLines(record?.build_log)) {
    write(line);
    printed.push(line);
  }
  if (!follow || settled) {
    stream?.close();
    if (!ctx.json) say(dim(`${STATUS_WORDS[record?.status] ?? record?.status ?? ""}, ${ago(record?.finished_at ?? record?.started_at)}.`));
    return 0;
  }

  // Still running: what the stream replayed or said meanwhile, minus what was printed.
  const follower = createDeployFollower({ deploymentId: last.id });
  const replay = buffered.filter((event) => event?.deploymentId === last.id && event?.type === "deploy:log" && typeof event.line === "string");
  const fresh = unseenLines(printed.all(), replay.map((event) => String(event.line)));
  const others = buffered.filter((event) => !(event?.deploymentId === last.id && event?.type === "deploy:log"));
  const backlog = [...replay.slice(replay.length - fresh.lines.length), ...others];
  Object.assign(run, { project, member, follower, known: new Set(), stream, printed, write, backlog });
  const result = await followDeploy(ctx, run);
  return reportDeploy(ctx, result, { project, member, deploymentId: last.id });
}

const CHANGED_SINCE_PULL = "Le variabili sono cambiate sul pannello dopo il pull: rifai runpanel env pull";

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdEnvPull(ctx, args) {
  const file = path.resolve(args[1] ?? ".env");
  const resolved = Boolean(ctx.options.resolved);
  const { project, member } = await findProject(ctx, args[0]);
  const base = projectPath(project.id);

  let vars;
  let revision = null;
  if (resolved) {
    const { body } = await callOk(ctx, "GET", `${base}/env/effective?reveal=true`, { member });
    const list = Array.isArray(body?.vars) ? body.vars : [];
    const hidden = list.filter((/** @type {any} */ v) => v.value !== null && (!v.revealable || v.value === MASK)).map((/** @type {any} */ v) => v.key);
    const broken = list.filter((/** @type {any} */ v) => v.value === null).map((/** @type {any} */ v) => v.key);
    if (hidden.length > 0 || broken.length > 0) {
      const parts = [hidden.length > 0 ? `non puoi leggere ${hidden.join(", ")}` : "", broken.length > 0 ? `non si risolvono ${broken.join(", ")}` : ""].filter(Boolean);
      throw new CliError(`Nessun file scritto: ${parts.join("; ")}.`);
    }
    vars = list.map((/** @type {any} */ v) => ({ key: String(v.key), value: String(v.value) }));
  } else {
    const reply = await callOk(ctx, "GET", `${base}/env?reveal=true`, { member });
    const list = Array.isArray(reply.body) ? reply.body : [];
    const said = reply.headers.get("x-runpanel-revealed");
    if (said === "0" || (said === null && list.some((/** @type {any} */ v) => v.value === MASK))) {
      throw new CliError("Non puoi leggere i valori di queste variabili: serve il permesso di gestire il progetto. Nessun file scritto.");
    }
    vars = list.map((/** @type {any} */ v) => ({ key: String(v.key), value: String(v.value) }));
    revision = reply.headers.get("etag");
  }

  // A .env written by hand is not replaced without asking; one written by a pull is.
  let existing = null;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== null && existing.trim() && !/^# Variabili di «/m.test(existing) && !ctx.options.yes) {
    if (!interactive()) throw new CliError(`${shown(file)} c'è già e non viene da runpanel: aggiungi --yes per sostituirlo.`, 2);
    if (!(await confirm(`${shown(file)} c'è già: lo sostituisco? [s/N] `, false))) {
      say("Niente scritto.");
      return 1;
    }
  }

  const text = envFileText(vars, { project, member, panelUrl: ctx.panel().url, revision, resolved });
  try {
    writeFileAtomic(file, text, 0o600);
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  } catch (error) {
    throw new CliError(`Non riesco a scrivere ${file}: ${/** @type {Error} */ (error).message}`);
  }
  const ignored = gitIgnores(file);

  if (ctx.json) printJson({ file, count: vars.length, revision, resolved, gitIgnored: ignored });
  else say(green(`Scritte ${vars.length} variabili di ${projectLabel(project, member)} in ${shown(file)}.`));
  if (ignored === false) say(yellow(`Attenzione: git non ignora ${shown(file)}. Aggiungilo a .gitignore prima di un commit.`));
  return 0;
}

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdEnvPush(ctx, args) {
  const file = path.resolve(args[1] ?? ".env");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    throw new CliError(`Non riesco a leggere ${shown(file)}: ${code === "ENOENT" ? "non esiste" : /** @type {Error} */ (error).message}.`);
  }
  const marks = envFileMarks(text);
  if (marks.resolved) {
    throw new CliError(`${shown(file)} ha i valori risolti (env pull --resolved): caricarlo metterebbe valori fissi al posto dei riferimenti. Scarica le variabili con runpanel env pull, senza --resolved.`);
  }
  const parsed = parseDotenv(text);
  if (parsed.invalid.length > 0) {
    throw new CliError(`${shown(file)} ha righe che non riesco a leggere:\n${parsed.invalid.map((item) => `  riga ${item.line}: ${item.reason}`).join("\n")}`);
  }
  if (parsed.duplicates.length > 0) say(yellow(`Più volte nel file, vale l'ultimo valore: ${parsed.duplicates.join(", ")}.`));

  const { project, member } = await findProject(ctx, args[0]);
  const envPath = `${projectPath(project.id)}/env`;
  const current = await callOk(ctx, "GET", `${envPath}?reveal=true`, { member });
  const list = Array.isArray(current.body) ? current.body : [];
  const said = current.headers.get("x-runpanel-revealed");
  if (said === "0" || (said === null && list.some((/** @type {any} */ v) => v.value === MASK))) {
    throw new CliError("Non puoi leggere i valori attuali di queste variabili, e senza non le unisco: serve il permesso di gestire il progetto.");
  }
  const etag = current.headers.get("etag");
  // The revision of the pull, when the file comes from one of this project.
  const pulled = marks.project === project.id ? marks.revision : null;
  if (pulled && etag && pulled !== etag) throw new CliError(CHANGED_SINCE_PULL);

  const diff = envDiff(
    list.map((/** @type {any} */ v) => ({ key: String(v.key), value: String(v.value) })),
    parsed.vars,
    { prune: Boolean(ctx.options.prune) }
  );
  const count = diff.added.length + diff.changed.length + diff.removed.length;
  if (!ctx.json) {
    say(`${projectLabel(project, member)}, da ${shown(file)}:`);
    for (const name of diff.added) say(green(`  + ${name}`));
    for (const name of diff.changed) say(yellow(`  ~ ${name}`));
    for (const name of diff.removed) say(red(`  - ${name}`));
    if (diff.kept.length > 0) say(dim(`  Restano sul pannello, perché il file non le ha: ${diff.kept.length} (con --prune le toglierei).`));
  }
  if (count === 0) {
    if (ctx.json) printJson({ saved: false, added: [], changed: [], removed: [], kept: diff.kept });
    else say("Niente da cambiare: il pannello ha già questi valori.");
    return 0;
  }
  if (ctx.options["dry-run"]) {
    if (ctx.json) printJson({ saved: false, dryRun: true, added: diff.added, changed: diff.changed, removed: diff.removed, kept: diff.kept });
    else say("Prova: niente salvato (--dry-run).");
    return 0;
  }
  if (!ctx.options.yes) {
    if (!interactive()) throw new CliError("Per salvare senza un terminale che chieda conferma serve --yes.", 2);
    if (!(await confirm("Salvo queste modifiche? [s/N] ", false))) {
      say("Niente salvato.");
      return 1;
    }
  }

  const ifMatch = pulled ?? etag;
  const reply = await call(ctx, "PUT", envPath, { member, body: { vars: diff.vars }, headers: ifMatch ? { "if-match": ifMatch } : {} });
  if (reply.status === 412) throw new CliError(CHANGED_SINCE_PULL);
  if (reply.status >= 300) throw new CliError(apiErrorText(reply, ctx.panel()));

  // The file now holds what the panel holds: it takes the new revision, so
  // its next push is not mistaken for a stale one.
  const next = reply.headers.get("etag");
  if (pulled && next) {
    try {
      writeFileAtomic(file, withRevision(text, next), 0o600);
    } catch {
      /* the save happened; the next push from this file will ask for a pull */
    }
  }
  if (ctx.json) printJson({ saved: true, added: diff.added, changed: diff.changed, removed: diff.removed, kept: diff.kept });
  else {
    const parts = [
      diff.added.length > 0 ? `${diff.added.length} ${diff.added.length === 1 ? "aggiunta" : "aggiunte"}` : "",
      diff.changed.length > 0 ? `${diff.changed.length} ${diff.changed.length === 1 ? "cambiata" : "cambiate"}` : "",
      diff.removed.length > 0 ? `${diff.removed.length} ${diff.removed.length === 1 ? "tolta" : "tolte"}` : "",
    ].filter(Boolean);
    say(green(`✓ Salvate: ${parts.join(", ")}. Valgono dal prossimo deploy o riavvio.`));
  }
  return 0;
}

/**
 * The browser, when there is a person in front of the terminal to see it.
 * @param {string} url
 */
function openInBrowser(url) {
  if (!/^https?:\/\//i.test(url) || !process.stdout.isTTY) return;
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* the address is printed anyway */
  }
}

/**
 * @param {Ctx} ctx
 * @param {string[]} args
 */
async function cmdOpen(ctx, args) {
  const { project, member } = await findProject(ctx, args[0]);
  const panelUrl = ctx.panel().url;
  let url;
  if (ctx.options.app) {
    const host = Array.isArray(project.hosts) ? project.hosts.find((/** @type {any} */ h) => typeof h?.url === "string") : null;
    if (host) url = host.url;
    else if (project.port) {
      const machine = member && !member.self && member.url ? member.url : panelUrl;
      url = `http://${new URL(machine).hostname}:${project.port}`;
    } else throw new CliError(`${projectLabel(project, member)} non ha un indirizzo: aggiungilo dalla pagina del progetto.`);
  } else {
    url = `${panelUrl}/projects/${encodeURIComponent(project.id)}${member && !member.self ? `?server=${encodeURIComponent(member.id)}` : ""}`;
  }
  if (ctx.json) printJson({ url });
  else out(url);
  openInBrowser(url);
  return 0;
}

/**
 * @param {string} list the PATH
 * @param {string} dir
 * @param {string} platform
 */
export function pathHas(list, dir, platform) {
  const separator = platform === "win32" ? ";" : ":";
  /** @param {string} p */
  const norm = (p) => {
    const trimmed = p.trim().replace(/[\\/]+$/, "");
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  return list.split(separator).some((entry) => entry && norm(entry) === norm(dir));
}

/**
 * The user's PATH on Windows, in the registry as Windows keeps it: the type
 * of the value kept (an expandable one stays expandable), never `setx`, which
 * cuts it at 1024 characters. The folder goes in an environment variable, not
 * in the command line.
 * @param {string} dir
 */
function addToUserPath(dir) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$dir = $env:RUNPANEL_BIN_DIR",
    "$key = Get-Item -LiteralPath 'HKCU:\\Environment'",
    "$names = $key.GetValueNames()",
    "$old = if ($names -contains 'Path') { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }",
    "$kind = if ($names -contains 'Path') { $key.GetValueKind('Path') } else { 'ExpandString' }",
    "$parts = @($old -split ';' | Where-Object { $_ -ne '' })",
    "if ($parts | Where-Object { $_.TrimEnd('\\') -ieq $dir.TrimEnd('\\') }) { exit 0 }",
    "$new = (@($parts) + $dir) -join ';'",
    "Set-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name 'Path' -Value $new -Type $kind",
    // Tells open programs (Explorer, new terminals) that the environment changed.
    "[Environment]::SetEnvironmentVariable('RUNPANEL_PATH_CHANGED', '1', 'User')",
    "[Environment]::SetEnvironmentVariable('RUNPANEL_PATH_CHANGED', $null, 'User')",
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, RUNPANEL_BIN_DIR: dir },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  return result.status === 0;
}

async function cmdInstall() {
  const source = fileURLToPath(import.meta.url);
  const place = installPaths({ platform: process.platform, env: process.env, home: os.homedir() });
  /** @param {string} p */
  const same = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  try {
    fs.mkdirSync(place.dir, { recursive: true });
    if (same(source) !== same(place.file)) writeFileAtomic(place.file, fs.readFileSync(source, "utf8"), 0o644);
    fs.mkdirSync(place.binDir, { recursive: true });
    writeFileAtomic(place.launcher, launcherText(process.platform, process.execPath, place.file), 0o755);
    if (process.platform !== "win32") fs.chmodSync(place.launcher, 0o755);
  } catch (error) {
    throw new CliError(`Installazione non riuscita: ${/** @type {Error} */ (error).message}`);
  }
  say(green(`✓ runpanel installato: ${place.launcher} (con ${RUNTIME}).`));

  const onPath = pathHas(process.env.PATH ?? process.env.Path ?? "", place.binDir, process.platform);
  if (!onPath) {
    if (process.platform === "win32") {
      if (interactive() && (await confirm(`Aggiungo ${place.binDir} al PATH del tuo utente? [S/n] `, true))) {
        if (addToUserPath(place.binDir)) say("Fatto: apri un nuovo terminale perché lo veda.");
        else say(yellow(`Non ci sono riuscito: aggiungi ${place.binDir} al PATH a mano (Impostazioni › Sistema › Informazioni › Impostazioni di sistema avanzate › Variabili d'ambiente).`));
      } else {
        say(`Per usarlo da ogni cartella aggiungi ${place.binDir} al PATH del tuo utente (Impostazioni › Sistema › Informazioni › Impostazioni di sistema avanzate › Variabili d'ambiente), poi apri un nuovo terminale.`);
      }
    } else {
      say(`${place.binDir} non è nel PATH: aggiungi a ~/.bashrc o ~/.zshrc la riga\n  export PATH="$HOME/.local/bin:$PATH"\npoi apri un nuovo terminale.`);
    }
  }
  say("Poi: runpanel login https://<indirizzo del pannello>");
  return 0;
}

/** @param {Ctx} ctx */
async function cmdUpgrade(ctx) {
  const panel = ctx.panel();
  const target = fileURLToPath(import.meta.url);
  const url = `${panel.url}/cli/runpanel.mjs`;
  if (ctx.verbose) say(dim(`→ GET ${url}`));
  let res;
  try {
    res = await fetch(url, { headers: { "user-agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new CliError(networkText(error, panel.url));
  }
  if (res.status !== 200) throw new CliError(`${panel.url} non dà la riga di comando (HTTP ${res.status}): aggiorna il pannello, o controlla l'indirizzo.`);
  const text = await res.text();
  if (!/^export const PROTOCOL = \d+;/m.test(text) || !text.includes("// runpanel:build")) {
    throw new CliError("Il file scaricato non sembra runpanel: lascio quello di adesso.");
  }

  // Tried before it replaces anything: it must start with this very runtime.
  const temp = path.join(path.dirname(target), `.runpanel-${process.pid}-${randomBytes(4).toString("hex")}.mjs`);
  try {
    fs.writeFileSync(temp, text, { mode: 0o644 });
    const check = spawnSync(process.execPath, [temp, "--check"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    /** @type {any} */
    let info = null;
    try {
      info = JSON.parse(String(check.stdout ?? "").trim());
    } catch {
      info = null;
    }
    if (check.status !== 0 || typeof info?.protocol !== "number") {
      const detail = String(check.stderr ?? "").trim().split("\n").slice(-3).join("\n");
      throw new CliError(`La versione nuova non parte con ${RUNTIME}: tengo quella di adesso.${detail ? `\n${detail}` : ""}`);
    }
    if (info.build === BUILD) {
      say("runpanel è già alla versione del pannello.");
      return 0;
    }
    fs.renameSync(temp, target);
    say(green(`✓ runpanel aggiornato: build ${BUILD.slice(0, 12)} → ${String(info.build).slice(0, 12)}.`));
    return 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`Aggiornamento non riuscito: ${/** @type {Error} */ (error).message}`);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** @type {Record<string, (ctx: Ctx, args: string[]) => Promise<number>>} */
const RUN = {
  login: cmdLogin,
  logout: cmdLogout,
  projects: cmdProjects,
  status: cmdStatus,
  deploy: cmdDeploy,
  logs: cmdLogs,
  "env pull": cmdEnvPull,
  "env push": cmdEnvPush,
  open: cmdOpen,
  install: cmdInstall,
  upgrade: cmdUpgrade,
};

/** Commands that need no panel, or ask it themselves. */
const OFFLINE = new Set(["login", "install", "upgrade"]);

// --- the entry ----------------------------------------------------------------------------------

/**
 * Node 18 calls `fetch` experimental and says so on every run, in the middle
 * of the output: the one warning kept quiet.
 */
let warningQuieted = false;
function quietFetchWarning() {
  if (warningQuieted) return;
  warningQuieted = true;
  const emit = process.emitWarning;
  /** @type {any} */ (process).emitWarning = (/** @type {any} */ warning, /** @type {any[]} */ ...rest) => {
    const text = typeof warning === "string" ? warning : String(warning?.message ?? "");
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if ((type === "ExperimentalWarning" || warning?.name === "ExperimentalWarning") && /fetch/i.test(text)) return;
    return /** @type {any} */ (emit).call(process, warning, ...rest);
  };
}

/**
 * @param {Parsed} parsed
 * @returns {Ctx}
 */
function createContext(parsed) {
  const configFile = configPath({ platform: process.platform, env: process.env, home: os.homedir() });
  /** @type {Config | null} */
  let config = null;
  /** @type {Panel | null} */
  let panel = null;
  /** @type {Ctx} */
  const ctx = {
    ...parsed,
    verbose: Boolean(parsed.options.verbose),
    json: Boolean(parsed.options.json),
    configFile,
    config: () => (config ??= readConfig(configFile)),
    panel: () => (panel ??= selectPanel(ctx.config, process.env, typeof parsed.options.panel === "string" ? parsed.options.panel : null)),
    cache: {},
  };
  return ctx;
}

/**
 * Run one command line and give its exit code.
 * @param {string[]} argv
 */
export async function main(argv) {
  quietFetchWarning();
  try {
    const parsed = parseCommandLine(argv);
    if (parsed.command === "check") {
      out(JSON.stringify({ protocol: PROTOCOL, build: BUILD, runtime: RUNTIME }));
      return 0;
    }
    if (parsed.command === "version") {
      out(`runpanel build ${BUILD}, protocollo ${PROTOCOL} (${RUNTIME})`);
      return 0;
    }
    if (parsed.command === "help") {
      out(HELP);
      return 0;
    }
    const ctx = createContext(parsed);
    if (ctx.verbose && !OFFLINE.has(parsed.command)) {
      const panel = ctx.panel();
      say(dim(`pannello ${panel.url}${panel.fromEnv ? " (RUNPANEL_URL)" : ` («${panel.name}»)`}, token ${maskToken(panel.token)}`));
    }
    if (!OFFLINE.has(parsed.command)) await checkVersion(ctx);
    return await RUN[parsed.command](ctx, parsed.args);
  } catch (error) {
    if (error instanceof CliError) {
      say(red(`✗ ${error.message}`));
      return error.exitCode;
    }
    say(red(`✗ Errore inatteso: ${error instanceof Error ? error.message : String(error)}`));
    if (process.argv.includes("--verbose") && error instanceof Error && error.stack) say(dim(error.stack));
    return 1;
  }
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const run = fs.realpathSync(entry);
    return process.platform === "win32" ? self.toLowerCase() === run.toLowerCase() : self === run;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
      // A socket kept alive must not hold the prompt back once everything is said.
      setTimeout(() => process.exit(code), 1_500).unref();
    },
    (error) => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exit(1);
    }
  );
}
