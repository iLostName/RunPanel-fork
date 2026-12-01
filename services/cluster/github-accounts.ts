import { canonicalGithubAccounts, mergeGithubAccounts, type GithubAccountSet } from "@/lib/cluster-directory";
import { sha256Hex } from "@/lib/cluster-sign";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { getDb } from "@/lib/db";
import { clusterState } from "./state";

/**
 * The connected GitHub accounts as this install holds them, and how another
 * member's copy is folded in. The merge rules are in lib/cluster-directory.ts,
 * which also says why the accounts travel apart from the directory.
 *
 * Tokens leave in the clear, like the shared settings of the directory, over
 * the members' signed channel; each member encrypts them with its own key. A
 * row this install cannot decrypt — written under a secret it no longer has —
 * is left out of what it sends: it is of no use to anyone, and the copy the
 * other side holds will replace it.
 */

export async function localGithubAccountSet(): Promise<GithubAccountSet> {
  const db = await getDb();
  const [rows, tombstones] = await Promise.all([
    db.selectFrom("github_accounts").selectAll().execute(),
    db.selectFrom("cluster_tombstones").select(["id", "deleted_at"]).where("kind", "=", "github_account").execute(),
  ]);
  const accounts: GithubAccountSet["accounts"] = [];
  for (const row of rows) {
    const token = tryDecrypt(row.token);
    if (token) accounts.push({ ...row, token });
  }
  return { accounts, tombstones };
}

export async function githubAccountsHash(set?: GithubAccountSet): Promise<string> {
  return sha256Hex(canonicalGithubAccounts(set ?? (await localGithubAccountSet())));
}

/** Fold another member's copy into ours and return where both now stand. */
export async function applyGithubAccountSet(remote: GithubAccountSet): Promise<GithubAccountSet> {
  const plan = mergeGithubAccounts(await localGithubAccountSet(), remote);
  const db = await getDb();
  await db.transaction().execute(async (trx) => {
    for (const id of plan.remove) {
      await trx.deleteFrom("github_accounts").where("id", "=", id).execute();
    }
    for (const account of plan.upsert) {
      const row = { ...account, token: encrypt(account.token) };
      await trx
        .insertInto("github_accounts")
        .values(row)
        .onConflict((oc) =>
          oc.column("id").doUpdateSet({
            login: row.login,
            name: row.name,
            avatar_url: row.avatar_url,
            token: row.token,
            scopes: row.scopes,
            is_default: row.is_default,
            created_at: row.created_at,
            updated_at: row.updated_at,
          })
        )
        .execute();
    }
    for (const t of plan.tombstones) {
      await trx
        .insertInto("cluster_tombstones")
        .values({ kind: "github_account", id: t.id, deleted_at: t.deleted_at })
        .onConflict((oc) => oc.columns(["kind", "id"]).doUpdateSet({ deleted_at: t.deleted_at }))
        .execute();
    }
  });
  return plan.result;
}

/**
 * Note that an account was removed here, so no other copy brings it back
 * unless it is added again afterwards. Nothing to note in solo mode.
 */
export async function githubAccountTombstone(id: string): Promise<void> {
  if (!(await clusterState())) return;
  const db = await getDb();
  const deleted_at = new Date().toISOString();
  await db
    .insertInto("cluster_tombstones")
    .values({ kind: "github_account", id, deleted_at })
    .onConflict((oc) => oc.columns(["kind", "id"]).doUpdateSet({ deleted_at }))
    .execute();
}
