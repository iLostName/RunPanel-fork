/**
 * Last line of defence before a git error is written down.
 *
 * The header a fetch authenticates with now travels in the environment, so it
 * is no longer in the argv that `execFile` pastes into its rejection message.
 * This exists for everything that is not that: a remote URL somebody typed with
 * the credentials still in it, an older clone whose `.git/config` carries them,
 * a token echoed back by a tool the panel shells out to.
 *
 * The rule that decides where it is applied: at the points where an error is
 * *persisted or displayed*, not per log line. `appendLog` carries thousands of
 * build lines per deploy and does not need a regex on each of them.
 *
 * `redactValues`, below, does the same for the values a caller knows — a
 * project's variables — in text that leaves the log: the note a failed deploy
 * opens (services/deploy-notes.ts), and whatever else copies an app's output.
 *
 * No imports, so the unit suite can hold it against the real strings git emits.
 */

/**
 * Ordered, and the order matters: the `Authorization` and `extraheader` rules
 * consume the base64 blob that would otherwise be left sitting on the line, and
 * the URL rule runs before the bare-token rule so that a token inside a URL is
 * reported as a redacted URL rather than as a redacted URL containing a
 * separately redacted token.
 */
const RULES: Array<[RegExp, string]> = [
  // `Authorization: basic eDphY2Nlc3M…` — the shape an extraheader takes once
  // git has pasted it into a command line.
  [/\b(authorization:\s*)(basic|bearer)\s+\S+/gi, "$1$2 <redatto>"],

  // `http.https://github.com.extraheader=Authorization: basic …` — the config
  // assignment itself, to the end of the line.
  [/\b(http\.[^\s=]*extraheader=)[^\n]*/gi, "$1<redatto>"],

  // Credentials embedded in a URL, in any scheme. The host is deliberately kept
  // — a redacted URL that no longer says where it was going is a worse error
  // message, and the host is not the secret.
  [/(:\/\/)[^/\s@]+@/g, "$1<redatto>@"],

  // GitHub's own token shapes, for the case where one reaches a message by a
  // route none of the above describes.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "<redatto>"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "<redatto>"],
];

/**
 * Remove anything that looks like a git credential from free text.
 *
 * Deliberately conservative: ordinary git output has to pass through unchanged,
 * because the deploy log is the thing an operator reads to find out why a build
 * failed and a log full of `<redatto>` is a log nobody trusts.
 */
export function redactGitSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

/** Shorter values are left in: `true`, `admin`, a region would turn every line into `<redatto>` and hide nothing. */
export const REDACT_MIN_LENGTH = 8;

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** A value as it appears inside a URL; "" when it cannot be encoded (a lone surrogate). */
function inUrl(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return "";
  }
}

/**
 * Text that came out of an app — a deploy's log, an error it reported, a
 * reply to a command — with the values the panel knows taken out, before it
 * is copied somewhere that outlives it: a note an assistant reads, a chat, an
 * export. `values` are whatever the caller knows to be secret: a project's
 * variables as the app receives them, a database's password.
 *
 * Every value of at least `REDACT_MIN_LENGTH` characters that is not only
 * digits becomes `<redatto>`, the longest first, so one that contains another
 * goes whole — also in the form it takes inside a URL. Then
 * `redactGitSecrets`, and every private key block, even one cut off by the end
 * of the text.
 *
 * Plain string replacement, no pattern built from a value. A value shorter
 * than the minimum or made only of digits stays: a port, a count, `true`.
 */
export function redactValues(text: string, values: Iterable<string>): string {
  const known = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const form of [value, value.trim(), inUrl(value.trim())]) {
      if (form.length >= REDACT_MIN_LENGTH && !/^\d+$/.test(form)) known.add(form);
    }
  }
  let out = text;
  for (const value of [...known].sort((a, b) => b.length - a.length)) {
    if (out.includes(value)) out = out.split(value).join("<redatto>");
  }
  return redactGitSecrets(out).replace(PRIVATE_KEY_BLOCK, "<redatto>");
}
