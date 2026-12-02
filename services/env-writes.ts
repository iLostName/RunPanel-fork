import { NextResponse } from "next/server";
import { sql, type ExpressionBuilder, type Kysely } from "kysely";
import { getDb, nowIso, type Database } from "@/lib/db";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { generateId } from "@/lib/utils";
import type { Principal } from "@/lib/authz";
import { findCycle, parseValue, type EnvPair } from "@/lib/env-refs";
import { ENV_CHANGED_MESSAGE, envRevision, ifMatchAllows } from "@/lib/env-revision";
import {
  HISTORY_PURPOSE,
  decodeSnapshot,
  encodeSnapshot,
  hasChanges,
  isSealedEntry,
  planVersions,
  versionDiff,
  versionsToPrune,
  type HistoryEntry,
  type VersionChanges,
  type VersionReason,
} from "@/lib/env-history";
import type { Actor } from "./actor-label";
import { groupUsage, loadGroups, loadOwnVars, loadPreviewVars } from "./env-groups";
import { checkReferences, issuesResponse, type RefIssue } from "./env-ref-access";
import { hostGuardForGroup, readersText, usageFor } from "./env-group-guard";
import { loadSnapshot } from "./project-env";
import { forgetErrorValues } from "./errors/values-cache";

/**
 * The one place that writes variables: `env_vars`, `preview_env_vars` and
 * `env_group_vars`. `env-history-unit` reads every other source file and
 * fails on a write to them from anywhere else.
 *
 * A write replaces the whole list, as every save always has, and in the same
 * transaction reads the list it replaces, works out what changed and — only
 * when something did — records a version (`lib/env-history.ts`): who, when,
 * which names, and the whole new list sealed for the history. The first
 * change a list sees records the list as it was first, so that change can be
 * compared and undone too. The oldest versions go in the same transaction, so
 * nothing has to come by later to tidy up.
 *
 * Above that sit the saves the routes make — a project's variables, its
 * previews', a group's — with the checks that belong to them (references,
 * names other values read, the host rule for a group). A restore goes through
 * the very same functions: a version cannot put back a reference its restorer
 * could not have typed.
 */

type Db = Kysely<Database>;

/** Whose list. */
export type EnvOwner = { scope: "project"; projectId: string } | { scope: "previews"; projectId: string } | { scope: "group"; groupId: string };

/**
 * A variable to write: a value, encrypted on the way in, or a ciphertext kept
 * as it is — a row copied within this panel, or a value a version holds that
 * the panel could not decrypt.
 */
export type EnvInput = { key: string; value: string } | { key: string; sealed: string };

export interface WriteMeta {
  actor: Actor;
  reason: VersionReason;
  /** For a restore: the number of the version it puts back. */
  restoredFrom?: number | null;
  /**
   * The client's `If-Match` (lib/env-revision.ts): the list it read must be the
   * one this write replaces, or nothing is written (`EnvChangedError`).
   * Absent, a write is what it always was.
   */
  ifMatch?: "*" | readonly string[];
}

/** The list moved since the client read it: the write it asked for is not made. */
export class EnvChangedError extends Error {
  constructor() {
    super(ENV_CHANGED_MESSAGE);
    this.name = "EnvChangedError";
  }
}

export interface WriteResult {
  count: number;
  /** The number of the version this write recorded, or null when the list did not change. */
  version: number | null;
  changes: VersionChanges;
}

// --- rows ---------------------------------------------------------------------------

async function readRows(db: Db, owner: EnvOwner): Promise<{ key: string; value: string }[]> {
  if (owner.scope === "group") {
    return db.selectFrom("env_group_vars").select(["key", "value"]).where("group_id", "=", owner.groupId).orderBy("key").execute();
  }
  if (owner.scope === "previews") {
    return db.selectFrom("preview_env_vars").select(["key", "value"]).where("project_id", "=", owner.projectId).orderBy("key").execute();
  }
  return db.selectFrom("env_vars").select(["key", "value"]).where("project_id", "=", owner.projectId).orderBy("key").execute();
}

async function writeRows(db: Db, owner: EnvOwner, rows: readonly { key: string; value: string }[], now: string): Promise<void> {
  if (owner.scope === "group") {
    await db.deleteFrom("env_group_vars").where("group_id", "=", owner.groupId).execute();
    if (rows.length > 0) {
      await db
        .insertInto("env_group_vars")
        .values(rows.map((row) => ({ id: generateId(), group_id: owner.groupId, key: row.key, value: row.value, created_at: now })))
        .execute();
    }
    return;
  }
  if (owner.scope === "previews") {
    await db.deleteFrom("preview_env_vars").where("project_id", "=", owner.projectId).execute();
    if (rows.length > 0) {
      await db
        .insertInto("preview_env_vars")
        .values(rows.map((row) => ({ id: generateId(), project_id: owner.projectId, key: row.key, value: row.value, created_at: now })))
        .execute();
    }
    return;
  }
  await db.deleteFrom("env_vars").where("project_id", "=", owner.projectId).execute();
  if (rows.length > 0) {
    await db
      .insertInto("env_vars")
      .values(rows.map((row) => ({ id: generateId(), project_id: owner.projectId, key: row.key, value: row.value, created_at: now })))
      .execute();
  }
}

/**
 * The owner's row, written first: on Postgres that holds two saves of the same
 * list one after the other, so the second reads the list the first wrote and
 * numbers its version after it. A group's is the date it changed, as it always
 * was; a project's is left as it is. SQLite runs one transaction at a time.
 */
async function lockOwner(db: Db, owner: EnvOwner, now: string): Promise<void> {
  if (owner.scope === "group") {
    await db.updateTable("env_groups").set({ updated_at: now }).where("id", "=", owner.groupId).execute();
    return;
  }
  await db
    .updateTable("projects")
    .set((eb) => ({ updated_at: eb.ref("updated_at") }))
    .where("id", "=", owner.projectId)
    .execute();
}

/** A stored row as the history holds it: its value, or the ciphertext when this panel cannot read it. */
function entryOf(row: { key: string; value: string }): HistoryEntry {
  const value = tryDecrypt(row.value);
  return value === null ? { key: row.key, sealed: row.value } : { key: row.key, value };
}

function openInput(input: EnvInput): HistoryEntry {
  return "sealed" in input ? entryOf({ key: input.key, value: input.sealed }) : { key: input.key, value: input.value };
}

/** An owner's list as it is stored now, values decrypted where this panel can. */
export async function loadEntries(owner: EnvOwner): Promise<HistoryEntry[]> {
  return (await readRows(await getDb(), owner)).map(entryOf);
}

/** The newest version of a list, read with `db`: see `latestVersion` in services/env-history.ts. */
export async function latestVersionIn(db: Db, owner: EnvOwner): Promise<{ id: string; seq: number } | null> {
  const row = await db
    .selectFrom("env_versions")
    .select(["id", "seq"])
    .where(ownerFilter(owner))
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? { id: row.id, seq: Number(row.seq) } : null;
}

/**
 * A list's revision, the `ETag` of its `GET` (lib/env-revision.ts), read with
 * `db` — inside a write's transaction, the list that write is about to replace.
 *
 * The version first, the rows after: a write landing between the two then
 * leaves a revision older than the rows read, which only costs the client a
 * 412 and a fresh read. The other order could pair rows from before a write
 * with the version that write recorded, and let a stale list through.
 */
export async function listRevision(db: Db, owner: EnvOwner): Promise<string> {
  const latest = await latestVersionIn(db, owner);
  return envRevision(latest, await readRows(db, owner));
}

// --- versions ----------------------------------------------------------------------

/** The rows of `env_versions` that belong to one list. */
export function ownerFilter(owner: EnvOwner) {
  return (eb: ExpressionBuilder<Database, "env_versions">) =>
    owner.scope === "group"
      ? eb.and([eb("scope", "=", "group"), eb("group_id", "=", owner.groupId)])
      : eb.and([eb("scope", "=", owner.scope), eb("project_id", "=", owner.projectId)]);
}

/** A version's list, or null when it is sealed with a key this panel no longer has. */
export function openSnapshot(snapshot: string): HistoryEntry[] | null {
  const plain = tryDecrypt(snapshot, HISTORY_PURPOSE);
  return plain === null ? null : decodeSnapshot(plain);
}

async function emailOf(db: Db, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const user = await db.selectFrom("users").select("email").where("id", "=", userId).executeTakeFirst();
  return user?.email ?? null;
}

/**
 * The versions a write records (`planVersions`: the change, after the list as
 * it was when the history is empty), then the oldest past the limits gone.
 * Returns the number of the change's version, or null when nothing changed.
 */
async function recordVersions(db: Db, owner: EnvOwner, before: HistoryEntry[], after: HistoryEntry[], meta: WriteMeta, now: string): Promise<number | null> {
  const existing = await db
    .selectFrom("env_versions")
    .select(["id", "seq", sql<number>`length(snapshot)`.as("bytes")])
    .where(ownerFilter(owner))
    .orderBy("seq")
    .execute();
  const planned = planVersions(existing.length > 0 ? Number(existing[existing.length - 1].seq) : null, before, after, meta.reason);
  if (planned.length === 0) return null;

  const { actor } = meta;
  const author = actor.author !== undefined ? actor.author : await emailOf(db, actor.userId);
  const rows = planned.map((version) => {
    // Nobody wrote the list as it was: it is only where the history starts.
    const initial = version.reason === "initial";
    return {
      id: generateId(),
      scope: owner.scope,
      project_id: owner.scope === "group" ? null : owner.projectId,
      group_id: owner.scope === "group" ? owner.groupId : null,
      seq: version.seq,
      user_id: initial ? null : actor.userId,
      author: initial ? null : (author?.slice(0, 200) ?? null),
      reason: version.reason,
      restored_from: initial ? null : (meta.restoredFrom ?? null),
      added: JSON.stringify(version.changes.added),
      removed: JSON.stringify(version.changes.removed),
      changed: JSON.stringify(version.changes.changed),
      snapshot: encrypt(encodeSnapshot(version.list), HISTORY_PURPOSE),
      created_at: now,
    };
  });
  await db.insertInto("env_versions").values(rows).execute();

  const prune = versionsToPrune([
    ...existing.map((version) => ({ id: version.id, seq: Number(version.seq), bytes: Number(version.bytes) })),
    ...rows.map((version) => ({ id: version.id, seq: version.seq, bytes: version.snapshot.length })),
  ]);
  if (prune.length > 0) await db.deleteFrom("env_versions").where("id", "in", prune).execute();
  return rows[rows.length - 1].seq;
}

// --- writing -----------------------------------------------------------------------

/**
 * Replace an owner's whole list, recording a version when it changed. Inside
 * `db` when it is a transaction — an app installed or a backup restored write
 * their variables with the rest of the project, all or nothing — or in one of
 * its own.
 *
 * Every row is written again even when nothing changed, as saving always did;
 * only the version is skipped.
 */
export async function replaceVars(db: Db, owner: EnvOwner, vars: readonly EnvInput[], meta: WriteMeta): Promise<WriteResult> {
  const write = async (trx: Db): Promise<WriteResult> => {
    const now = nowIso();
    await lockOwner(trx, owner, now);
    // After the lock, so a save running at the same time is either all before
    // this check or all after it.
    if (meta.ifMatch !== undefined && !ifMatchAllows(meta.ifMatch, await listRevision(trx, owner))) {
      throw new EnvChangedError();
    }
    const before = (await readRows(trx, owner)).map(entryOf);
    const after = vars.map(openInput);
    await writeRows(
      trx,
      owner,
      vars.map((input) => ({ key: input.key, value: "sealed" in input ? input.sealed : encrypt(input.value) })),
      now
    );
    const changes = versionDiff(before, after);
    if (!hasChanges(changes)) return { count: vars.length, version: null, changes };
    return { count: vars.length, version: await recordVersions(trx, owner, before, after, meta, now), changes };
  };
  const result = await (db.isTransaction ? write(db) : db.transaction().execute(write));
  // A value just written is taken out of the apps' errors from the next one on.
  forgetErrorValues();
  return result;
}

/** A project's variables into a project just made from it: the ciphertext as it is, same panel, same key. */
export async function copyProjectVars(fromProjectId: string, toProjectId: string, actor: Actor): Promise<void> {
  const db = await getDb();
  const rows = await db.selectFrom("env_vars").select(["key", "value"]).where("project_id", "=", fromProjectId).execute();
  if (rows.length === 0) return;
  await replaceVars(db, { scope: "project", projectId: toProjectId }, rows.map((row) => ({ key: row.key, sealed: row.value })), { actor, reason: "copy" });
}

/** One version of a list as a move carries it to another server: opened, to be sealed again there. */
export interface MovedVersion {
  seq: number;
  user_id: string | null;
  author: string | null;
  reason: string;
  restored_from: number | null;
  added: string;
  removed: string;
  changed: string;
  entries: HistoryEntry[];
  created_at: string;
}

/**
 * A list with its history, for a move to another server (services/project-move):
 * the values and every version opened with this panel's key, to travel inside
 * the move's sealed package and be sealed again over there. A version this
 * panel cannot open stays behind: it could not be read here either.
 */
export async function exportForMove(owner: EnvOwner): Promise<{ vars: HistoryEntry[]; versions: MovedVersion[] }> {
  const db = await getDb();
  const [rows, versions] = await Promise.all([
    readRows(db, owner),
    db.selectFrom("env_versions").selectAll().where(ownerFilter(owner)).orderBy("seq").execute(),
  ]);
  const moved: MovedVersion[] = [];
  for (const version of versions) {
    const entries = openSnapshot(version.snapshot);
    if (!entries) continue;
    moved.push({
      seq: Number(version.seq),
      user_id: version.user_id,
      author: version.author,
      reason: version.reason,
      restored_from: version.restored_from === null ? null : Number(version.restored_from),
      added: version.added,
      removed: version.removed,
      changed: version.changed,
      entries,
      created_at: version.created_at,
    });
  }
  return { vars: rows.map(entryOf), versions: moved };
}

/**
 * A list arrived with a move, written as it was: each value sealed with this
 * panel's key, each version numbered as it was and sealed again for the
 * history. No version of its own — the list did not change, it moved — and
 * all of it in one transaction.
 */
export async function adoptFromMove(owner: EnvOwner, vars: readonly HistoryEntry[], versions: readonly MovedVersion[]): Promise<void> {
  const db = await getDb();
  await db.transaction().execute(async (trx) => {
    const now = nowIso();
    await writeRows(
      trx,
      owner,
      vars.map((entry) => ({ key: entry.key, value: isSealedEntry(entry) ? entry.sealed : encrypt(entry.value) })),
      now
    );
    await trx.deleteFrom("env_versions").where(ownerFilter(owner)).execute();
    const rows = versions
      .filter((version) => Number.isSafeInteger(version.seq) && version.seq > 0)
      .map((version) => ({
        id: generateId(),
        scope: owner.scope,
        project_id: owner.scope === "group" ? null : owner.projectId,
        group_id: owner.scope === "group" ? owner.groupId : null,
        seq: version.seq,
        user_id: version.user_id,
        author: version.author,
        reason: version.reason,
        restored_from: version.restored_from,
        added: version.added,
        removed: version.removed,
        changed: version.changed,
        snapshot: encrypt(encodeSnapshot(version.entries), HISTORY_PURPOSE),
        created_at: version.created_at,
      }));
    if (rows.length > 0) await trx.insertInto("env_versions").values(rows).execute();
  });
  forgetErrorValues();
}

/**
 * The variables of a list that goes away with its owner — a copy that did not
 * finish. No version: the history goes with the owner.
 */
export async function forgetVars(owner: EnvOwner): Promise<void> {
  await writeRows(await getDb(), owner, [], nowIso());
}

// --- the saves the routes make ------------------------------------------------------------

export type SaveOutcome =
  | {
      ok: true;
      count: number;
      /** Whether the list differs from what was stored. */
      changed: boolean;
      version: number | null;
      changes: VersionChanges;
      /** For a group: the projects the change reaches, to offer redeploying them. */
      affected?: number;
    }
  | { ok: false; response: NextResponse };

export interface SaveInput {
  principal: Principal;
  actor: Actor;
  vars: readonly EnvInput[];
  reason: "edit" | "restore";
  restoredFrom?: number;
  /** See `WriteMeta.ifMatch`: a 412 when the list moved since the client read it. */
  ifMatch?: "*" | readonly string[];
}

const refuse = (status: number, body: Record<string, unknown>): SaveOutcome => ({ ok: false, response: NextResponse.json(body, { status }) });

function refuseIssues(issues: readonly RefIssue[]): SaveOutcome {
  const { status, body } = issuesResponse(issues);
  return { ok: false, response: NextResponse.json(body, { status }) };
}

/** The values a check can read, and the names of those it cannot. */
function readable(vars: readonly EnvInput[]): { values: EnvPair[]; unreadable: string[] } {
  const values: EnvPair[] = [];
  const unreadable: string[] = [];
  for (const entry of vars.map(openInput)) {
    if (isSealedEntry(entry)) unreadable.push(entry.key);
    else values.push({ key: entry.key, value: entry.value });
  }
  return { values, unreadable };
}

/**
 * A project's own variables: `PUT /api/projects/{id}/env`, and a restore of
 * one of its versions. The caller has checked `env.write` and the host rule.
 */
export async function saveProjectVars(input: SaveInput & { projectId: string }): Promise<SaveOutcome> {
  const db = await getDb();
  const project = await db.selectFrom("projects").select("id").where("id", "=", input.projectId).executeTakeFirst();
  if (!project) return refuse(404, { error: "Progetto non trovato" });

  // References: written right, pointing at something that exists, and only
  // at what this account could read itself — checked for the ones that are
  // new, against the variables as they will be (services/env-ref-access.ts).
  const { values, unreadable } = readable(input.vars);
  const stored = await loadOwnVars(input.projectId);
  const snap = await loadSnapshot(input.projectId);
  snap.own = values;
  snap.ownUnreadable = unreadable;
  const issues = await checkReferences({
    principal: input.principal,
    values,
    before: stored.vars.map((v) => v.value),
    snap,
  });
  if (issues.length > 0) return refuseIssues(issues);

  let written: WriteResult;
  try {
    written = await replaceVars(db, { scope: "project", projectId: input.projectId }, input.vars, {
      actor: input.actor,
      reason: input.reason,
      restoredFrom: input.restoredFrom,
      ifMatch: input.ifMatch,
    });
  } catch (err) {
    if (err instanceof EnvChangedError) return refuse(412, { error: err.message, code: "env_changed" });
    throw err;
  }
  return { ok: true, ...written, changed: written.version !== null };
}

/**
 * "Variabili delle anteprime": `PUT /api/projects/{id}/previews/env`, and a
 * restore. The same rules as the project's own variables.
 */
export async function savePreviewVars(input: SaveInput & { projectId: string }): Promise<SaveOutcome> {
  const db = await getDb();
  if (!(await db.selectFrom("projects").select("id").where("id", "=", input.projectId).executeTakeFirst())) {
    return refuse(404, { error: "Progetto non trovato" });
  }
  const { values } = readable(input.vars);
  const stored = await loadPreviewVars(input.projectId);
  const issues = await checkReferences({
    principal: input.principal,
    values,
    before: stored.vars.map((v) => v.value),
    snap: await loadSnapshot(input.projectId),
  });
  if (issues.length > 0) return refuseIssues(issues);

  const written = await replaceVars(db, { scope: "previews", projectId: input.projectId }, input.vars, {
    actor: input.actor,
    reason: input.reason,
    restoredFrom: input.restoredFrom,
  });
  return { ok: true, ...written, changed: written.version !== null };
}

/**
 * A group's variables: `PUT /api/env-groups/{id}/vars`, and a restore.
 *
 * Refused, before anything is written:
 * - a reference written wrong, to something missing, to something the writer
 *   could not read, or one that closes a loop;
 * - removing a name another group or a project still reads by reference;
 * - without "Accesso all'host", any change reaching a project that runs on
 *   the host.
 * The caller has checked the Variabili condivise permission.
 */
export async function saveGroupVars(input: SaveInput & { groupId: string }): Promise<SaveOutcome> {
  const groups = await loadGroups();
  const group = groups.find((g) => g.id === input.groupId);
  if (!group) return refuse(404, { error: "Gruppo non trovato" });
  const owner: EnvOwner = { scope: "group", groupId: group.id };
  const { values: vars, unreadable } = readable(input.vars);

  const changed = hasChanges(versionDiff(await loadEntries(owner), input.vars.map(openInput)));
  const usage = await groupUsage(group, groups);
  if (changed) {
    const noHost = await hostGuardForGroup(input.principal, usage);
    if (noHost) return { ok: false, response: noHost };
  }

  // A name somebody reads by reference cannot go: their deploy would stop on it.
  const after = new Set(input.vars.map((v) => v.key));
  for (const key of [...group.vars.map((v) => v.key), ...group.unreadable]) {
    if (after.has(key)) continue;
    const readers = usage.readers.get(key) ?? [];
    if (readers.length > 0) {
      return refuse(409, {
        error: `${key} è usata nei riferimenti ${await readersText(input.principal, readers)}: toglila prima da lì, o il prossimo deploy di chi la usa si fermerà.`,
        code: "var_referenced",
      });
    }
  }

  // Checked against the group as it will be, so a reference to a name added
  // in this same save resolves, and one to a name removed in it does not.
  const snap = await loadSnapshot("");
  snap.groups = snap.groups.map((g) => (g.id === group.id ? { ...g, vars, unreadable } : g));
  const readsItself = (value: string) => parseValue(value).refs.some((ref) => ref.kind === "shared" && ref.group === group.name);
  const issues = await checkReferences({
    principal: input.principal,
    values: vars,
    before: group.vars.map((v) => v.value),
    snap,
    groupName: group.name,
    alwaysResolve: readsItself,
  });

  // A loop through another group is only visible with every group in view.
  if (issues.length === 0) {
    const cycle = findCycle(snap.groups);
    const mine = cycle?.find((node) => node.startsWith(`${group.name}.`));
    if (cycle && mine) {
      const key = mine.slice(group.name.length + 1);
      const index = vars.findIndex((v) => v.key === key);
      issues.push({
        index: Math.max(0, index),
        key,
        forbidden: false,
        message: `La variabile ${key} del gruppo «${group.name}» chiude un riferimento circolare: ${cycle.join(" → ")}.`,
      });
    }
  }
  if (issues.length > 0) return refuseIssues(issues);

  const written = await replaceVars(await getDb(), owner, input.vars, {
    actor: input.actor,
    reason: input.reason,
    restoredFrom: input.restoredFrom,
  });
  const view = await usageFor(input.principal, usage);
  return { ok: true, ...written, changed, affected: view.attached.length + view.referencing.length + view.hidden };
}

// --- restoring ------------------------------------------------------------------------------

export type RestoreOutcome =
  | (Extract<SaveOutcome, { ok: true }> & { from: number })
  | { ok: false; response: NextResponse };

/**
 * Put a list back as it was after one of its versions: decrypted, then saved
 * like any save, with every check of the scope's save, as a new version that
 * says which one it restored. The caller has checked what the scope's save
 * asks of it (`env.write` and the host rule for a project, the permission for
 * a group).
 */
export async function restoreVersion(input: { owner: EnvOwner; versionId: string; principal: Principal; actor: Actor }): Promise<RestoreOutcome> {
  const db = await getDb();
  const row = await db
    .selectFrom("env_versions")
    .select(["seq", "snapshot"])
    .where("id", "=", input.versionId)
    .where(ownerFilter(input.owner))
    .executeTakeFirst();
  if (!row) return { ok: false, response: NextResponse.json({ error: "Versione non trovata" }, { status: 404 }) };
  const vars = openSnapshot(row.snapshot);
  if (!vars) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Questa versione è cifrata con un'altra chiave del pannello: non si può ripristinare.", code: "version_unreadable" },
        { status: 409 }
      ),
    };
  }

  const save: SaveInput = { principal: input.principal, actor: input.actor, vars, reason: "restore", restoredFrom: row.seq };
  const { owner } = input;
  const outcome =
    owner.scope === "group"
      ? await saveGroupVars({ ...save, groupId: owner.groupId })
      : owner.scope === "previews"
        ? await savePreviewVars({ ...save, projectId: owner.projectId })
        : await saveProjectVars({ ...save, projectId: owner.projectId });
  if (!outcome.ok) return outcome;
  return { ...outcome, changed: outcome.version !== null, from: row.seq };
}
