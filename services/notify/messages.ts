/**
 * Everything the panel can announce, and the words for it.
 *
 * One file, and with no imports at all, for the reason
 * `services/autostart/render.ts` gives about itself: the unit suite loads it
 * directly with Node's strip-only TypeScript loader, which resolves neither the
 * `@/` alias nor an extensionless relative path. Everything here is a pure
 * function of its argument.
 *
 * It is also one file because the two halves are inseparable in practice. The
 * catalogue below decides what to say; the escaping above decides whether it
 * arrives at all — none of the text in a notification is written by the panel,
 * and a single unescaped `<` in a commit subject does not degrade the
 * formatting, it makes Telegram reject the whole message.
 *
 * How the escaping is enforced, and why it is a type rather than a convention:
 * the previous version relied on whoever added a catalogue entry remembering to
 * wrap values in `code()` or `bold()`, and twice they did not — a backup policy
 * name and a version string went out raw. `Html` is a branded string that only
 * the helpers above the divider produce, and `html` is a tagged template that
 * *refuses* a plain `string` rather than escaping it. Forgetting is now a
 * compile error instead of a message Telegram silently rejects.
 *
 * The rule that keeps that guarantee total: every cast to `Html` lives above
 * the catalogue divider. Below it there are none.
 */

export type NotifyLevel = "ok" | "warn" | "danger" | "info";

/**
 * A string that is already safe to hand to Telegram's HTML parser.
 *
 * Erased entirely at build time — it is a type alias and a few `as` casts, no
 * runtime construct — which is what keeps this file loadable by Node's
 * strip-only loader.
 */
export type Html = string & { readonly __html: "notify" };

export interface NotifyMessage {
  /**
   * The line the phone shows in the notification list.
   *
   * Plain text, not `Html`: `render()` escapes it. The two fields carry
   * different kinds of string and the types now say so, which is the bug that
   * used to be invisible.
   */
  title: string;
  /** Telegram-flavoured HTML, already escaped. */
  body: Html;
  level: NotifyLevel;
}

/** Cast, not escaped: an emoji contains none of the three characters that matter. */
const ICONS: Record<NotifyLevel, Html> = {
  ok: "✅" as Html,
  warn: "⚠️" as Html,
  danger: "🔴" as Html,
  info: "ℹ️" as Html,
};

/**
 * The three characters Telegram's HTML parser cares about.
 *
 * Not a general HTML escape: `'` and `"` are left alone on purpose, because
 * Telegram does not need them escaped and turning every apostrophe in an
 * Italian sentence into `&#39;` is how a message ends up unreadable. That
 * exception is also why `link()` exists rather than an attribute being built by
 * hand — inside an attribute an unescaped `"` is not cosmetic.
 */
export function escapeHtml(value: string): Html {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;") as Html;
}

/**
 * Assemble markup from pieces that are already safe.
 *
 * The tag deliberately does not escape. It refuses: a plain `string` in an
 * interpolation is a type error, so the author has to reach for `escapeHtml`,
 * `code`, `bold` or `link` and decide what the value actually is. A tag that
 * escaped silently would be just as safe and would teach nobody, and it could
 * not tell an already-built `<code>…</code>` from text that happens to contain
 * angle brackets.
 *
 * Numbers pass through because a number cannot carry markup. `null` and
 * `undefined` render as nothing, which is what the old bare template literals
 * should have done — they printed the string "null".
 */
export function html(
  parts: TemplateStringsArray,
  ...values: (Html | number | null | undefined)[]
): Html {
  let out = parts[0];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    out += value === null || value === undefined ? "" : String(value);
    out += parts[i + 1];
  }
  return out as Html;
}

/** Monospace, for a sha, a slug or a path. */
export function code(value: string): Html {
  return `<code>${escapeHtml(value)}</code>` as Html;
}

export function bold(value: string): Html {
  return `<b>${escapeHtml(value)}</b>` as Html;
}

/**
 * A link, checked against a shape instead of escaped.
 *
 * Its own function because `escapeHtml` leaves `"` alone by design — correct
 * inside text, fatal inside an attribute. The URL it is given comes from
 * `panel_public_url`, which the operator writes and which is validated only as
 * a parseable http(s) URL: `new URL('https://a.com"onmouseover=x').origin`
 * keeps the quote, verified against Node rather than assumed.
 *
 * A URL that fails the shape renders as monospace text rather than vanishing,
 * because a footer that quietly disappears is a bug nobody reports.
 */
export function link(url: string, label: string): Html {
  if (!/^https?:\/\/[^\s"'<>\\`]+$/.test(url)) return code(url);
  return `<a href="${url}">${escapeHtml(label)}</a>` as Html;
}

/**
 * Telegram rejects a message over 4096 characters outright, so a long stack
 * trace would lose the whole notification rather than its tail.
 */
export const MAX_MESSAGE_LENGTH = 4096;

/**
 * Cut to length without cutting through anything.
 *
 * A naive slice at 4096 lands wherever it lands, and three of those landings
 * produce a message Telegram refuses with `can't parse entities` — half an
 * entity (`&am`), half a tag (`<cod`), or a `<code>` whose closer fell off the
 * end. The whole notification is lost, which is the opposite of what truncating
 * was for.
 */
export function clamp(text: Html, limit = MAX_MESSAGE_LENGTH): Html {
  if (text.length <= limit) return text;

  const suffix = "\n…";
  let budget = limit - suffix.length;

  // The closers are a handful of characters and the budget drops by their
  // length each pass, so this settles on the first or second try.
  for (let attempt = 0; attempt < 3; attempt++) {
    const cut = safeCut(text, budget);
    const closers = closeOpenTags(cut);
    if (cut.length + closers.length + suffix.length <= limit) {
      return `${cut}${closers}${suffix}` as Html;
    }
    budget -= closers.length;
  }

  // Unreachable in practice. Kept because "unreachable" and "emits markup
  // Telegram rejects" is a bad pair of things to be wrong about at once, and
  // dropping the formatting is always a valid answer.
  return `${safeCut(text, budget).replace(/<\/?(?:b|code|a)\b[^>]*>/g, "")}${suffix}` as Html;
}

/** A slice that never lands inside a surrogate pair, a tag, or an entity. */
function safeCut(text: string, budget: number): string {
  let cut = text.slice(0, Math.max(0, budget));

  // Half a surrogate pair is not a character, and commit subjects in this
  // repository are full of emoji.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);

  const openAngle = cut.lastIndexOf("<");
  if (openAngle > cut.lastIndexOf(">")) cut = cut.slice(0, openAngle);

  // Bounded by length: a bare `&` in prose is ordinary, and cutting the message
  // back to the last one of those would throw away most of it.
  const amp = cut.lastIndexOf("&");
  if (amp > cut.lastIndexOf(";") && cut.length - amp <= 12) cut = cut.slice(0, amp);

  return cut;
}

/** The closers for whatever this fragment left open, innermost first. */
function closeOpenTags(fragment: string): string {
  const open: string[] = [];
  for (const match of fragment.matchAll(/<(\/?)(b|code|a)\b[^>]*>/g)) {
    const closing = match[1];
    const tag = match[2];
    if (closing) {
      const at = open.lastIndexOf(tag);
      if (at !== -1) open.splice(at, 1);
    } else {
      open.push(tag);
    }
  }
  return open
    .reverse()
    .map((tag) => `</${tag}>`)
    .join("");
}

/**
 * An error as one readable line.
 *
 * Build output arrives with newlines, ANSI colour and a stack; on a phone the
 * useful part is the first line and nothing else fits anyway.
 *
 * Returns plain text, not `Html`, deliberately: it is a text transform, and its
 * result still has to be escaped by whoever uses it.
 */
export function firstLine(text: string, limit = 300): string {
  // ESC, `[`, parameters, `m` — an ANSI colour sequence, which build output
  // is full of. Written as an escape rather than as the byte itself: a literal
  // control character in a source file is invisible in every diff.
  const clean = text.replace(/\u001b\[[0-9;]*m/g, "").trim();
  const line = clean.split("\n").find((candidate) => candidate.trim().length > 0) ?? "";
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/**
 * "1 m 12 s", for a duration nobody wants in milliseconds.
 *
 * Branded rather than escaped, like `bytes` and `plural` below: it takes a
 * number and provably emits digits, spaces and a unit. Escaping it would put an
 * `escapeHtml` on every `line("Durata", …)` for nothing.
 */
export function duration(ms: number | null): Html | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s` as Html;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} m ${seconds % 60} s` as Html;
}

export function bytes(value: number | null): Html | null {
  if (value === null || !Number.isFinite(value)) return null;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}` as Html;
}

/**
 * "40 min", "2 h", "3 g 4 h": how long an outage lasted, where `duration`'s
 * seconds would be noise. Digits and units only, like `duration`.
 */
export function spanWords(ms: number | null): Html | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "meno di un minuto" as Html;
  if (minutes < 60) return `${minutes} min` as Html;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return (minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`) as Html;
  const days = Math.floor(hours / 24);
  return (hours % 24 ? `${days} g ${hours % 24} h` : `${days} g`) as Html;
}

/**
 * Assemble the final text.
 *
 * The title is repeated as the first line rather than relying on Telegram to
 * show one: a notification preview is the first line of the body, so a message
 * that opened with a detail would preview as that detail.
 */
export function render(message: NotifyMessage, footer?: Html): string {
  const head = html`${ICONS[message.level]} ${bold(message.title)}`;
  // Trimming whitespace cannot unbalance markup.
  const body = message.body.trim() as Html;
  const parts: Html[] = [head, body].filter((part) => part.length > 0);
  if (footer) parts.push(footer);
  return clamp(parts.join("\n\n") as Html);
}

const LEVEL_RANK: Record<NotifyLevel, number> = { info: 0, ok: 1, warn: 2, danger: 3 };

/**
 * Several messages joined into one, for a channel that received them close
 * together (see `lib/notify-throttle.ts`).
 *
 * Titles only. The details are in the panel's notification centre, and a
 * digest that repeated every body would be the flood it exists to prevent. It
 * takes the colour of the worst thing in it, so twenty "service stopped" and
 * one "Docker is back" still reads as trouble.
 */
export function digest(items: readonly Pick<NotifyMessage, "level" | "title">[], dropped = 0): NotifyMessage {
  const level = items.reduce<NotifyLevel>((worst, item) => (LEVEL_RANK[item.level] > LEVEL_RANK[worst] ? item.level : worst), "info");
  const lines: Html[] = items.map((item) => html`${ICONS[item.level]} ${bold(item.title)}`);
  if (dropped > 0) lines.push(html`…e ${dropped === 1 ? html`un altro` : html`altri ${dropped}`}.`);
  lines.push(html`I dettagli sono nel centro notifiche del pannello.`);
  return {
    level,
    title: `${items.length + dropped} avvisi da RunPanel`,
    body: lines.join("\n") as Html,
  };
}

/**
 * The same event, said again after a quiet period during which it kept
 * happening: how many times, so a project that fell once and one that has
 * fallen every minute since do not read the same.
 */
export function withRepeats(message: NotifyMessage, repeats: number, key?: string): NotifyMessage {
  if (repeats <= 0) return message;
  // New errors of one project share a pause: what was held back is other errors, not this one again.
  const note =
    key === "error.new"
      ? repeats === 1
        ? html`E un altro errore nuovo dall'avviso precedente.`
        : html`E altri ${repeats} errori nuovi dall'avviso precedente.`
      : repeats === 1
        ? html`Dall'avviso precedente era successo un'altra volta.`
        : html`Dall'avviso precedente era successo altre ${repeats} volte.`;
  return { ...message, body: (message.body ? `${message.body}\n${note}` : note) as Html };
}

// --- The catalogue ---------------------------------------------------------

export type DeployTrigger = "manual" | "webhook" | "poll";

export type NotifyEvent =
  | {
      key: "project.crashed";
      slug: string;
      /** What the panel believed before it looked. */
      runtime: string;
      /** Which project, for the buttons of a notification (lib/notify-actions.ts). */
      projectId?: string;
    }
  | { key: "service.crashed"; name: string; container: string }
  /**
   * A scheduled restart that ran, or tried to. Skips are not announced. `id` is
   * the project's or the service's, which is how the notification centre knows
   * who may see it: names are not unique.
   */
  | { key: "restart.scheduled"; kind: "project" | "service"; name: string; outcome: string; ok: boolean; id?: string }
  /** `up` is the direction: false when it went away, true when it came back. */
  | { key: "docker.down"; up: boolean; detail?: string }
  /**
   * Space running out. One event and one switch for every flavour of it, so a
   * panel whose operator enabled "disk" gets all of them — new keys would start
   * switched off on every panel that ever saved its selection.
   */
  | {
      key: "disk.low";
      /** true once the reading is back to `ok`. */
      up: boolean;
      freeBytes: number;
      totalBytes: number;
      path: string;
      /** How bad it is now. Absent on older callers, which only knew "low". */
      level?: DiskLevel;
      /** What it was before, so a step down from critical reads as one. */
      from?: DiskLevel;
      /** The panel's data, Docker's images and volumes, or both on one disk. */
      scope?: "data" | "docker" | "both";
      /** Set when it is the files, not the bytes, that ran out. */
      inodes?: { free: number; total: number } | null;
      /** What the trash takes (lib/trash.ts): room that comes back as soon as it is emptied. */
      trashBytes?: number | null;
    }
  /** A scheduled backup that will most likely not have room when it runs. */
  | {
      key: "disk.low";
      up: boolean;
      backup: { policy: string; needBytes: number; lastArchiveBytes: number; nextRunAt: string | null };
      freeBytes: number;
      totalBytes: number;
      path: string;
    }
  | {
      key: "deploy.finished";
      slug: string;
      ok: boolean;
      trigger: DeployTrigger;
      commitSha: string | null;
      commitMessage: string | null;
      durationMs: number | null;
      error: string | null;
      /**
       * Set when the push was not deployed at all because of its CI
       * (services/ci-gate.ts): red, not finished in time, or not readable
       * with the token. `ok` is false. The first red check's page, when
       * GitHub gave one.
       */
      ci?: { outcome: "failed" | "timeout" | "unreadable"; failed: string[]; link?: string | null };
      /** The project and its deploy, for the buttons of a notification (lib/notify-actions.ts). */
      projectId?: string;
      deploymentId?: string;
      /**
       * For a failure of a project from GitHub: the last commit that worked
       * before it, which «Rollback» deploys again. Null when there is none.
       */
      previousGood?: { sha: string; message: string | null } | null;
      /** The previous version came back online by itself, or never left: nothing to roll back. */
      restored?: boolean;
    }
  | {
      key: "backup.finished";
      policy: string | null;
      status: string;
      ok: number;
      failed: number;
      skipped: number;
      bytes: number;
      durationMs: number | null;
      error: string | null;
      /**
       * The archive's copies, one per destination of the policy. A copy that
       * did not arrive turns a clean night into a warning: the backup exists,
       * in one place fewer than asked. Absent from a run that failed.
       */
      copies?: { total: number; saved: number; failed: { name: string; error: string }[] };
    }
  | {
      key: "panel.update";
      behind: number;
      from: string | null;
      to: string | null;
      branch: string | null;
    }
  | { key: "panel.restarted"; version: string; sha: string | null; afterUpdate: boolean }
  /**
   * CPU or memory at 90% or more for five minutes, and back under 80% for five
   * more — `RESOURCE_ALERT_RULE` in lib/metrics-math.ts. `up` is the way back.
   */
  | {
      key: "metrics.high";
      up: boolean;
      scope: "host" | "project";
      /** The project; null for the server itself. */
      name: string | null;
      metric: "cpu" | "memory";
      /** The reading that decided it, in percent. */
      percent: number;
      /** The highest reading while it lasted. */
      peak: number;
      /** How long it stayed high; set on the way back. */
      durationMs: number | null;
      /** For a project: which one, so the notification centre shows it to who can see that project. */
      projectId?: string;
    }
  /** An app that stopped answering its uptime check, and later answered again. */
  | {
      key: "uptime.down";
      up: boolean;
      name: string;
      /** Why the checks failed, already in words — see `causeLabel` in lib/uptime-math.ts. */
      cause: string | null;
      /** What was asked: `GET /health · porta 3000`. */
      target: string | null;
      /** How long it did not answer; set on the way back. */
      durationMs: number | null;
      /** Which project, for the notification centre: names are not unique. */
      projectId?: string;
    }
  /**
   * A scheduled task that failed, and later the first run that worked again —
   * `afterRun` in lib/tasks-rules.ts decides which runs are worth saying. `up`
   * is the way back.
   */
  | {
      key: "task.failed";
      up: boolean;
      /** The project's name, and the task's. */
      project: string;
      task: string;
      /** How the run ended, in words: "uscita con codice 1", "fermata dopo 15 minuti…". */
      outcome: string;
      exitCode: number | null;
      /** The last line it printed, which is usually the error. */
      detail: string | null;
      /** Runs in a row that failed: this one included, or on the way back how many there were. */
      failures: number;
      durationMs: number | null;
      /** For the notification centre, which shows it to whoever can see this project. */
      projectId: string;
      taskId: string;
    }
  /**
   * A cron that did not make itself heard in time, a run that started and
   * never ended, a failure it reported, a scheduled task that did not start
   * — and later the first ping that worked again. One «giù» per outage
   * (`lib/heartbeat-rules.ts`). `up` is the way back.
   */
  | {
      key: "heartbeat.down";
      up: boolean;
      /** The check's name, or the task's. */
      name: string;
      /** A task's project, by name. */
      project?: string | null;
      cause: "missing" | "stuck" | "failed" | "skipped" | null;
      /** When the ping was expected and how late it may be, already in words: "03:00", "15 min". */
      expected?: string | null;
      grace?: string | null;
      exitCode?: number | null;
      /** Why a task did not start, in the scheduler's own words. */
      reason?: string | null;
      lastPingAt: string | null;
      /** How long it was down, on the way back. */
      durationMs: number | null;
      /** For the notification centre: a check of a project, or a task, is shown to whoever can see the project. */
      projectId?: string;
      checkId?: string;
      taskId?: string;
    }
  /**
   * An app that sleeps (lib/sleep.ts) that a request could not wake, once a
   * series, and the first wake that worked after it. `up` is the way back.
   */
  | {
      key: "project.wake_failed";
      up: boolean;
      /** The project's name. */
      name: string;
      /** Why, in the panel's words — never what a command printed. Null on the way back. */
      error: string | null;
      /** Wakes that failed in a row: this one, or on the way back how many there were. */
      failures: number;
      /** When the next request may try again. */
      nextTryAt: string | null;
      /** For the notification centre, which shows it to whoever can see this project. */
      projectId: string;
    }
  /**
   * A project moving to another server of the cluster (lib/project-move.ts):
   * there, with how long the site was in maintenance; a record to change by
   * hand; undone, back where it was; or stopped halfway, waiting for a
   * person. Servers and names only, never a value.
   */
  | {
      key: "project.moved";
      outcome: "done" | "dns" | "aborted" | "paused";
      /** The project's name. */
      name: string;
      /** The server it leaves and the one it goes to, by name. */
      from: string;
      to: string;
      /** How long the site was in maintenance, for `done`. */
      downtimeMs: number | null;
      /** The records to change by hand, for `dns`; to put back, for an undoing past the switch. */
      records: string[];
      /** Why it stopped or was undone, in the panel's words. */
      error: string | null;
      /** For the notification centre, which shows it to whoever can see this project. */
      projectId: string;
    }
  /**
   * A check of the security of the server (lib/host-security.ts) that turned
   * red: once a day per check at most. The panel's own words only, never what
   * a command printed.
   */
  | {
      key: "security.issue";
      /** Which check, one of `SECURITY_CHECKS`. */
      check: string;
      /** The item's title: «Porta 5432 aperta a tutti». */
      title: string;
      /** The verdicts, a sentence each, five at most. */
      items: string[];
    }
  /**
   * Something in the trash (lib/trash.ts) that goes for good tomorrow, said
   * once; or, with `error`, a purge that did not finish, said the first time.
   */
  | {
      key: "trash.expiring";
      kind: "project" | "service";
      /** What it was called. */
      name: string;
      /** When the sweep deletes it. */
      purgeAfter: string;
      /** Why the purge did not finish, in the panel's words; null for «domani». */
      error: string | null;
      /** For the notification centre, which shows it to whoever can see it. */
      projectId?: string;
      serviceId?: string;
    }
  /**
   * An app's error the panel had not seen (`error.new`), or one marked
   * resolved that came back (`error.regressed`) — see lib/error-rules.ts.
   * What the app sent, already cleaned before it was written
   * (lib/error-scrub.ts): never a value of the project's variables.
   */
  | {
      key: "error.new" | "error.regressed";
      /** The project's name. */
      project: string;
      /** «TypeError: Cannot read…» */
      title: string;
      /** «checkout() · src/cart.ts», or null. */
      culprit: string | null;
      environment: string;
      /** The commit, or the deploy of a ZIP; null when the app did not say. */
      release: string | null;
      level: string;
      /** For the notification centre, which shows it to whoever can see this project. */
      projectId: string;
      issueId: string;
      /** Where in the project the link opens: `?tab=errors&issue=…`. */
      projectPage: string;
    }
  /**
   * A copy of production's data into an environment's database (services/
   * data-copy) that did not work, or one a token started that did. Names and
   * counts only, never a value.
   */
  | {
      key: "data-copy.finished";
      /** The environment's name. */
      name: string;
      environment: "staging" | "preview";
      ok: boolean;
      /** The databases, by name; empty for a copy a restart cut short. */
      source: string;
      target: string;
      /** «12.400 email sostituite, 380 righe rimosse.» */
      outcome: string | null;
      error: string | null;
      /** The environment, for the notification centre. */
      projectId: string;
    };

/**
 * Whether a finished deploy is news.
 *
 * A deploy from a webhook or from the periodic check happened while nobody was
 * watching — that is the entire point of automating it — so its outcome is
 * something to be told. One launched by hand from the panel is already on
 * screen, with its log streaming, and announcing it would be the panel telling
 * you what you are looking at. Unless it failed: a failure is worth having on
 * your phone even if you started it, because you have probably closed the tab.
 */
export function shouldAnnounceDeploy(trigger: DeployTrigger, ok: boolean, waitedForCi = false): boolean {
  // «Deploy quando la CI è verde»: asked by hand, started minutes later by
  // the panel, while whoever asked was doing something else.
  return trigger !== "manual" || !ok || waitedForCi;
}

/**
 * Ten percent free, with a two-point gap before it counts as recovered.
 *
 * The gap is the whole design. Without it a disk hovering at exactly the
 * threshold — which is precisely what a disk that is filling up does — crosses
 * back and forth on every tick and sends a warning and an all-clear,
 * alternating, forever.
 */
export const DISK_LOW_RATIO = 0.10;
export const DISK_RECOVERED_RATIO = 0.12;

export type DiskLevel = "ok" | "low" | "critical";

const GIB = 1024 ** 3;

/**
 * The backup reserve: below it a backup refuses to start. Mirrors
 * `FREE_SPACE_RESERVE` in services/backup/paths.ts, which this module cannot
 * import — the unit suite loads it on its own.
 */
export const BACKUP_RESERVE_BYTES = 2 * GIB;

/**
 * Two levels, each in bytes, in percent and in inodes, whichever trips first.
 *
 * A percentage alone was the old rule, and it is wrong at both ends: 10% of a
 * 45 GB disk is 4.5 GB, and 10% of a 2 TB one is 200 GB of warnings nobody
 * needs. The absolute floors are what actually breaks: under the reserve a
 * backup refuses to start; a little above it a build pulling a base image, or a
 * snapshot of a paused volume, is what fills the rest. And a disk can run out
 * of inodes with gigabytes free — every write fails just the same.
 *
 *  - `low`: under 10%, under 4 GB, or under 5% of inodes. Things still work;
 *    the next large build or backup may not.
 *  - `critical`: under 3%, under the 2 GB reserve, or under 2% of inodes.
 *    Backups are refused, image builds fail, and a database that cannot write
 *    its log stops or, worse, keeps going with a torn file.
 *
 * Every threshold has a gap before it counts as recovered, for the reason
 * `DISK_RECOVERED_RATIO` documents: a disk sitting on a line would otherwise
 * alternate warning and all-clear on every tick.
 */
export function diskLevel(
  reading: { free: number; total: number; inodesFree?: number; inodesTotal?: number },
  previous: DiskLevel | undefined
): DiskLevel {
  const { free, total } = reading;
  if (total <= 0) return "ok";
  const ratio = free / total;
  const inodes =
    reading.inodesTotal && reading.inodesTotal > 0 && reading.inodesFree !== undefined
      ? reading.inodesFree / reading.inodesTotal
      : 1;

  const wasCritical = previous === "critical";
  const wasLow = previous === "low" || wasCritical;

  const critical =
    ratio < (wasCritical ? 0.04 : 0.03) ||
    free < (wasCritical ? 2.5 * GIB : BACKUP_RESERVE_BYTES) ||
    inodes < (wasCritical ? 0.03 : 0.02);
  if (critical) return "critical";

  const low =
    ratio < (wasLow ? DISK_RECOVERED_RATIO : DISK_LOW_RATIO) ||
    free < (wasLow ? 5 * GIB : 4 * GIB) ||
    inodes < (wasLow ? 0.06 : 0.05);
  return low ? "low" : "ok";
}

/**
 * What a backup needs free to run, estimated from the last archive it made:
 * every artefact is staged before the archive is written beside it, so the
 * peak is about twice the archive, and the reserve comes on top.
 */
export function backupNeedBytes(lastArchiveBytes: number): number {
  return BACKUP_RESERVE_BYTES + 2 * lastArchiveBytes;
}

/** With the same kind of gap: 10% more room than needed before it counts as fitting again. */
export function backupWontFit(free: number, lastArchiveBytes: number, warned: boolean): boolean {
  const need = backupNeedBytes(lastArchiveBytes);
  return free < (warned ? need * 1.1 : need);
}

const TRIGGERS: Record<DeployTrigger, Html> = {
  manual: html`manuale`,
  webhook: html`webhook`,
  poll: html`controllo periodico`,
};

const CI_OUTCOMES: Record<"failed" | "timeout" | "unreadable", Html> = {
  failed: html`non è passata`,
  timeout: html`non ha finito in tempo`,
  unreadable: html`il token GitHub non la legge`,
};

/** "1 saltato", "2 saltati" — one artefact is not "1 saltati". */
function plural(count: number, one: string, many: string): Html {
  return html`${count} ${escapeHtml(count === 1 ? one : many)}`;
}

/**
 * A `label: value` line, skipped entirely when there is no value.
 *
 * Takes `Html` and not `string`, which is the change that closes the hole: a
 * caller holding a raw value cannot reach this function without saying what to
 * do about it. For a plain value that just needs escaping there is `textLine`.
 */
function line(label: string, value: Html | null | undefined): Html | null {
  return value ? html`${escapeHtml(label)}: ${value}` : null;
}

/** The same, for a value that is plain text and should be escaped as such. */
function textLine(label: string, value: string | null | undefined): Html | null {
  return value ? line(label, escapeHtml(value)) : null;
}

function join(parts: (Html | null)[]): Html {
  return parts.filter((part): part is Html => Boolean(part)).join("\n") as Html;
}

/** Several already-safe fragments on one line. */
function inline(parts: Html[], separator = ", "): Html {
  return parts.join(separator) as Html;
}

/**
 * A move to another server, in the words of lib/project-move.ts — repeated
 * here, which has no imports; `project-move-unit` holds those.
 */
function movedMessage(event: Extract<NotifyEvent, { key: "project.moved" }>): NotifyMessage {
  const records = event.records.slice(0, 6).map((record) => escapeHtml(record));
  switch (event.outcome) {
    case "done": {
      const minutes = event.downtimeMs !== null && event.downtimeMs > 0 ? Math.max(1, Math.round(event.downtimeMs / 60_000)) : null;
      return {
        level: "ok",
        title: minutes === null ? `${event.name} è su «${event.to}»` : `${event.name} è su «${event.to}»: ${minutes === 1 ? "1 minuto" : `${minutes} minuti`} di manutenzione`,
        body: join([
          html`${bold(event.name)} è passato da ${bold(event.from)} a ${bold(event.to)}, con lo stesso identificativo e gli stessi permessi.`,
          line("Manutenzione", duration(event.downtimeMs)),
          html`La copia su ${bold(event.from)} resta nel suo cestino per 7 giorni.`,
        ]),
      };
    }
    case "dns":
      return {
        level: "warn",
        title: `Serve il DNS — ${event.name}`,
        body: join([
          html`${bold(event.name)} è pronto su ${bold(event.to)}: manca solo il DNS.`,
          ...records,
          html`Quando hai fatto, premi «Ho cambiato il DNS» nella pagina del progetto: il controllo se ne accorge anche da solo.`,
        ]),
      };
    case "aborted":
      return {
        level: "warn",
        title: `Trasloco annullato: ${event.name} è tornato su «${event.from}»`,
        body: join([
          textLine("Motivo", event.error),
          ...records,
          html`${bold(event.name)} gira di nuovo su ${bold(event.from)}, com'era prima del trasloco.`,
        ]),
      };
    case "paused":
      return {
        level: "danger",
        title: `Trasloco interrotto: riprendi o annulla — ${event.name}`,
        body: join([
          html`Il trasloco di ${bold(event.name)} da ${bold(event.from)} a ${bold(event.to)} si è fermato a metà.`,
          textLine("Motivo", event.error),
          html`Dalla pagina del progetto puoi riprenderlo o annullarlo. Se il sito è in manutenzione e nessuno decide entro 10 minuti, torna indietro da solo.`,
        ]),
      };
  }
}

export function describe(event: NotifyEvent): NotifyMessage {
  switch (event.key) {
    case "project.crashed":
      return {
        level: "danger",
        title: "Progetto fermo",
        body: join([
          html`${bold(event.slug)} non è più in esecuzione, e non è stato il pannello a fermarlo.`,
          line("Runtime", code(event.runtime)),
          html`Il pannello non lo riavvia da solo: l'ho scritto nello stato, decidi tu.`,
        ]),
      };

    case "service.crashed":
      return {
        level: "danger",
        title: "Database fermo",
        body: join([
          html`${bold(event.name)} non è più in esecuzione, e non è stato il pannello a fermarlo.`,
          line("Container", code(event.container)),
          html`Un progetto collegato a questo database probabilmente non riesce più a connettersi.`,
        ]),
      };

    case "restart.scheduled":
      return {
        level: event.ok ? "info" : "danger",
        title: event.ok ? "Riavvio programmato eseguito" : "Riavvio programmato fallito",
        body: join([
          html`${bold(event.name)} (${escapeHtml(event.kind === "project" ? "progetto" : "database")}): ${escapeHtml(event.outcome)}.`,
          event.ok ? null : html`Il pannello non riprova da solo: guarda lo stato e decidi tu.`,
        ]),
      };

    case "docker.down":
      return event.up
        ? {
            level: "ok",
            title: "Docker risponde di nuovo",
            body: html`Il daemon è tornato raggiungibile. I container che avevano una restart policy dovrebbero essere già tornati su.`,
          }
        : {
            level: "danger",
            title: "Docker non risponde",
            body: join([
              html`Il daemon è irraggiungibile: niente container, niente provisioning di database, niente dump nei backup.`,
              line("Dettaglio", event.detail ? code(firstLine(event.detail, 200)) : null),
            ]),
          };

    case "disk.low": {
      const free = bytes(event.freeBytes);
      const total = bytes(event.totalBytes);
      const percent =
        event.totalBytes > 0 ? Math.round((event.freeBytes / event.totalBytes) * 100) : 0;

      // --- a scheduled backup that will not fit ---------------------------------
      if ("backup" in event) {
        const when = event.backup.nextRunAt ? new Date(event.backup.nextRunAt) : null;
        return event.up
          ? {
              level: "ok",
              title: "Di nuovo spazio per il backup",
              body: html`«${escapeHtml(event.backup.policy)}» ha di nuovo lo spazio che gli serve: ${free} liberi.`,
            }
          : {
              level: "warn",
              title: "Il prossimo backup rischia di non avere spazio",
              body: join([
                html`«${bold(event.backup.policy)}»${
                  when && Number.isFinite(when.getTime())
                    ? html` parte il ${escapeHtml(when.toLocaleString("it-IT"))}`
                    : null
                }: servono circa ${bold(String(bytes(event.backup.needBytes)))}, liberi ${free}.`,
                html`L'ultimo archivio pesava ${bytes(event.backup.lastArchiveBytes)}; ogni elemento viene preparato su disco prima di finire nell'archivio, e sotto i 2 GB di riserva il backup non parte.`,
                line("Cartella", code(event.path)),
                html`Libera spazio (Storage → Pulisci ora), escludi dal backup le cartelle che non servono, o sposta i backup su S3.`,
              ]),
            };
      }

      const level = event.level ?? (event.up ? "ok" : "low");
      const where =
        event.scope === "docker"
          ? html`Disco di Docker (immagini, volumi, cache delle build): ${code(event.path)}`
          : event.scope === "both"
            ? html`Disco dei dati del pannello e di Docker: ${code(event.path)}`
            : line("Cartella", code(event.path));
      const inodes = event.inodes
        ? html`Sono finiti soprattutto gli inode, cioè i file: ${escapeHtml(event.inodes.free.toLocaleString("it-IT"))} liberi su ${escapeHtml(event.inodes.total.toLocaleString("it-IT"))}. Ogni scrittura fallisce anche con dei GB liberi.`
        : null;
      const trash =
        event.trashBytes && event.trashBytes > 0
          ? html`Il cestino ne occupa ${bold(String(bytes(event.trashBytes)))}: svuotalo, o elimina per sempre quello che non ti serve, e lo spazio torna subito.`
          : null;

      if (level === "ok") {
        return {
          level: "ok",
          title: "Spazio su disco rientrato",
          body: join([html`Di nuovo ${free} liberi su ${total} (${percent}%).`, where]),
        };
      }

      if (level === "critical") {
        return {
          level: "danger",
          title: "Disco quasi pieno: dati a rischio",
          body: join([
            html`Restano ${bold(String(free))} su ${total} — il ${percent}%.`,
            where,
            inodes,
            html`I backup non partono più, le build delle immagini falliscono, e un database che non riesce a scrivere si ferma o lascia file a metà. Libera spazio adesso: Storage → Pulisci ora, o i log e gli archivi vecchi.`,
            trash,
          ]),
        };
      }

      return {
        level: "warn",
        title:
          event.from === "critical"
            ? "Spazio su disco sopra la soglia critica, ma ancora basso"
            : "Spazio su disco quasi finito",
        body: join([
          html`Restano ${bold(String(free))} su ${total} — il ${percent}%.`,
          where,
          inodes,
          html`Sotto i 2 GB i backup vengono rifiutati; già adesso una build che scarica un'immagine, o la copia di un volume grande, può riempire il resto.`,
          trash,
        ]),
      };
    }

    case "deploy.finished": {
      const commit = event.commitSha ? event.commitSha.slice(0, 7) : null;
      const subject = event.commitMessage ? firstLine(event.commitMessage, 120) : null;
      const details = join([
        line(
          "Commit",
          commit === null
            ? null
            : subject
              ? html`${code(commit)} ${escapeHtml(subject)}`
              : code(commit)
        ),
        line("Trigger", TRIGGERS[event.trigger]),
        line("Durata", duration(event.durationMs)),
      ]);

      // Not a deploy that failed: one that never started, because the CI
      // said no or did not say. The app online is the one it was.
      if (event.ci) {
        const failed = event.ci.failed.slice(0, 10);
        return {
          level: "warn",
          title: `Deploy non eseguito — ${event.slug}`,
          body: join([
            details,
            line("CI", CI_OUTCOMES[event.ci.outcome]),
            failed.length > 0 ? line("Controlli falliti", escapeHtml(failed.join(", "))) : null,
            event.ci.link ? link(event.ci.link, "Vedi su GitHub") : null,
            html`L'app online non è cambiata.`,
          ]),
        };
      }

      return event.ok
        ? {
            level: "ok",
            title: `Deploy riuscito — ${event.slug}`,
            body: join([details, html`L'app risponde: health check superato.`]),
          }
        : {
            level: "danger",
            title: `Deploy fallito — ${event.slug}`,
            body: join([
              details,
              line("Errore", event.error ? code(firstLine(event.error)) : null),
            ]),
          };
    }

    case "backup.finished": {
      const copies = event.copies && event.copies.total > 1 ? event.copies : null;
      const lostCopies = event.copies?.failed ?? [];
      const details = join([
        textLine("Pianificazione", event.policy),
        line(
          "Artefatti",
          inline([
            plural(event.ok, "riuscito", "riusciti"),
            plural(event.failed, "fallito", "falliti"),
            plural(event.skipped, "saltato", "saltati"),
          ])
        ),
        line("Dimensione", bytes(event.bytes)),
        line("Durata", duration(event.durationMs)),
        copies ? line("Copie", html`${copies.saved} su ${copies.total}`) : null,
      ]);

      // Each copy that did not arrive, with the first line of why: the
      // destination's name and its error both come from outside, so escaped.
      const missing =
        lostCopies.length > 0
          ? join([
              ...lostCopies.map((copy) => html`${bold(copy.name)}: ${code(firstLine(copy.error, 200))}`),
              html`L'archivio è al sicuro nelle altre destinazioni. Dalla pagina del backup puoi riprovare la copia quando la destinazione torna raggiungibile.`,
            ])
          : null;

      if (event.status === "success") {
        if (missing) {
          return {
            level: "warn",
            title:
              lostCopies.length === 1
                ? "Backup completato, ma una copia non è stata salvata"
                : `Backup completato, ma ${lostCopies.length} copie non sono state salvate`,
            body: join([details, missing]),
          };
        }
        return { level: "ok", title: "Backup completato", body: details };
      }

      if (event.status === "partial") {
        return {
          level: "warn",
          title: "Backup completato solo in parte",
          body: join([
            details,
            html`L'archivio esiste ma non contiene tutto: controlla quali artefatti mancano prima di contarci.`,
            missing,
          ]),
        };
      }

      return {
        level: "danger",
        title: "Backup fallito",
        body: join([details, line("Errore", event.error ? code(firstLine(event.error)) : null)]),
      };
    }

    case "panel.update":
      return {
        level: "info",
        title: "Aggiornamento di RunPanel disponibile",
        body: join([
          html`${event.behind === 1 ? html`1 commit nuovo` : html`${event.behind} commit nuovi`}${event.branch ? html` su ${code(event.branch)}` : null}.`,
          line(
            "Da / a",
            event.from && event.to
              ? html`${code(event.from.slice(0, 7))} → ${code(event.to.slice(0, 7))}`
              : null
          ),
          html`Si applica dal pannello, dalla pagina Aggiornamenti.`,
        ]),
      };

    case "panel.restarted":
      return {
        level: event.afterUpdate ? "ok" : "info",
        title: event.afterUpdate ? "RunPanel aggiornato ed è tornato su" : "RunPanel è ripartito",
        body: join([
          line("Versione", html`v${escapeHtml(event.version)}`),
          line("Commit", event.sha ? code(event.sha.slice(0, 7)) : null),
          event.afterUpdate
            ? null
            : html`Se non l'hai riavviato tu, è caduto e il supervisore l'ha rimesso su.`,
        ]),
      };

    case "metrics.high": {
      // "La CPU", "la memoria": both feminine, so one agreement serves both.
      const what = event.metric === "cpu" ? "CPU" : "memoria";
      const subject = event.scope === "host" ? `${event.metric === "cpu" ? "CPU" : "Memoria"} del server` : `${event.name ?? "Progetto"}: ${what}`;

      if (event.up) {
        return {
          level: "ok",
          title: `${subject} tornata normale`,
          body: join([
            html`Sotto l'80% da 5 minuti: ora è al ${event.percent}%.`,
            line("È rimasta alta per", duration(event.durationMs)),
            line("Picco", html`${event.peak}%`),
          ]),
        };
      }
      return {
        level: "warn",
        title: `${subject} al ${event.percent}%`,
        body: join([
          event.scope === "host"
            ? html`Sopra il 90% da almeno 5 minuti.`
            : event.metric === "cpu"
              ? html`${bold(event.name ?? "")} usa da almeno 5 minuti più del 90% della CPU del server.`
              : html`${bold(event.name ?? "")} usa da almeno 5 minuti più del 90% della memoria che ha a disposizione.`,
          event.metric === "memory"
            ? html`Quando la memoria finisce il sistema chiude il processo più grande, che di solito è un database o l'app stessa.`
            : html`Finché dura, tutte le app di questo server rispondono più lentamente.`,
          html`In Salute › Monitor vedi chi sta usando di più. Ti avviso di nuovo quando torna sotto l'80%.`,
        ]),
      };
    }

    case "uptime.down":
      return event.up
        ? {
            level: "ok",
            title: `L'app risponde di nuovo — ${event.name}`,
            body: join([
              html`${bold(event.name)} risponde di nuovo, da qualche minuto senza interruzioni.`,
              line("Non ha risposto per", duration(event.durationMs)),
            ]),
          }
        : {
            level: "danger",
            title: `L'app non risponde — ${event.name}`,
            body: join([
              html`${bold(event.name)} non ha risposto a due controlli di fila.`,
              textLine("Motivo", event.cause),
              line("Controllo", event.target ? code(event.target) : null),
              html`Il pannello riprova ogni minuto e ti avvisa quando torna a rispondere.`,
            ]),
          };

    case "task.failed":
      return event.up
        ? {
            level: "ok",
            title: `Attività di nuovo riuscita — ${event.task}`,
            body: join([
              html`${bold(event.task)} di ${bold(event.project)} è tornata a riuscire${
                event.failures > 1 ? html`, dopo ${event.failures} esecuzioni non riuscite di fila` : null
              }.`,
              line("Durata", duration(event.durationMs)),
            ]),
          }
        : {
            level: "danger",
            title: `Attività non riuscita — ${event.task}`,
            body: join([
              html`${bold(event.task)} di ${bold(event.project)}: ${escapeHtml(event.outcome)}.`,
              line("Ultima riga", event.detail ? code(firstLine(event.detail, 200)) : null),
              event.failures > 1 ? html`Non riesce da ${event.failures} esecuzioni di fila.` : null,
              line("Durata", duration(event.durationMs)),
              html`Il log completo è nella cronologia dell'attività, nelle impostazioni del progetto. Ti avviso quando torna a riuscire.`,
            ]),
          };

    case "heartbeat.down": {
      const task = Boolean(event.taskId);
      const who = task
        ? html`L'attività ${bold(event.name)}${event.project ? html` di ${bold(event.project)}` : null}`
        : html`Il cron ${bold(event.name)}`;
      if (event.up) {
        const after = spanWords(event.durationMs);
        return {
          level: "ok",
          title: `Di nuovo regolare — ${event.name}`,
          body: task
            ? html`${who} è ripartita${after ? html`, dopo ${after}` : null}.`
            : html`${who} è di nuovo regolare${after ? html`, dopo ${after}` : null}.`,
        };
      }
      const grace = event.grace ? html`, tolleranza ${escapeHtml(event.grace)}` : null;
      const sentence =
        event.cause === "skipped"
          ? html`${who} non è partita${event.reason ? html`: ${escapeHtml(event.reason)}` : null}.`
          : event.cause === "stuck"
            ? html`${who} è partito ma non ha mai finito${grace ? html`: nessuna fine entro la tolleranza di ${escapeHtml(event.grace ?? "")}` : null}.`
            : event.cause === "failed"
              ? html`${who} ha segnalato un errore${event.exitCode !== null && event.exitCode !== undefined ? html` (codice di uscita ${event.exitCode})` : null}.`
              : html`${who} non si è fatto sentire${event.expected ? html`: atteso alle ${escapeHtml(event.expected)}` : null}${grace}.`;
      return {
        level: "danger",
        title: task ? `Attività non partita — ${event.name}` : `Cron fermo — ${event.name}`,
        body: join([
          sentence,
          task
            ? html`Te lo dico di nuovo quando riparte.`
            : html`Te lo dico di nuovo quando torna regolare. Lo storico delle chiamate è in Salute › Cron.`,
        ]),
      };
    }
    case "project.wake_failed":
      return event.up
        ? {
            level: "ok",
            title: `L'app si sveglia di nuovo — ${event.name}`,
            body: join([
              html`${bold(event.name)} si è svegliata alla prima visita${
                event.failures > 1 ? html`, dopo ${event.failures} tentativi non riusciti di fila` : null
              }.`,
            ]),
          }
        : {
            level: "danger",
            title: `Un'app dormiente non si è svegliata — ${event.name}`,
            body: join([
              html`${bold(event.name)} dormiva: una visita ha provato a svegliarla e non è ripartita.`,
              textLine("Motivo", event.error),
              html`Chi la apre vede la pagina di manutenzione. Il pannello riprova alla prossima visita, aspettando sempre di più, e ti avvisa quando torna a svegliarsi.`,
            ]),
          };

    case "project.moved":
      return movedMessage(event);

    case "security.issue":
      return {
        level: "danger",
        title: `Problema di sicurezza — ${event.title}`,
        body: join([
          ...event.items.slice(0, 5).map((text) => escapeHtml(text)),
          html`In Salute › Sicurezza c'è come sistemarlo. Se è voluto, accetta il rischio con una nota: non te lo ricordo più.`,
        ]),
      };

    case "trash.expiring":
      return event.error
        ? {
            level: "danger",
            title: `Pulizia del cestino non riuscita — ${event.name}`,
            body: join([
              html`${bold(event.name)} doveva essere eliminato per sempre dal cestino, ma non ci sono riuscito.`,
              textLine("Motivo", event.error),
              html`Riprovo da solo al prossimo giro. Intanto resta nel cestino: puoi ancora ripristinarlo.`,
            ]),
          }
        : {
            level: "warn",
            title: `Domani si elimina per sempre — ${event.name}`,
            body: join([
              html`${bold(event.name)} è nel cestino e verrà eliminato per sempre domani.`,
              html`Se ti serve ancora, ripristinalo dal Cestino.`,
            ]),
          };
    case "error.new":
    case "error.regressed": {
      const back = event.key === "error.regressed";
      const release = event.release ? (/^[0-9a-f]{40}$/i.test(event.release) ? event.release.slice(0, 7) : event.release) : null;
      return {
        level: "danger",
        title: back ? `Errore tornato in ${event.project}` : `Nuovo errore in ${event.project}`,
        body: join([
          html`${code(firstLine(event.title, 200))}`,
          textLine("Dove", event.culprit),
          line("Ambiente", event.environment && event.environment !== "production" ? code(event.environment) : null),
          line("Versione", release ? code(release) : null),
          back
            ? html`Era segnato «Risolto». Il dettaglio è nella scheda Errori del progetto.`
            : html`Il dettaglio, con lo stack e quello che è successo prima, è nella scheda Errori del progetto.`,
        ]),
      };
    }
    case "data-copy.finished": {
      const route = event.source && event.target ? textLine("Da → a", `${event.source} → ${event.target}`) : null;
      return event.ok
        ? {
            level: "ok",
            title: `Dati di produzione copiati — ${event.name}`,
            body: join([route, textLine("Esito", event.outcome)]),
          }
        : {
            level: "danger",
            title: `Copia dei dati di produzione non riuscita — ${event.name}`,
            body: join([
              route,
              textLine("Motivo", event.error),
              html`La produzione non è stata toccata. Il dettaglio è nella pagina dell'ambiente.`,
            ]),
          };
    }
  }
}
