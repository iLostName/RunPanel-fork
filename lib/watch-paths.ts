/**
 * A monorepo: the folder the app is built from, and the folders whose changes
 * deploy it. The rules, decided once.
 *
 * «Cartella dell'app» (`repo.root` in the deploy contract) moves install,
 * build, start, the release command and the .env file into a subfolder of
 * the repository; the rest of it stays on disk for the workspaces.
 *
 * «Cartelle osservate» (`repo.watch`) are glob rules, one per line: an
 * automatic deploy starts only when the push changes at least one file that
 * matches. `**`, `*`, `?`, and `!` in front to leave something out; a rule
 * with no glob is that path and everything under it. The last rule that
 * matches decides, as in a .gitignore; with only `!` rules, everything else
 * is watched. When the files a push changed are not known for sure, the
 * deploy goes: a rule must never silence a deploy by accident.
 *
 * Zero imports: the unit suite loads this file directly, and the settings page
 * runs it in the browser for «Prova un percorso».
 */

export const ROOT_MAX = 200;
export const WATCH_MAX_RULES = 50;
export const WATCH_RULE_MAX = 200;
/** GitHub lists at most this many commits in a push delivery. */
export const PUSH_MAX_COMMITS = 2048;
/** And at most this many files in a comparison of two commits. */
export const COMPARE_MAX_FILES = 300;
/** How many changed files a log or a reason shows. */
export const SAMPLE_FILES = 10;

const SEGMENT = /^[A-Za-z0-9._@+-]+$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The app's folder as stored: `""` for the root of the repository, null when
 * it cannot be one. Relative to the repository, forward slashes only, no `..`,
 * no `.git`, no segment beginning with a dash, and the few characters a
 * folder name needs — it ends up in paths and in the static server's command
 * line. A leading `/` or `./` means the root of the repository and is dropped.
 */
export function normalizeRoot(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length > ROOT_MAX || value.includes("\\") || value.includes("\0")) return null;
  const parts = value.replace(/^(?:\.\/|\/)+/, "").split("/").filter((part) => part !== "");
  if (parts.length === 0 || (parts.length === 1 && parts[0] === ".")) return "";
  for (const part of parts) {
    if (part === "." || part === ".." || part.toLowerCase() === ".git" || part.startsWith("-") || !SEGMENT.test(part)) return null;
  }
  return parts.join("/");
}

// --- the rules ------------------------------------------------------------------------

export interface WatchRule {
  /** As written, without the `!`. */
  pattern: string;
  negate: boolean;
  regex: RegExp;
}

/** The rules as lines: trimmed, without repeats and comments, bounded. */
export function watchLines(raw: unknown): string[] {
  const list = typeof raw === "string" ? raw.split("\n") : Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const line = entry.trim();
    if (!line || line.startsWith("#") || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

/** What is wrong with one rule, in the settings' words; null when it is fine. */
export function watchRuleError(line: string): string | null {
  if (line.length > WATCH_RULE_MAX) return `Regola troppo lunga: al massimo ${WATCH_RULE_MAX} caratteri.`;
  const body = (line.startsWith("!") ? line.slice(1) : line).trim().replace(/^(?:\.\/|\/)+/, "");
  if (!body) return `«${line}» non indica nessun percorso.`;
  if (body.includes("\\") || body.includes("\0")) return `«${line}»: usa / come separatore.`;
  if (body.split("/").some((part) => part === "..")) return `«${line}» esce dal repository.`;
  return null;
}

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** A glob as a regular expression over a path from the root of the repository. */
function globToRegExp(glob: string): RegExp {
  const hasGlob = /[*?]/.test(glob);
  const folder = glob.endsWith("/");
  const body = glob.replace(/\/+$/, "");
  if (!hasGlob) return new RegExp(`^${escapeRegex(body)}(?:/.*)?$`);
  let re = "";
  let i = 0;
  while (i < body.length) {
    if (body.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 3;
    } else if (body.startsWith("/**", i) && i + 3 === body.length) {
      re += "(?:/.*)?";
      i += 3;
    } else if (body.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (body[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else if (body[i] === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += escapeRegex(body[i]);
      i += 1;
    }
  }
  return new RegExp(`^${re}${folder ? "(?:/.*)?" : ""}$`);
}

/** The rules, compiled; the ones that cannot be are left out and said. */
export function compileWatch(raw: unknown): { rules: WatchRule[]; errors: string[] } {
  const rules: WatchRule[] = [];
  const errors: string[] = [];
  for (const line of watchLines(raw).slice(0, WATCH_MAX_RULES)) {
    const error = watchRuleError(line);
    if (error) {
      errors.push(error);
      continue;
    }
    const negate = line.startsWith("!");
    const pattern = (negate ? line.slice(1) : line).trim().replace(/^(?:\.\/|\/)+/, "");
    rules.push({ pattern, negate, regex: globToRegExp(pattern) });
  }
  return { rules, errors };
}

/** The rule that decides a path, or null when none matches. */
function decidingRule(rules: readonly WatchRule[], file: string): WatchRule | null {
  let found: WatchRule | null = null;
  for (const rule of rules) if (rule.regex.test(file)) found = rule;
  return found;
}

/** Whether a change to this path deploys: the last rule that matches decides. */
export function isWatched(rules: readonly WatchRule[], file: string): boolean {
  const path = file.replace(/^\/+/, "");
  const rule = decidingRule(rules, path);
  if (rule) return !rule.negate;
  // Only exclusions: everything they do not exclude is watched.
  return rules.length > 0 && rules.every((r) => r.negate);
}

/** «Prova un percorso»: whether it would deploy, and the rule that says so. */
export function testPath(raw: unknown, file: string): { deploy: boolean; rule: string | null } {
  const { rules } = compileWatch(raw);
  if (rules.length === 0) return { deploy: true, rule: null };
  const path = file.trim().replace(/^(?:\.\/|\/)+/, "");
  const rule = decidingRule(rules, path);
  return { deploy: isWatched(rules, path), rule: rule ? `${rule.negate ? "!" : ""}${rule.pattern}` : null };
}

// --- which files a push changed ---------------------------------------------------------

export type ChangedFiles = { files: string[] } | { unknown: string };

/**
 * The files of a push delivery: every `added`, `modified` and `removed` of
 * its commits, without asking GitHub. Only when they say everything that
 * changed since the version online: the push starts from it, is not forced,
 * and lists all its commits.
 */
export function filesFromPush(payload: unknown, online: string | null): ChangedFiles {
  if (!isObject(payload)) return { unknown: "il push non dice quali file cambia" };
  const before = typeof payload.before === "string" ? payload.before.toLowerCase() : "";
  if (!online || before !== online.toLowerCase()) return { unknown: "il push non parte dalla versione online" };
  if (payload.forced === true) return { unknown: "push forzato" };
  const commits = Array.isArray(payload.commits) ? payload.commits : null;
  if (!commits || commits.length === 0) return { unknown: "il push non elenca i suoi commit" };
  if (commits.length >= PUSH_MAX_COMMITS) return { unknown: `${PUSH_MAX_COMMITS} commit o più: GitHub non li elenca tutti` };
  const files = new Set<string>();
  for (const commit of commits) {
    if (!isObject(commit)) continue;
    for (const key of ["added", "modified", "removed"]) {
      const list = commit[key];
      if (!Array.isArray(list)) continue;
      for (const file of list) if (typeof file === "string" && file) files.add(file);
    }
  }
  return { files: [...files] };
}

/**
 * The files of a comparison of two commits (GitHub's compare API). Only when
 * the head is ahead of the base or the same — a history that went back or
 * diverged changes things the list cannot say — and the list is not cut at
 * GitHub's 300. A renamed file counts with both its names. `anyStatus` for a
 * pull request, compared from where it branched.
 */
export function filesFromCompare(body: unknown, opts: { anyStatus?: boolean } = {}): ChangedFiles {
  if (!isObject(body)) return { unknown: "GitHub non ha risposto al confronto" };
  const status = body.status;
  if (!opts.anyStatus && status !== "ahead" && status !== "identical") {
    return {
      unknown: status === "behind" ? "il branch è tornato a un commit più vecchio" : "la storia del branch non segue più la versione online",
    };
  }
  if (!Array.isArray(body.files)) return status === "identical" ? { files: [] } : { unknown: "GitHub non ha elencato i file" };
  if (body.files.length >= COMPARE_MAX_FILES) return { unknown: `${COMPARE_MAX_FILES} file o più: GitHub non li elenca tutti` };
  const files = new Set<string>();
  for (const entry of body.files) {
    if (!isObject(entry)) continue;
    if (typeof entry.filename === "string" && entry.filename) files.add(entry.filename);
    if (typeof entry.previous_filename === "string" && entry.previous_filename) files.add(entry.previous_filename);
  }
  return { files: [...files] };
}

// --- the decision -----------------------------------------------------------------------

export interface PathDecision {
  deploy: boolean;
  /** In words, for the row, the log and the delivery history. */
  reason: string;
  /** Files that matched, the first few. */
  matched: string[];
  /** Files changed, the first few. */
  sample: string[];
  /** How many files changed; null when not known. */
  total: number | null;
}

/** The rules a sentence names: the watched ones, the first few. */
export function describeRules(rules: readonly WatchRule[]): string {
  const watched = rules.filter((rule) => !rule.negate).map((rule) => rule.pattern);
  const named = watched.length > 0 ? watched : rules.map((rule) => `!${rule.pattern}`);
  return named.length > 3 ? `${named.slice(0, 3).join(", ")}…` : named.join(", ");
}

function filesWord(count: number): string {
  return count === 1 ? "1 file cambiato" : `${count} file cambiati`;
}

/** Whether a push deploys, given the rules and what it changed. In doubt, it does. */
export function decideByPaths(rules: readonly WatchRule[], changed: ChangedFiles): PathDecision {
  if (rules.length === 0) return { deploy: true, reason: "Nessuna cartella osservata.", matched: [], sample: [], total: null };
  if ("unknown" in changed) {
    return { deploy: true, reason: `Non so quali file cambiano (${changed.unknown}): il deploy parte comunque.`, matched: [], sample: [], total: null };
  }
  const files = changed.files;
  const sample = files.slice(0, SAMPLE_FILES);
  const matched = files.filter((file) => isWatched(rules, file));
  if (matched.length > 0) {
    return {
      deploy: true,
      reason: `Il push tocca ${describeRules(rules)} (${filesWord(matched.length)}, es. ${matched[0]}).`,
      matched: matched.slice(0, SAMPLE_FILES),
      sample,
      total: files.length,
    };
  }
  return {
    deploy: false,
    reason:
      files.length === 0
        ? "Il push non cambia nessun file rispetto alla versione online"
        : `Il push non tocca ${describeRules(rules)} (${filesWord(files.length)}, es. ${files[0]})`,
    matched: [],
    sample,
    total: files.length,
  };
}

/** What a deploy's log says about the watched folders: rules, commit, files and where they came from. */
export function pathLogLines(input: {
  rules: readonly WatchRule[];
  commit: string;
  decision: PathDecision;
  /** "dal webhook" or "dal confronto su GitHub"; null when the files are not known. */
  source: string | null;
}): string[] {
  const { rules, commit, decision, source } = input;
  const lines = [
    "=== Cartelle osservate ===",
    `Regole: ${rules.map((rule) => `${rule.negate ? "!" : ""}${rule.pattern}`).join(", ")}`,
  ];
  if (decision.total !== null) {
    lines.push(`Commit ${commit.slice(0, 7)}: ${filesWord(decision.total)}${source ? `, ${source}` : ""}`);
    for (const file of decision.sample) lines.push(`  ${file}`);
    if (decision.total > decision.sample.length) lines.push(`  … e altri ${decision.total - decision.sample.length}`);
  }
  lines.push(decision.reason);
  return lines;
}
