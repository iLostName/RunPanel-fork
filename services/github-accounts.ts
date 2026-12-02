import { getDb, nowIso } from "@/lib/db";
import type { GithubAccountsTable } from "@/lib/db/schema";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { getSetting } from "@/lib/settings";
import { githubRequest } from "@/lib/github";
import {
  defaultAccount,
  isTokenShaped,
  parseProfile,
  parseScopes,
  pickAccount,
  repoOwner,
  scopeWarnings,
  type GithubAccountSummary,
  type GithubProfile,
  type PickReason,
} from "@/lib/github-accounts";
import { writeSharedSetting } from "@/services/cluster/directory";
import { githubAccountTombstone } from "@/services/cluster/github-accounts";
import { broadcastDirectory } from "@/services/cluster/sync";

/**
 * The connected GitHub accounts, and which token a repository is reached with.
 * The rules are `lib/github-accounts.ts`; this file holds the store, asks
 * GitHub who a token belongs to, and keeps the legacy setting in step.
 *
 * The legacy setting. Before there could be several accounts the panel held
 * one token, the shared setting `github_token`, and it still does: it always
 * carries the default account's token, written here whenever the default
 * changes. A server of the cluster on an older release reads only that, and so
 * does a panel rolled back past migration 056 — both keep cloning with the
 * default account, as before.
 *
 * A token found there that no account holds was written by something that
 * does not know about accounts: `PUT /api/settings`, an older server of the
 * cluster, a store from before 056. While no account is connected it is the
 * token, exactly as before. It is adopted — identified with GitHub and stored
 * as the default account — when the GitHub page is opened or another account
 * is added; once there are accounts, an unadopted one no longer decides
 * anything, so a token GitHub stopped accepting never wins over an account
 * that works. Nothing is adopted on the way to a clone: that path does not
 * wait on github.com.
 *
 * Every change to the accounts writes the default's token over the setting,
 * whatever is there. Skipping a token no account holds looked safer and was
 * not: the setting's own copy of a removed or renewed token is exactly such a
 * token, and the next adoption brought the removed account back, or the old
 * token over its renewal. A token written from outside is adopted before any
 * change can be made — the GitHub page adopts on opening, and adding an
 * account adopts first — so the one it could still overwrite is one GitHub
 * did not answer about while the page was open.
 */

const LEGACY_SETTING = "github_token";

/** A row with its token readable. Rows encrypted under another secret are left out. */
interface OpenAccount extends GithubAccountsTable {
  secret: string;
}

async function rows(): Promise<GithubAccountsTable[]> {
  const db = await getDb();
  return db.selectFrom("github_accounts").selectAll().orderBy("created_at", "asc").execute();
}

async function openAccounts(): Promise<OpenAccount[]> {
  const out: OpenAccount[] = [];
  for (const row of await rows()) {
    const secret = tryDecrypt(row.token);
    if (secret) out.push({ ...row, secret });
  }
  return out;
}

async function legacyToken(): Promise<string | null> {
  const stored = await getSetting(LEGACY_SETTING);
  return stored ? tryDecrypt(stored) : null;
}

/** The legacy token when no account holds it — see the top of this file. */
function unadopted(legacy: string | null, accounts: readonly OpenAccount[]): string | null {
  if (!legacy) return null;
  return accounts.some((a) => a.secret === legacy) ? null : legacy;
}

// --- which token -------------------------------------------------------------------

export interface GithubChoice {
  token: string | null;
  /** The account the token belongs to; null for the legacy token or no token at all. */
  accountId: string | null;
  login: string | null;
  /** `legacy`: the token of the legacy setting, not yet adopted as an account. */
  reason: PickReason | "legacy";
}

/**
 * The token to reach a repository with — the order is in `lib/github-accounts.ts`.
 *
 * `repo` is a clone URL or `owner/name`. With no account connected, the
 * legacy token, as before there could be several (see the top of this file).
 */
export async function resolveGithub(want: { accountId?: string | null; repo?: string | null }): Promise<GithubChoice> {
  const accounts = await openAccounts();
  if (accounts.length === 0) {
    const legacy = await legacyToken();
    return legacy
      ? { token: legacy, accountId: null, login: null, reason: "legacy" }
      : { token: null, accountId: null, login: null, reason: "none" };
  }
  const pick = pickAccount(accounts, { accountId: want.accountId ?? null, owner: repoOwner(want.repo) });
  if (!pick.account) return { token: null, accountId: null, login: null, reason: "none" };
  return { token: pick.account.secret, accountId: pick.account.id, login: pick.account.login, reason: pick.reason };
}

export async function githubTokenFor(want: { accountId?: string | null; repo?: string | null }): Promise<string | null> {
  return (await resolveGithub(want)).token;
}

/** The token for a project's own repository, through the account it chose or the automatic one. */
export function githubTokenForProject(project: { github_account_id?: string | null; source_url: string | null }): Promise<string | null> {
  return githubTokenFor({ accountId: project.github_account_id ?? null, repo: project.source_url });
}

/** The default account's token: whether GitHub is connected at all, and what to use when nothing says more. */
export function defaultGithubToken(): Promise<string | null> {
  return githubTokenFor({});
}

/** The token of one account, for the pickers that list one account's repositories or branches. */
export async function accountToken(accountId: string): Promise<string | null> {
  return (await openAccounts()).find((a) => a.id === accountId)?.secret ?? null;
}

/** Whether an account is connected here, for a project that wants to choose it. */
export async function githubAccountExists(accountId: string): Promise<boolean> {
  const db = await getDb();
  return Boolean(await db.selectFrom("github_accounts").select("id").where("id", "=", accountId).executeTakeFirst());
}

/** Every usable account with its token, for the routes that list repositories across all of them. */
export async function usableAccounts(): Promise<Array<{ id: string; login: string; token: string }>> {
  const accounts = await openAccounts();
  if (accounts.length > 0) return accounts.map((a) => ({ id: a.id, login: a.login, token: a.secret }));
  // No account yet: the legacy token, under no account, so its repositories still show.
  const legacy = await legacyToken();
  return legacy ? [{ id: "", login: "", token: legacy }] : [];
}

// --- what GitHub says about a token ----------------------------------------------------

export type Identified =
  | { ok: true; profile: GithubProfile; scopes: string[] | null }
  | { ok: false; status: number; error: string; invalid: boolean };

/** Ask GitHub whose token this is: `GET /user`, and the scopes it reports beside the answer. */
export async function identifyToken(token: string): Promise<Identified> {
  let res: Response;
  try {
    res = await githubRequest("/user", token, { signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false, status: 502, error: "GitHub non risponde: riprova fra poco", invalid: false };
  }
  if (res.status === 401) {
    return {
      ok: false,
      status: 400,
      error: "GitHub non riconosce questo token: controlla di averlo copiato tutto e che non sia scaduto o revocato",
      invalid: true,
    };
  }
  // A 403 is either the rate limit — the token is fine, try later — or GitHub
  // refusing this token from here (an organisation's IP allow list, SSO):
  // only the second is a token that will not work.
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    return { ok: false, status: 502, error: "GitHub ha raggiunto il limite di richieste per questo token: riprova fra qualche minuto", invalid: false };
  }
  if (res.status === 403) {
    return {
      ok: false,
      status: 400,
      error: "GitHub rifiuta questo token (403): controlla che un'organizzazione non lo limiti per indirizzo IP o con l'accesso SSO",
      invalid: true,
    };
  }
  if (!res.ok) return { ok: false, status: 502, error: `GitHub ha risposto ${res.status}: riprova fra poco`, invalid: false };
  const profile = parseProfile(await res.json().catch(() => null));
  if (!profile) return { ok: false, status: 502, error: "GitHub ha risposto in un modo che il pannello non capisce", invalid: false };
  return { ok: true, profile, scopes: parseScopes(res.headers.get("x-oauth-scopes")) };
}

// --- the list ----------------------------------------------------------------------------

function summary(row: GithubAccountsTable, readable: boolean): GithubAccountSummary {
  const scopes = row.scopes === null ? null : row.scopes.split(",").filter(Boolean);
  return {
    id: row.id,
    login: row.login,
    name: row.name,
    avatarUrl: row.avatar_url,
    scopes,
    warnings: readable
      ? scopeWarnings(scopes)
      : ["Il token non si può più leggere: la chiave del pannello è cambiata. Collega di nuovo l'account."],
    isDefault: false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface AccountList {
  accounts: GithubAccountSummary[];
  /**
   * A legacy token no account holds, and why it could not be adopted:
   * `invalid` GitHub refuses it, `unreachable` GitHub did not answer.
   */
  legacy: null | "invalid" | "unreachable";
}

export async function listGithubAccounts(): Promise<AccountList> {
  const all = await rows();
  const open = await openAccounts();
  const readable = new Set(open.map((a) => a.id));
  const fallback = defaultAccount(open);
  const accounts = all.map((row) => ({ ...summary(row, readable.has(row.id)), isDefault: row.id === fallback?.id }));
  return { accounts, legacy: null };
}

// --- changes ----------------------------------------------------------------------------

/**
 * Put the default account's token in the legacy setting, for whatever still
 * reads only that (see the top of this file). Skipped when it is already
 * there, so a change that leaves the default alone writes nothing.
 */
async function mirrorDefault(): Promise<void> {
  const want = defaultAccount(await openAccounts())?.secret ?? null;
  if ((await legacyToken()) === want) return;
  await writeSharedSetting(LEGACY_SETTING, want);
}

/** Tell the rest of the cluster: the accounts travel with the next exchange, the legacy setting with the directory. */
function announce(): void {
  void broadcastDirectory();
}

/** Insert or refresh the account a token belongs to. Its token, profile and scopes are replaced. */
async function upsertAccount(token: string, who: { profile: GithubProfile; scopes: string[] | null }, makeDefault: boolean) {
  const db = await getDb();
  const now = nowIso();
  const { profile, scopes } = who;
  const existing = await db.selectFrom("github_accounts").select(["id"]).where("id", "=", profile.id).executeTakeFirst();
  const fields = {
    login: profile.login,
    name: profile.name,
    avatar_url: profile.avatarUrl,
    token: encrypt(token),
    scopes: scopes === null ? null : scopes.join(","),
    updated_at: now,
  };
  await db.transaction().execute(async (trx) => {
    if (makeDefault) {
      await trx
        .updateTable("github_accounts")
        .set({ is_default: 0, updated_at: now })
        .where("is_default", "=", 1)
        .where("id", "!=", profile.id)
        .execute();
    }
    if (existing) {
      await trx
        .updateTable("github_accounts")
        .set({ ...fields, ...(makeDefault ? { is_default: 1 } : {}) })
        .where("id", "=", profile.id)
        .execute();
    } else {
      await trx
        .insertInto("github_accounts")
        .values({ id: profile.id, ...fields, is_default: makeDefault ? 1 : 0, created_at: now })
        .execute();
    }
  });
  return { replaced: Boolean(existing) };
}

/**
 * Adopt the legacy token, when no account holds it: ask GitHub whose it is
 * and store it as the default account. It was the default — the one token
 * every project used — until something wrote it there.
 */
export async function adoptLegacyToken(): Promise<AccountList["legacy"]> {
  const legacy = unadopted(await legacyToken(), await openAccounts());
  if (!legacy) return null;
  const who = await identifyToken(legacy);
  if (!who.ok) return who.invalid ? "invalid" : "unreachable";
  await upsertAccount(legacy, who, true);
  announce();
  return null;
}

/** The list, after an attempt at adopting the legacy token: what the GitHub page shows. */
export async function accountsForPage(): Promise<AccountList> {
  const legacy = await adoptLegacyToken();
  return { ...(await listGithubAccounts()), legacy };
}

/**
 * Drop a legacy token no account holds — the one GitHub no longer accepts,
 * when the operator says so. The legacy setting goes back to the default
 * account's token, or empty.
 */
export async function forgetLegacyToken(): Promise<void> {
  const fallback = defaultAccount(await openAccounts());
  await writeSharedSetting(LEGACY_SETTING, fallback?.secret ?? null);
  announce();
}

export type ConnectResult =
  | { ok: true; account: GithubAccountSummary; replaced: boolean }
  | { ok: false; status: number; error: string };

/**
 * Connect an account from a token. Adding the token of an account that is
 * already here replaces its token — that is how a token about to expire is
 * renewed. The first account is the default.
 */
export async function connectGithubAccount(rawToken: string): Promise<ConnectResult> {
  const token = rawToken.trim();
  if (!isTokenShaped(token)) {
    return { ok: false, status: 400, error: "Questo non sembra un token di GitHub: incolla solo il codice, ad esempio ghp_…" };
  }
  const who = await identifyToken(token);
  if (!who.ok) return who;

  // The token every project used until now becomes an account first, so it
  // goes on being used and the legacy setting is never written over with
  // nobody holding what was there. One GitHub refuses is dead: the new
  // default takes its place.
  const legacy = await adoptLegacyToken();
  if (legacy === "unreachable") {
    return { ok: false, status: 502, error: "GitHub non risponde sul token salvato in precedenza: riprova fra poco" };
  }

  // The first account is the default. A token added again for an account that
  // is here leaves its default flag as it was.
  const makeDefault = (await openAccounts()).every((a) => a.id === who.profile.id);
  const { replaced } = await upsertAccount(token, who, makeDefault);
  await mirrorDefault();
  announce();

  const list = await listGithubAccounts();
  const account = list.accounts.find((a) => a.id === who.profile.id);
  if (!account) return { ok: false, status: 500, error: "Account non salvato" };
  return { ok: true, account, replaced };
}

/** Make an account the default. False when it is not here. */
export async function setDefaultGithubAccount(id: string): Promise<boolean> {
  const db = await getDb();
  const now = nowIso();
  const found = await db.selectFrom("github_accounts").select("id").where("id", "=", id).executeTakeFirst();
  if (!found) return false;
  await db.transaction().execute(async (trx) => {
    await trx.updateTable("github_accounts").set({ is_default: 0, updated_at: now }).where("is_default", "=", 1).where("id", "!=", id).execute();
    await trx.updateTable("github_accounts").set({ is_default: 1, updated_at: now }).where("id", "=", id).execute();
  });
  await mirrorDefault();
  announce();
  return true;
}

/**
 * Remove an account. Its projects go back to automatic — the column is left
 * as it is, so connecting the account again brings their choice back. When it
 * was the default, the oldest of the others takes over.
 */
export async function removeGithubAccount(id: string): Promise<boolean> {
  const db = await getDb();
  const found = await db.selectFrom("github_accounts").select(["id", "is_default"]).where("id", "=", id).executeTakeFirst();
  if (!found) return false;
  await db.deleteFrom("github_accounts").where("id", "=", id).execute();
  await githubAccountTombstone(id);
  if (found.is_default === 1) {
    const next = defaultAccount(await openAccounts());
    if (next) await db.updateTable("github_accounts").set({ is_default: 1, updated_at: nowIso() }).where("id", "=", next.id).execute();
  }
  await mirrorDefault();
  announce();
  return true;
}

/** How many projects on this server chose each account, for the page to say before a removal. */
export async function projectsPerAccount(): Promise<Record<string, number>> {
  const db = await getDb();
  const counted = await db
    .selectFrom("projects")
    // The trash too: a project waiting there clones through the account again once restored.
    .select((eb) => ["github_account_id", eb.fn.count("id").as("n")])
    .where("github_account_id", "is not", null)
    .groupBy("github_account_id")
    .execute();
  const out: Record<string, number> = {};
  for (const row of counted) if (row.github_account_id) out[row.github_account_id] = Number(row.n);
  return out;
}
