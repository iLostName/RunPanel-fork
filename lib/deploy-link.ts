/**
 * The «Deploy su RunPanel» link of a README, and the Markdown the panel hands
 * out for it and for the badges.
 *
 * `/deploy?repo=owner/nome&branch=main&runtime=node` opens the new project
 * wizard with the source filled in, and nothing more: it creates nothing, and
 * the wizard asks for a look and a press before it goes on. What the link may
 * carry is decided here, strictly: a GitHub `owner/name`, a branch by git's
 * own rules (`isBranchName`), one of the five runtimes. Any other parameter is
 * ignored; a parameter that is there and wrong makes the whole link worth
 * nothing, and the wizard opens empty.
 *
 * Every value it accepts is made of characters a URL carries as they are, so
 * the wizard's path is written without encoding. That matters twice: a branch
 * like `feature/x` keeps its slash, and the path survives the sign-in's
 * `?next=`, which refuses an encoded slash (`safeNextPath`).
 *
 * Imports only `lib/git-ref.ts`, which imports nothing.
 */

import { isBranchName } from "./git-ref";

export const DEPLOY_LINK_RUNTIMES = ["node", "static", "docker", "compose", "custom"] as const;
export type DeployLinkRuntime = (typeof DEPLOY_LINK_RUNTIMES)[number];

export interface DeployLink {
  /** `owner/name` on GitHub. */
  repo: string;
  /** Null: the repository's default branch. */
  branch: string | null;
  /** Null: whatever the wizard recognises. */
  runtime: DeployLinkRuntime | null;
}

/** Where the link lands: the wizard's own address. */
export const DEPLOY_LINK_PATH = "/deploy";
export const WIZARD_PATH = "/projects/new";

/** GitHub's own rule for an account: letters, digits and single hyphens, not at either end, 39 at most. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
/** A repository name: letters, digits, `.`, `_` and `-`, 100 at most, never `.` or `..`. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function isGithubRepo(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 140) return false;
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  return OWNER.test(owner) && NAME.test(name) && name !== "." && name !== "..";
}

type Query = URLSearchParams | Record<string, string | string[] | undefined>;

function one(query: Query, key: string): string | null | undefined {
  if (query instanceof URLSearchParams) {
    const all = query.getAll(key);
    if (all.length === 0) return undefined;
    return all.length === 1 ? all[0] : null;
  }
  const value = query[key];
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : null;
}

/**
 * The link's three values, or null when the link is not one: no repository,
 * a parameter given twice, or a value outside its rule.
 */
export function parseDeployLink(query: Query): DeployLink | null {
  const repo = one(query, "repo");
  const branch = one(query, "branch");
  const runtime = one(query, "runtime");
  if (repo === undefined || repo === null || !isGithubRepo(repo)) return null;
  if (branch === null || (branch !== undefined && branch !== "" && !isBranchName(branch))) return null;
  if (runtime === null || (runtime !== undefined && runtime !== "" && !(DEPLOY_LINK_RUNTIMES as readonly string[]).includes(runtime))) {
    return null;
  }
  return {
    repo,
    branch: branch ? branch : null,
    runtime: runtime ? (runtime as DeployLinkRuntime) : null,
  };
}

function query(link: DeployLink): string {
  const parts = [`repo=${link.repo}`];
  if (link.branch) parts.push(`branch=${link.branch}`);
  if (link.runtime) parts.push(`runtime=${link.runtime}`);
  return parts.join("&");
}

/** The wizard, filled in: what `/deploy` sends a signed-in browser to. */
export function wizardPath(link: DeployLink): string {
  return `${WIZARD_PATH}?${query(link)}`;
}

/** The link itself, for a README: `/deploy?repo=…`. */
export function deployLinkPath(link: DeployLink): string {
  return `${DEPLOY_LINK_PATH}?${query(link)}`;
}

/** Where `/deploy` sends a browser that is not signed in: the sign-in, then the wizard. */
export function signInPath(link: DeployLink): string {
  return `/login?next=${encodeURIComponent(wizardPath(link))}`;
}

/** The repository's address on GitHub, as the wizard's field takes it. */
export function githubRepoUrl(repo: string): string {
  return `https://github.com/${repo}`;
}

/**
 * `owner/name` from what a project stores as its source, or null when it is
 * not a GitHub repository: the link's starting point in the settings.
 */
export function repoOfSourceUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^(?:https?:\/\/|git@)github\.com[/:]([^/\s]+)\/([^/\s?#]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!match) return null;
  const repo = `${match[1]}/${match[2]}`;
  return isGithubRepo(repo) ? repo : null;
}
