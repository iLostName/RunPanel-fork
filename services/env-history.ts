import { NextResponse, type NextRequest } from "next/server";
import { getDb, rowCount } from "@/lib/db";
import { changeViews, isVersionReason, type VersionChanges, type VersionDetail, type VersionSummary } from "@/lib/env-history";
import { loadEntries, openSnapshot, ownerFilter, type EnvOwner } from "./env-writes";

/**
 * Reading the history of a list of variables: the versions, one version
 * opened, and emptying it. Versions are written by `services/env-writes.ts`
 * and nowhere else.
 *
 * The list holds names only. Values leave only in a version opened with
 * `reveal`, which the routes grant to whoever may see the list's values today
 * (`env.reveal` on a project, the Variabili condivise permission for a
 * group), and never into a cache.
 */

const SUMMARY_COLUMNS = ["id", "seq", "created_at", "author", "reason", "restored_from", "added", "removed", "changed"] as const;

function names(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

function summaryOf(row: {
  id: string;
  seq: number;
  created_at: string;
  author: string | null;
  reason: string;
  restored_from: number | null;
  added: string;
  removed: string;
  changed: string;
}): VersionSummary {
  return {
    id: row.id,
    seq: Number(row.seq),
    at: row.created_at,
    author: row.author,
    reason: isVersionReason(row.reason) ? row.reason : "edit",
    restoredFrom: row.restored_from === null ? null : Number(row.restored_from),
    added: names(row.added),
    removed: names(row.removed),
    changed: names(row.changed),
  };
}

/** Every version of a list, newest first. */
export async function listVersions(owner: EnvOwner): Promise<VersionSummary[]> {
  const db = await getDb();
  const rows = await db.selectFrom("env_versions").select(SUMMARY_COLUMNS).where(ownerFilter(owner)).orderBy("seq", "desc").execute();
  return rows.map(summaryOf);
}

/**
 * One version: what it changed from the version before it, or — `current` —
 * what putting it back would change now. Values masked unless `reveal`.
 */
export async function versionDetail(
  owner: EnvOwner,
  versionId: string,
  opts: { reveal: boolean; against: "previous" | "current" }
): Promise<VersionDetail | null> {
  const db = await getDb();
  const row = await db.selectFrom("env_versions").selectAll().where("id", "=", versionId).where(ownerFilter(owner)).executeTakeFirst();
  if (!row) return null;
  const version = summaryOf(row);
  const recorded: VersionChanges = { added: version.added, removed: version.removed, changed: version.changed };
  const list = openSnapshot(row.snapshot);
  const base = {
    version,
    against: opts.against,
    readable: list !== null,
    revealed: opts.reveal,
    keys: list ? list.map((entry) => entry.key).sort((a, b) => a.localeCompare(b)) : null,
  };

  // Sealed with a key this panel no longer has: what the row recorded, names only.
  if (!list) {
    return { ...base, revealed: false, beforeKnown: false, changes: opts.against === "previous" ? changeViews(null, [], false, recorded) : [] };
  }
  if (opts.against === "current") {
    return { ...base, beforeKnown: true, changes: changeViews(await loadEntries(owner), list, opts.reveal) };
  }
  // The list as it was before the first change: nothing before it to compare with.
  if (version.reason === "initial") return { ...base, beforeKnown: true, changes: [] };

  const previous = await db
    .selectFrom("env_versions")
    .select("snapshot")
    .where(ownerFilter(owner))
    .where("seq", "<", version.seq)
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  const before = previous ? openSnapshot(previous.snapshot) : null;
  if (before) return { ...base, beforeKnown: true, changes: changeViews(before, list, opts.reveal) };
  // The version before it has left the history: the names it recorded, and
  // the old values only where there was none.
  return {
    ...base,
    beforeKnown: recorded.changed.length + recorded.removed.length === 0,
    changes: changeViews(null, list, opts.reveal, recorded),
  };
}

/** Empty a list's history. The variables stay as they are. */
export async function clearHistory(owner: EnvOwner): Promise<number> {
  const db = await getDb();
  return rowCount(await db.deleteFrom("env_versions").where(ownerFilter(owner)).executeTakeFirst());
}

/**
 * The newest version of a list: its `id` changes with every write that
 * changes the list, and with nothing else — what a client can compare to know
 * whether the list moved since it read it. Null before the first version.
 * Not `seq` alone: emptying the history starts the numbers again.
 */
export async function latestVersion(owner: EnvOwner): Promise<{ id: string; seq: number } | null> {
  const db = await getDb();
  const row = await db.selectFrom("env_versions").select(["id", "seq"]).where(ownerFilter(owner)).orderBy("seq", "desc").limit(1).executeTakeFirst();
  return row ? { id: row.id, seq: Number(row.seq) } : null;
}

/** A group's name, or null when there is no such group. */
export async function groupName(groupId: string): Promise<string | null> {
  const db = await getDb();
  const group = await db.selectFrom("env_groups").select("name").where("id", "=", groupId).executeTakeFirst();
  return group?.name ?? null;
}

// --- answers --------------------------------------------------------------------------

/** `GET …/history`: names only, but kept out of caches like the variables themselves. */
export async function historyListResponse(owner: EnvOwner): Promise<NextResponse> {
  return NextResponse.json({ versions: await listVersions(owner) }, { headers: { "Cache-Control": "no-store" } });
}

/** `GET …/history/{versionId}`: values only with `?reveal=true` and `mayReveal`, never cached. */
export async function historyDetailResponse(
  owner: EnvOwner,
  versionId: string,
  request: NextRequest,
  mayReveal: boolean
): Promise<NextResponse> {
  const query = request.nextUrl.searchParams;
  const detail = await versionDetail(owner, versionId, {
    reveal: query.get("reveal") === "true" && mayReveal,
    against: query.get("against") === "current" ? "current" : "previous",
  });
  if (!detail) return NextResponse.json({ error: "Versione non trovata" }, { status: 404 });
  return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
}
