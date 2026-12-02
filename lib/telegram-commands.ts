/**
 * The Telegram bot's rules, apart from Telegram and the store: what a message
 * asks, where the bot may answer, which project a name means, and the words of
 * its answers — in the HTML Telegram parses, escaped here.
 *
 * The bot itself is `services/telegram-bot/`. Everything it decides is here,
 * so `telegram-bot-unit` reads it without a server.
 *
 * Zero imports.
 */

// --- Where Telegram is --------------------------------------------------------------------

export const TELEGRAM_API = "https://api.telegram.org";

/**
 * The test suite's stand-in for Telegram (tests/telegram-fake.mjs), and
 * nothing else's. Whoever answers there reads the bot's token and decides
 * who is talking to it, so the override is fenced like the GitHub one
 * (`lib/github-oauth.ts`): a production build ignores it unless
 * `RUNPANEL_ALLOW_TEST_OVERRIDES=1` says so too, and only this machine's
 * loopback is accepted. Not documented: an operator has no reason to set it.
 */
export const TEST_TELEGRAM_API_ENV = "RUNPANEL_TELEGRAM_API";
/** With the stand-in, the bot listens even in a server whose timers are off: the suite's servers. */
export const TEST_TELEGRAM_POLL_ENV = "RUNPANEL_TELEGRAM_POLL";

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function telegramApiBase(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env[TEST_TELEGRAM_API_ENV]?.trim();
  if (!raw) return TELEGRAM_API;
  if (env.NODE_ENV === "production" && env.RUNPANEL_ALLOW_TEST_OVERRIDES !== "1") return TELEGRAM_API;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return TELEGRAM_API;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopback(url.hostname)) return TELEGRAM_API;
  return url.origin;
}

export function telegramPollForced(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[TEST_TELEGRAM_POLL_ENV] === "1" && telegramApiBase(env) !== TELEGRAM_API;
}

// --- The channel that listens -------------------------------------------------------------

/**
 * Whether a channel's bot answers commands and buttons: a Telegram channel,
 * on, with its token readable and «Comandi e bottoni» switched on
 * (`config.commands`). One per server: the routes refuse a second.
 */
export function commandsOn(channel: {
  kind: string;
  enabled: boolean;
  secretsReadable: boolean;
  secrets: Record<string, unknown>;
  config: Record<string, unknown>;
}): boolean {
  return (
    channel.kind === "telegram" &&
    channel.enabled &&
    channel.secretsReadable &&
    typeof channel.secrets.botToken === "string" &&
    channel.secrets.botToken.length > 0 &&
    channel.config.commands === true
  );
}

/** What the bot answers when it is asked to listen where another program already does: a 409 from Telegram. */
export const BOT_CONFLICT =
  "Questo bot riceve già i comandi altrove: spegnili lì o usa un bot diverso per questo server.";
export const BOT_UNAUTHORIZED = "Telegram ha rifiutato il token del bot: ricontrollalo con @BotFather e salvalo di nuovo.";

// --- What a message asks ------------------------------------------------------------------

export const BOT_COMMANDS = ["start", "stato", "log", "deploy", "riavvia", "scollega", "aiuto"] as const;
export type BotCommand = (typeof BOT_COMMANDS)[number];

/** What people type, and the English forms someone used to other bots tries first. */
const ALIASES: Record<string, BotCommand> = {
  start: "start",
  stato: "stato",
  status: "stato",
  log: "log",
  logs: "log",
  deploy: "deploy",
  riavvia: "riavvia",
  restart: "riavvia",
  scollega: "scollega",
  unlink: "scollega",
  aiuto: "aiuto",
  help: "aiuto",
};

export interface ParsedCommand {
  /** `null` for a command the bot does not know. */
  name: BotCommand | null;
  /** The word as typed, lower case, without the slash. */
  word: string;
  /** What follows it, trimmed. */
  args: string;
}

/**
 * A command, also as `/cmd@nomebot`, which is how a group addresses one bot
 * among several. Null for a message that is not a command, or one addressed
 * to another bot.
 */
export function parseCommand(text: unknown, botUsername: string | null): ParsedCommand | null {
  if (typeof text !== "string") return null;
  const match = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  if (match[2] && (!botUsername || match[2].toLowerCase() !== botUsername.replace(/^@/, "").toLowerCase())) return null;
  const word = match[1].toLowerCase();
  return { name: ALIASES[word] ?? null, word, args: (match[3] ?? "").trim() };
}

/**
 * Where the bot answers. Only in a private chat: the answers are the state of
 * someone's projects and their apps' logs, which everyone in a group would
 * read. A group gets «Scrivimi in privato».
 */
export function isPrivateChat(chat: { type?: unknown } | null | undefined): boolean {
  return chat?.type === "private";
}

/** The code of `t.me/<bot>?start=<code>`: Telegram allows these characters, 64 at most. */
export const LINK_CODE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

// --- Which project ---------------------------------------------------------------------

export interface NamedProject {
  id: string;
  name: string;
  slug: string;
}

export type Resolution =
  | { kind: "found"; project: NamedProject }
  | { kind: "none" }
  | { kind: "many"; projects: NamedProject[] };

/** How many projects the bot offers as buttons when a name matches several. */
export const MAX_CHOICES = 8;

function fold(value: string): string {
  return value.trim().toLowerCase().replace(/^["'«“]+|["'»”]+$/g, "").trim();
}

/**
 * The project a name means, among those this person can see.
 *
 * The exact id, slug or name first; then a slug or name that starts with what
 * was typed; then one that contains it. One match is the project; several are
 * offered as buttons, in the order of the list; none is «Progetto non
 * trovato» — the same answer a project they cannot see gets, as in the panel.
 */
export function resolveProject(query: string, projects: readonly NamedProject[]): Resolution {
  const wanted = fold(query);
  if (!wanted) return { kind: "none" };
  const pick = (found: NamedProject[]): Resolution | null => {
    if (found.length === 1) return { kind: "found", project: found[0] };
    if (found.length > 1) return { kind: "many", projects: found.slice(0, MAX_CHOICES) };
    return null;
  };
  const exact =
    pick(projects.filter((p) => p.id === query.trim())) ??
    pick(projects.filter((p) => p.slug.toLowerCase() === wanted)) ??
    pick(projects.filter((p) => p.name.toLowerCase() === wanted));
  if (exact) return exact;
  return (
    pick(projects.filter((p) => p.slug.toLowerCase().startsWith(wanted) || p.name.toLowerCase().startsWith(wanted))) ??
    pick(projects.filter((p) => p.slug.toLowerCase().includes(wanted) || p.name.toLowerCase().includes(wanted))) ?? { kind: "none" }
  );
}

// --- Words --------------------------------------------------------------------------------

/** The three characters Telegram's HTML parser cares about, as `services/notify/messages.ts` escapes them. */
export function escapeTelegram(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const UNKNOWN_PERSON = "Non ti conosco. Collega il tuo account da RunPanel, in Account › Telegram.";
export const PRIVATE_ONLY = "Scrivimi in privato: la risposta la leggerebbero tutti.";
export const DISABLED_ACCOUNT = "Il tuo account del pannello è disattivato: non posso fare niente per te.";
export const NOT_FOUND = "Progetto non trovato.";
export const NOT_ALLOWED = "Non hai il permesso.";
export const LINK_EXPIRED = "Questo link non vale più: creane uno nuovo da RunPanel, in Account › Telegram. Vale 10 minuti.";

export const HELP = [
  "<b>Cosa posso fare</b>",
  "/stato — i tuoi progetti: attivi, fermi e in errore",
  "/log <i>progetto</i> — le ultime 20 righe del log dell'app",
  "/deploy <i>progetto</i> — un deploy, dopo una conferma",
  "/riavvia <i>progetto</i> — un riavvio, dopo una conferma",
  "/scollega — dimentica questo account Telegram",
  "",
  "Faccio solo quello che puoi fare nel pannello, e solo qui in privato.",
].join("\n");

/** What a command needs typed after it. */
export function missingProject(command: "log" | "deploy" | "riavvia"): string {
  return `Scrivi anche il nome del progetto, per esempio /${command} shop.`;
}

/** The answer to a button that no longer works: the command that does the same, when there is one. */
export function expiredButton(kind: string, slug: string | null): string {
  if (slug && kind === "restart") return `Questo bottone è scaduto: scrivi /riavvia ${slug}.`;
  if (slug && kind === "deploy") return `Questo bottone è scaduto: scrivi /deploy ${slug}.`;
  return "Questo bottone è scaduto: scegli la versione dal pannello.";
}

export interface StatusFacts {
  running: number;
  stopped: number;
  failing: number;
  deploying: number;
  /** The names of the projects in error, all of them: ten are listed. */
  failingNames: string[];
  /** Only for whoever holds `monitor`. */
  host?: { cpu: number; memoryUsed: number; memoryTotal: number; diskFree: number; diskTotal: number } | null;
}

function gigabytes(bytes: number): string {
  const value = bytes / 1024 ** 3;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(".", ",")} GB`;
}

/** `/stato`: the projects this person sees, by state, the ones in error by name, and the server for `monitor`. */
export function statusText(facts: StatusFacts): string {
  const total = facts.running + facts.stopped + facts.failing + facts.deploying;
  if (total === 0) return "Non vedi ancora nessun progetto su questo server.";
  const counts = [
    `${facts.running} ${facts.running === 1 ? "attivo" : "attivi"}`,
    `${facts.stopped} ${facts.stopped === 1 ? "fermo" : "fermi"}`,
    `${facts.failing} in errore`,
    ...(facts.deploying > 0 ? [`${facts.deploying} in deploy`] : []),
  ];
  const lines = [`<b>Progetti</b>: ${counts.join(" · ")}`];
  if (facts.failingNames.length > 0) {
    const shown = facts.failingNames.slice(0, 10).map(escapeTelegram);
    const more = facts.failingNames.length - shown.length;
    lines.push(`In errore: ${shown.join(", ")}${more > 0 ? ` e altri ${more}` : ""}`);
  }
  if (facts.host) {
    const h = facts.host;
    lines.push(
      `<b>Server</b>: CPU ${Math.round(h.cpu)}% · memoria ${gigabytes(h.memoryUsed)} su ${gigabytes(h.memoryTotal)} · disco ${gigabytes(h.diskFree)} liberi su ${gigabytes(h.diskTotal)}`
    );
  }
  return lines.join("\n");
}

/** What `/log` sends at most: Telegram's limit is 4096, with room for the heading and the note. */
export const LOG_MAX_CHARS = 3500;
export const LOG_LINES = 20;

/**
 * `/log`: the lines as they are — already without the project's values —
 * newest kept when they do not all fit, in a block Telegram shows as written.
 */
export function logText(name: string, lines: readonly string[]): string {
  if (lines.length === 0) return `Il log di <b>${escapeTelegram(name)}</b> è vuoto: l'app non ha ancora scritto niente.`;
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = escapeTelegram(lines[i].replace(/\u001b\[[0-9;]*m/g, ""));
    const cost = line.length + 1;
    if (size + cost > LOG_MAX_CHARS) {
      // One line longer than everything: its end, which is where an error says what it is.
      if (kept.length === 0) kept.unshift(`…${line.slice(-(LOG_MAX_CHARS - 2))}`);
      break;
    }
    kept.unshift(line);
    size += cost;
  }
  return [
    `<b>Log di ${escapeTelegram(name)}</b> · ultime ${kept.length} righe`,
    `<pre>${kept.join("\n")}</pre>`,
    "Ho nascosto i valori delle variabili del progetto; quello che l'app stampa in altro modo resta.",
  ].join("\n");
}
