/**
 * Acting from a notification without opening the panel: which buttons an
 * event gets, what each needs, the tokens they carry and the words around
 * them.
 *
 * The decision is made once, here, from the event's own fields, for every
 * way a notification leaves: a push on a device (services/notify/push.ts) and
 * a Telegram message (services/telegram-bot/). Who may press a button is
 * decided where it is known — for a push, the account the device belongs to;
 * in a chat, whoever presses, when they press — always with the panel's own
 * permissions (`lib/authz.ts`): a button never lets anyone do what the panel
 * would not.
 *
 * Zero imports: the unit suites load it directly.
 */

/** What a row of `notify_actions` does (migration 061). */
export const ACTION_KINDS = ["restart", "rollback", "deploy", "ci-deploy", "link"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export function isActionKind(value: unknown): value is ActionKind {
  return ACTION_KINDS.includes(value as ActionKind);
}

/** A button as an event offers it, before it is anyone's. */
export interface ActionButton {
  kind: "restart" | "rollback" | "ci-deploy" | "open";
  projectId: string;
  /** The deploy it is about: the one that failed, or the push the CI held back. */
  deploymentId?: string;
  /** For a rollback: the last commit that worked, which the deploy goes back to. */
  commitSha?: string;
}

/**
 * The permission on the project a button needs (`PROJECT_ACTIONS` in
 * lib/authz.ts). A rollback is a deploy of an older commit, and «Deploy
 * comunque» a deploy over a red CI: both are deploys.
 */
export const BUTTON_NEEDS = {
  restart: "control",
  rollback: "deploy",
  "ci-deploy": "deploy",
  open: "view",
} as const satisfies Record<ActionButton["kind"], "control" | "deploy" | "view">;

/** The facts of a deploy that `actionsFor` reads, beside the event's own. */
interface DeployFacts {
  ok?: unknown;
  ci?: unknown;
  deploymentId?: unknown;
  previousGood?: unknown;
  restored?: unknown;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The buttons of one event, in the order they are shown, «Apri» last.
 *
 *  - an app that fell, stopped answering, or runs out of CPU or memory:
 *    «Riavvia», the first thing anyone tries;
 *  - a deploy that failed: «Rollback» to the last commit that worked —
 *    not when the previous version is already back online by itself, nor
 *    without a commit that worked before (`previousGood`, set only for a
 *    project from GitHub);
 *  - a push the CI held back: «Deploy comunque», which goes through the
 *    same check as the button on the Deploy tab;
 *  - a cron gone quiet, an app that did not wake, an app's error new or
 *    come back: only «Apri», since the fix is not one press away.
 *
 * Nothing for an all-clear, for an event that names no project, or for one
 * about the server itself.
 */
export function actionsFor(event: { key: string } & Record<string, unknown>): ActionButton[] {
  const projectId = text(event.projectId);
  if (!projectId) return [];
  const open: ActionButton = { kind: "open", projectId };
  const restart: ActionButton = { kind: "restart", projectId };

  switch (event.key) {
    case "project.crashed":
      return [restart, open];
    case "uptime.down":
      return event.up === false ? [restart, open] : [];
    case "metrics.high":
      return event.up === false && event.scope === "project" ? [restart, open] : [];
    case "deploy.finished": {
      const facts = event as DeployFacts;
      if (facts.ok === true) return [];
      const deploymentId = text(facts.deploymentId);
      if (facts.ci && typeof facts.ci === "object") {
        return deploymentId ? [{ kind: "ci-deploy", projectId, deploymentId }, open] : [open];
      }
      const previous = facts.previousGood as { sha?: unknown } | null | undefined;
      const sha = previous && typeof previous === "object" ? text(previous.sha) : null;
      if (sha && facts.restored !== true) {
        return [{ kind: "rollback", projectId, commitSha: sha, ...(deploymentId ? { deploymentId } : {}) }, open];
      }
      return [open];
    }
    case "heartbeat.down":
    case "project.wake_failed":
      return event.up === false ? [open] : [];
    // An app's error is fixed in its code: «Apri» shows it.
    case "error.new":
    case "error.regressed":
      return [open];
    default:
      return [];
  }
}

// --- Tokens --------------------------------------------------------------------

/** The random half: 12 bytes, base64url. */
export const ACTION_ID_LENGTH = 16;
/** The signed half: HMAC-SHA256 cut to 16 bytes, base64url. */
export const ACTION_MAC_LENGTH = 22;

const TOKEN = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})$/;

/** `<id>.<mac>`: what a push carries and what Telegram hands back. */
export function actionToken(id: string, mac: string): string {
  return `${id}.${mac}`;
}

export function parseActionToken(raw: unknown): { id: string; mac: string } | null {
  if (typeof raw !== "string") return null;
  const match = TOKEN.exec(raw);
  return match ? { id: match[1], mac: match[2] } : null;
}

/** Telegram refuses a button whose `callback_data` is longer than this, in bytes. */
export const CALLBACK_DATA_MAX_BYTES = 64;

/**
 * What a Telegram button sends back when pressed.
 *
 *   a:<token>          do it (or, for a button that asks, ask first)
 *   n:<token>          «Annulla» on a confirmation
 *   c:<cmd>:<project>  a project picked from a list the bot offered, for
 *                      a command typed with a name that matched several:
 *                      the same as typing it again with the right name, so
 *                      it needs no signature — the permissions apply when
 *                      it runs
 *
 * Telegram warns that a client can send any `callback_data` it likes, which
 * is why everything that acts is signed and single use.
 */
export type CallbackData =
  | { verb: "a" | "n"; token: string; id: string }
  | { verb: "c"; command: PickCommand; projectId: string };

export type PickCommand = "log" | "deploy" | "riavvia";
const PICK_CODES: Record<string, PickCommand> = { l: "log", d: "deploy", r: "riavvia" };
const PICK_LETTERS: Record<PickCommand, string> = { log: "l", deploy: "d", riavvia: "r" };

export function callbackData(verb: "a" | "n", token: string): string {
  return `${verb}:${token}`;
}

export function pickData(command: PickCommand, projectId: string): string {
  return `c:${PICK_LETTERS[command]}:${projectId}`;
}

export function parseCallbackData(raw: unknown): CallbackData | null {
  if (typeof raw !== "string" || byteLength(raw) > CALLBACK_DATA_MAX_BYTES) return null;
  const act = /^([an]):(.+)$/.exec(raw);
  if (act) {
    const token = parseActionToken(act[2]);
    return token ? { verb: act[1] as "a" | "n", token: act[2], id: token.id } : null;
  }
  const pick = /^c:([ldr]):([A-Za-z0-9_-]{1,40})$/.exec(raw);
  if (pick) return { verb: "c", command: PICK_CODES[pick[1]], projectId: pick[2] };
  return null;
}

/** UTF-8 bytes, which is how Telegram counts. */
export function byteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** How long a button works. */
export const ALERT_ACTION_TTL_MS = 60 * 60_000;
/** A «Sì / Annulla» question: answered now, or asked again. */
export const CONFIRM_ACTION_TTL_MS = 2 * 60_000;
/** A link to Telegram, from the page to the bot's Avvia. */
export const LINK_CODE_TTL_MS = 10 * 60_000;

export type ActionState = "open" | "used" | "expired";

export function actionState(row: { used_at: string | null; expires_at: string }, now: number): ActionState {
  if (row.used_at) return "used";
  return Date.parse(row.expires_at) > now ? "open" : "expired";
}

/** How many actions a person may take from notifications in a window, push and Telegram together. */
export const ACTION_RATE = { max: 10, windowMs: 10 * 60_000 } as const;

// --- On a device -------------------------------------------------------------------

/** Chrome shows two buttons on a notification; Safari and Firefox none, and the tap opens the page. */
export const PUSH_ACTIONS_MAX = 2;

/**
 * A button of a push as the service worker gets it (lib/pwa/service-worker.ts):
 * «Riavvia» calls the panel by itself, with the token and the device's
 * session; the others open a page — the project, or the project with the
 * confirmation already open, which is where a rollback is decided.
 */
export interface PushAction {
  action: ActionButton["kind"];
  title: string;
  token?: string;
  url?: string;
}

/**
 * The buttons a push gets: only for a notification sent as it is — one that
 * joins several has none — those the account may use, two at most.
 */
export function pushButtons(buttons: readonly ActionButton[], opts: { single: boolean; may: (button: ActionButton) => boolean }): ActionButton[] {
  if (!opts.single) return [];
  return buttons.filter((button) => opts.may(button)).slice(0, PUSH_ACTIONS_MAX);
}

/** What the service worker is told about one button; `token` for those that act. */
export function pushAction(button: ActionButton, token: string | null): PushAction | null {
  const page = `/projects/${encodeURIComponent(button.projectId)}`;
  switch (button.kind) {
    case "open":
      return { action: "open", title: "Apri", url: page };
    case "restart":
      return token ? { action: "restart", title: "Riavvia", token } : null;
    case "rollback":
      return token ? { action: "rollback", title: "Rollback", url: `${page}?action=${encodeURIComponent(token)}` } : null;
    case "ci-deploy":
      return token ? { action: "ci-deploy", title: "Deploy comunque", url: `${page}?action=${encodeURIComponent(token)}` } : null;
  }
}

// --- Words ----------------------------------------------------------------------

/** A commit as a person reads it: seven characters. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** A button under a Telegram alert. «Apri» is a link, and only with the panel's public address. */
export function telegramLabel(button: ActionButton): string {
  switch (button.kind) {
    case "restart":
      return "🔄 Riavvia";
    case "rollback":
      return button.commitSha ? `⏪ Torna a ${shortSha(button.commitSha)}` : "⏪ Torna indietro";
    case "ci-deploy":
      return "🚀 Deploy comunque";
    case "open":
      return "Apri";
  }
}

/** The «Sì» of a question, which says what it does. */
export const CONFIRM_LABELS: Record<"rollback" | "ci-deploy" | "deploy" | "restart", string> = {
  rollback: "Sì, torna indietro",
  "ci-deploy": "Sì, fai il deploy",
  deploy: "Sì, fai il deploy",
  restart: "Sì, riavvia",
};

/** How a restart asked from a notification is going, as the notification that replaces it says. */
export function restartOutcome(name: string, state: "running" | "done" | "failed"): string {
  if (state === "running") return `Riavvio di ${name} in corso…`;
  if (state === "done") return `${name} riavviato`;
  return "Riavvio non riuscito: apri il pannello";
}

/**
 * The question before a rollback or a deploy over a red CI, on the project's
 * page or in a chat. A rollback is a new deploy of the old commit, which holds
 * the project there: both are said, since neither is obvious.
 */
export function confirmQuestion(kind: "rollback" | "ci-deploy" | "deploy" | "restart", facts: { name: string; sha?: string | null; subject?: string | null }): string {
  const commit = facts.sha ? shortSha(facts.sha) : null;
  const subject = facts.subject ? ` («${facts.subject}»)` : "";
  switch (kind) {
    case "rollback":
      return commit
        ? `Tornare a ${commit}${subject}? Il progetto resta su quel commit finché non scegli di nuovo di seguire il branch. Il ritorno è un deploy nuovo di quel commit: dura quanto un deploy.`
        : `Tornare alla versione precedente di ${facts.name}?`;
    case "ci-deploy":
      return `Fare il deploy di ${commit ?? "questo commit"}${subject} anche se la CI non è passata?`;
    case "deploy":
      return `Fare il deploy di ${facts.name}?`;
    case "restart":
      return `Riavviare ${facts.name}?`;
  }
}
