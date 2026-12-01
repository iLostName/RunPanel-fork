import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { githubFetch } from "@/lib/github";
import { repoOwner } from "@/lib/github-accounts";
import { usableAccounts } from "@/services/github-accounts";

export interface GhRepoSummary {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  clone_url: string;
  description: string | null;
  language: string | null;
  default_branch: string;
  private: boolean;
  updated_at: string;
  /**
   * The account that listed it, and that a project made from it goes through.
   * Empty strings for the token saved before there could be more than one
   * account, until it is adopted: such a project is left on automatic.
   */
  account: { id: string; login: string };
}

/** GitHub caps `per_page` at 100; five pages is 500 repositories per account. */
const PER_PAGE = 100;
const MAX_PAGES = 5;

type Listing = { repos: GhRepoSummary[]; error: string | null };

async function listFor(account: { id: string; login: string; token: string }): Promise<Listing> {
  const repos: GhRepoSummary[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      // `affiliation` rather than `type=owner`: the previous query silently hid
      // every repository belonging to an organisation or shared with the user
      // as a collaborator, which for most accounts is the interesting half.
      const res = await githubFetch(
        `/user/repos?per_page=${PER_PAGE}&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`,
        account.token
      );
      if (!res.ok) return { repos, error: `GitHub ha risposto ${res.status}` };
      const batch = (await res.json()) as Record<string, unknown>[];
      for (const r of batch) {
        repos.push({
          id: r.id as number,
          name: r.name as string,
          full_name: r.full_name as string,
          html_url: r.html_url as string,
          clone_url: r.clone_url as string,
          description: (r.description as string) ?? null,
          language: (r.language as string) ?? null,
          default_branch: r.default_branch as string,
          private: Boolean(r.private),
          updated_at: r.updated_at as string,
          account: { id: account.id, login: account.login },
        });
      }
      // A short page is the last page.
      if (batch.length < PER_PAGE) break;
    }
    return { repos, error: null };
  } catch (err: unknown) {
    return { repos, error: err instanceof Error ? err.message : "GitHub non risponde" };
  }
}

/**
 * The repositories every connected account can reach, or one account's with
 * `?account=<id>`.
 *
 * A repository two accounts both reach is listed once, under the account whose
 * login owns it when that is one of them — the same account a project would
 * pick by itself — else under the first that listed it. Newest first.
 *
 * One account failing does not hide the others: its error comes back in
 * `errors`, by login, and only every account failing is an error status.
 */
export async function GET(request: NextRequest) {
  const denied = await requirePermission("github");
  if (isDenied(denied)) return denied;

  const only = request.nextUrl.searchParams.get("account");
  const all = await usableAccounts();
  const accounts = only ? all.filter((a) => a.id === only) : all;

  // Not having connected an account is a normal state, not a failure — the
  // caller renders a "connect" prompt rather than an error toast.
  if (all.length === 0) return NextResponse.json({ connected: false, accounts: [], repos: [], errors: [] });
  if (only && accounts.length === 0) {
    return NextResponse.json({ error: "Account GitHub non trovato", connected: true, repos: [] }, { status: 404 });
  }

  const listings = await Promise.all(accounts.map(listFor));
  const byName = new Map<string, GhRepoSummary>();
  for (const listing of listings) {
    for (const repo of listing.repos) {
      const key = repo.full_name.toLowerCase();
      const seen = byName.get(key);
      const owner = repoOwner(repo.full_name)?.toLowerCase();
      if (!seen || (seen.account.login.toLowerCase() !== owner && repo.account.login.toLowerCase() === owner)) {
        byName.set(key, repo);
      }
    }
  }
  const repos = [...byName.values()].sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
  const errors = listings
    .map((l, i) => (l.error ? { account: accounts[i].login || null, error: l.error } : null))
    .filter((e): e is { account: string | null; error: string } => e !== null);

  const body = {
    connected: true,
    accounts: all.filter((a) => a.id).map((a) => ({ id: a.id, login: a.login })),
    repos,
    errors,
    // The first error alone, where the pickers have always looked for one.
    ...(errors.length ? { error: errors[0].account ? `${errors[0].account}: ${errors[0].error}` : errors[0].error } : {}),
  };
  const failedAll = errors.length === accounts.length;
  return NextResponse.json(body, { status: failedAll ? 502 : 200 });
}
