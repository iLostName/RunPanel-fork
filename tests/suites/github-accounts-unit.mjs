import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * Which GitHub account a repository goes through, and how the accounts travel
 * between the servers of a cluster.
 *
 * The rules (lib/github-accounts.ts) decide whose token a clone carries: a
 * wrong answer is a private repository that fails to deploy, or one cloned
 * with an account nobody chose. The merge (lib/cluster-directory.ts) decides
 * which copy of an account every server keeps: a wrong answer is a token
 * that comes back after it was removed, or an old one that wins over its
 * renewal. Standalone: both files have no imports.
 */
export const meta = { name: "github-accounts-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("github-accounts-unit");
  const lib = await import(pathToFileURL(join(repoRoot, "lib", "github-accounts.ts")).href);
  const dir = await import(pathToFileURL(join(repoRoot, "lib", "cluster-directory.ts")).href);
  const { pickAccount, defaultAccount, repoOwner, parseScopes, scopeWarnings, parseProfile, isTokenShaped, pickReasonText } = lib;

  const account = (id, login, extra = {}) => ({
    id,
    login,
    is_default: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...extra,
  });
  const alice = account("1", "alice", { is_default: 1, created_at: "2026-01-02T00:00:00.000Z" });
  const acme = account("2", "Acme-Org", { created_at: "2026-01-01T00:00:00.000Z" });
  const both = [alice, acme];

  // --- which account ---------------------------------------------------------------------
  r.check("no account, no pick", pickAccount([], { owner: "alice" }).reason === "none" && pickAccount([], {}).account === null);
  r.check("the chosen account wins over the owner", pickAccount(both, { accountId: "2", owner: "alice" }).account?.id === "2" && pickAccount(both, { accountId: "2", owner: "alice" }).reason === "chosen");
  r.check("a chosen account that is gone falls back to the owner", pickAccount(both, { accountId: "999", owner: "acme-org" }).reason === "owner");
  r.check("the owner is matched without case, as GitHub does", pickAccount(both, { owner: "ACME-ORG" }).account?.id === "2");
  r.check("an owner nobody is falls back to the default", pickAccount(both, { owner: "someone-else" }).account?.id === "1" && pickAccount(both, { owner: "someone-else" }).reason === "default");
  r.check("no owner at all is the default too", pickAccount(both, {}).account?.id === "1");

  r.check("the default is the one marked", defaultAccount(both)?.id === "1");
  r.check("none marked: the oldest", defaultAccount([account("5", "b", { created_at: "2026-03-01T00:00:00.000Z" }), account("6", "a", { created_at: "2026-02-01T00:00:00.000Z" })])?.id === "6");
  const twoMarked = [
    account("7", "x", { is_default: 1, updated_at: "2026-05-01T00:00:00.000Z" }),
    account("8", "y", { is_default: 1, updated_at: "2026-05-02T00:00:00.000Z" }),
  ];
  r.check("two marked by two servers at once: the later mark", defaultAccount(twoMarked)?.id === "8");
  r.check("and the same answer whatever the order", defaultAccount([...twoMarked].reverse())?.id === "8");
  r.check("no accounts, no default", defaultAccount([]) === null);

  // --- whose repository ---------------------------------------------------------------------
  r.check("owner of a clone URL", repoOwner("https://github.com/Octo/App.git") === "Octo");
  r.check("owner of www.github.com", repoOwner("https://www.github.com/octo/app") === "octo");
  r.check("owner of owner/name", repoOwner("octo/app") === "octo");
  r.check("not GitHub, no owner", repoOwner("https://gitlab.com/octo/app") === null);
  r.check("a URL with no repository, no owner", repoOwner("https://github.com/octo") === null);
  r.check("nothing, no owner", repoOwner(null) === null && repoOwner("") === null && repoOwner("not a url") === null);
  r.check("a path that walks somewhere else is refused", repoOwner("https://github.com/../user") === null);

  // --- what GitHub says about a token ------------------------------------------------------------
  r.check("a fine-grained token reports no scopes: unknown", parseScopes(null) === null);
  r.check("a classic token with none: an empty list", Array.isArray(parseScopes("")) && parseScopes("").length === 0);
  r.check("scopes are split, trimmed and sorted", JSON.stringify(parseScopes("workflow, repo")) === JSON.stringify(["repo", "workflow"]));
  r.check("repo is all the panel needs", scopeWarnings(["repo"]).length === 0);
  r.check("without repo there is a warning", scopeWarnings(["read:user"]).length === 1 && scopeWarnings([]).length === 1);
  r.check("a fine-grained token gets no warning it cannot back up", scopeWarnings(null).length === 0);

  const profile = parseProfile({ id: 42, login: "alice", name: "  Alice  ", avatar_url: "https://avatars.githubusercontent.com/u/42?v=4" });
  r.check("a profile keeps the id as text", profile?.id === "42" && profile.login === "alice");
  r.check("its name trimmed, its avatar kept", profile?.name === "Alice" && profile.avatarUrl?.startsWith("https://"));
  r.check("an id that is not a number is not a profile", parseProfile({ id: "42", login: "alice" }) === null);
  r.check("a login GitHub would not allow is not a profile", parseProfile({ id: 1, login: "-bad" }) === null && parseProfile({ id: 1, login: "a b" }) === null);
  r.check("an avatar not over https is dropped", parseProfile({ id: 1, login: "a", avatar_url: "http://x/y.png" })?.avatarUrl === null);
  r.check("nothing is not a profile", parseProfile(null) === null && parseProfile("x") === null);

  r.check("a classic token has the shape", isTokenShaped(`ghp_${"a".repeat(36)}`));
  r.check("a fine-grained token has the shape", isTokenShaped(`github_pat_${"B1_".repeat(25)}`));
  r.check("a paste with spaces does not", !isTokenShaped(`ghp_${"a".repeat(36)} `) && !isTokenShaped("token: ghp_abc"));
  r.check("something short does not", !isTokenShaped("ghp_123") && !isTokenShaped(42));

  r.check("every reason has words", ["chosen", "owner", "default", "none"].every((reason) => pickReasonText(reason, "alice").length > 0));
  r.check("the words name the account", pickReasonText("owner", "alice").includes("alice"));

  // --- the cluster's copies -----------------------------------------------------------------------
  const row = (id, login, token, updated_at, extra = {}) => ({
    id,
    login,
    name: null,
    avatar_url: null,
    token,
    scopes: "repo",
    is_default: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at,
    ...extra,
  });
  const t = (n) => `2026-06-0${n}T00:00:00.000Z`;

  let plan = dir.mergeGithubAccounts({ accounts: [row("1", "alice", "old", t(1))], tombstones: [] }, { accounts: [row("1", "alice", "new", t(2))], tombstones: [] });
  r.check("a renewed token wins over the old one", plan.upsert.length === 1 && plan.upsert[0].token === "new" && plan.result.accounts[0].token === "new");

  plan = dir.mergeGithubAccounts({ accounts: [row("1", "alice", "new", t(2))], tombstones: [] }, { accounts: [row("1", "alice", "old", t(1))], tombstones: [] });
  r.check("an older copy changes nothing here", plan.upsert.length === 0 && plan.remove.length === 0 && plan.result.accounts[0].token === "new");

  plan = dir.mergeGithubAccounts({ accounts: [row("2", "acme", "x", t(1))], tombstones: [] }, { accounts: [], tombstones: [{ id: "2", deleted_at: t(3) }] });
  r.check("an account removed elsewhere is removed here", plan.remove.includes("2") && plan.result.accounts.length === 0 && plan.tombstones.length === 1);

  plan = dir.mergeGithubAccounts({ accounts: [row("2", "acme", "y", t(4))], tombstones: [] }, { accounts: [], tombstones: [{ id: "2", deleted_at: t(3) }] });
  r.check("an account added again after the removal stays", plan.remove.length === 0 && plan.result.accounts.length === 1);

  plan = dir.mergeGithubAccounts({ accounts: [], tombstones: [] }, { accounts: [row("3", "carol", "z", t(1))], tombstones: [] });
  r.check("an account added elsewhere arrives", plan.upsert.length === 1 && plan.upsert[0].id === "3");

  const a = { accounts: [row("1", "alice", "k", t(1)), row("3", "carol", "z", t(1))], tombstones: [{ id: "9", deleted_at: t(1) }] };
  const b = { accounts: [row("3", "carol", "z", t(1)), row("1", "alice", "k", t(1))], tombstones: [{ id: "9", deleted_at: t(1) }] };
  r.check("the hash input does not depend on order", dir.canonicalGithubAccounts(a) === dir.canonicalGithubAccounts(b));
  r.check("the hash input changes with a token", dir.canonicalGithubAccounts(a) !== dir.canonicalGithubAccounts({ ...a, accounts: [row("1", "alice", "other", t(1)), a.accounts[1]] }));

  return r.result();
}
