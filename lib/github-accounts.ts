/**
 * More than one GitHub account, the rules half: which account a repository is
 * reached through, what GitHub said about a token, and the shape the panel
 * shows. No imports, no database, no network — `services/github-accounts.ts`
 * is the store — so `github-accounts-unit` loads this file directly.
 *
 * Which account, in order:
 *
 *   1. the one the project chose (`projects.github_account_id`), while it is
 *      still connected;
 *   2. the one whose login owns the repository — `octo-org/app` goes through
 *      an account called `octo-org`, a personal repository through its owner;
 *   3. the default account.
 *
 * A project created from the wizard's list records the account that listed
 * the repository, so (2) and (3) are for a URL typed by hand, for the
 * projects that existed before there could be more than one account, and for
 * a chosen account that was removed since.
 */

/** What the rules need of an account; the store's rows and the cluster's copies both have it. */
export interface AccountLike {
  id: string;
  login: string;
  /** 0 | 1 */
  is_default: number;
  created_at: string;
  updated_at: string;
}

export type PickReason = "chosen" | "owner" | "default" | "none";

export interface Pick<T> {
  account: T | null;
  reason: PickReason;
}

/** GitHub logins and repository owners are compared without case, as GitHub does. */
function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The default account: the one marked default, the latest marked if two
 * servers of a cluster each marked one at the same time, and with none marked
 * the oldest. Never null while there is an account.
 */
export function defaultAccount<T extends AccountLike>(accounts: readonly T[]): T | null {
  if (accounts.length === 0) return null;
  const marked = accounts.filter((a) => a.is_default === 1);
  if (marked.length > 0) {
    return [...marked].sort((a, b) => (a.updated_at === b.updated_at ? (a.id < b.id ? -1 : 1) : a.updated_at > b.updated_at ? -1 : 1))[0];
  }
  return [...accounts].sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? -1 : 1))[0];
}

/** The account a repository is reached through — see the order at the top of this file. */
export function pickAccount<T extends AccountLike>(
  accounts: readonly T[],
  want: { accountId?: string | null; owner?: string | null }
): Pick<T> {
  if (want.accountId) {
    const chosen = accounts.find((a) => a.id === want.accountId);
    if (chosen) return { account: chosen, reason: "chosen" };
  }
  if (want.owner) {
    const owner = accounts.find((a) => sameLogin(a.login, want.owner as string));
    if (owner) return { account: owner, reason: "owner" };
  }
  const fallback = defaultAccount(accounts);
  return fallback ? { account: fallback, reason: "default" } : { account: null, reason: "none" };
}

/** `owner/name`, the only shape the GitHub API accepts in a path. */
const SLUG = /^[\w.-]+\/[\w.-]+$/;

/**
 * Who owns a repository, from a clone URL on github.com or from `owner/name`.
 * Null for anything else: a ZIP project, another host, a malformed value.
 */
export function repoOwner(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (SLUG.test(trimmed)) return trimmed.split("/")[0];
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const [owner, repo] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo) return null;
  return SLUG.test(`${owner}/${repo.replace(/\.git$/i, "")}`) ? owner : null;
}

// --- what GitHub says about a token ---------------------------------------------------

/**
 * A token as it may be pasted: GitHub's own prefixes and the legacy forty hex
 * digits are all letters, digits and underscores. Checked before it is sent
 * anywhere, so a paste with a line of text around it is refused here rather
 * than at GitHub.
 */
const TOKEN_SHAPE = /^[A-Za-z0-9_]{20,255}$/;

export function isTokenShaped(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

/**
 * `X-OAuth-Scopes`, a classic token's scopes, comma-separated. A fine-grained
 * token sends no such header — null, "not known" — while a classic token with
 * no scope at all sends it empty: an empty list.
 */
export function parseScopes(header: string | null | undefined): string[] | null {
  if (header === null || header === undefined) return null;
  return header
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/**
 * What a classic token cannot do that the panel will ask of it: without
 * `repo` there are no private repositories and no webhooks on them. Nothing
 * for a fine-grained token, whose permissions GitHub does not report.
 */
export function scopeWarnings(scopes: readonly string[] | null): string[] {
  if (scopes === null) return [];
  if (scopes.includes("repo")) return [];
  return ["Manca lo scope repo: niente repository privati e niente webhook automatici."];
}

export interface GithubProfile {
  /** The numeric id, as decimal text. */
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

/** GitHub's own rule, loosely: up to 39 letters, digits and hyphens, not starting with a hyphen. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** The fields of `GET /user` an account keeps, or null when the answer is not a profile. */
export function parseProfile(body: unknown): GithubProfile | null {
  const fields = (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const id = fields.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof fields.login !== "string" || !LOGIN.test(fields.login)) return null;
  const name = typeof fields.name === "string" && fields.name.trim() ? fields.name.trim().slice(0, 120) : null;
  const avatar = typeof fields.avatar_url === "string" && /^https:\/\//.test(fields.avatar_url) ? fields.avatar_url.slice(0, 500) : null;
  return { id: String(id), login: fields.login, name, avatarUrl: avatar };
}

// --- what the panel shows -----------------------------------------------------------------

/** An account as the GitHub page and the pickers see it: never the token. */
export interface GithubAccountSummary {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** Null for a fine-grained token: GitHub does not say. */
  scopes: string[] | null;
  warnings: string[];
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** How a project's account was decided, in words for its settings. */
export function pickReasonText(reason: PickReason, login: string | null): string {
  switch (reason) {
    case "chosen":
      return `Scelto a mano: ${login}`;
    case "owner":
      return `Automatico: ${login}, proprietario del repository`;
    case "default":
      return `Automatico: ${login}, l'account predefinito`;
    case "none":
      return "Nessun account collegato: solo repository pubblici";
  }
}
