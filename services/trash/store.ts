import { encrypt, tryDecrypt } from "@/lib/crypto";
import { getDb, nowIso } from "@/lib/db";
import type { TrashItemsTable } from "@/lib/db/schema";
import {
  TRASH_PURPOSE,
  decodeSnapshot,
  encodeSnapshot,
  inTrash,
  parseMembers,
  type TrashKind,
  type TrashMembers,
  type TrashSnapshot,
} from "@/lib/trash";

/**
 * The trash's rows (migration 072): reading and writing `trash_items`, and
 * the snapshot sealed for "trash". The work itself is `services/trash/index.ts`.
 */

export type TrashItem = TrashItemsTable;

export async function getItem(id: string): Promise<TrashItem | null> {
  const db = await getDb();
  return (await db.selectFrom("trash_items").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

/** Every entry still in the trash, newest first; `restored` ones too when asked. */
export async function listItems(opts: { withRestored?: boolean } = {}): Promise<TrashItem[]> {
  const db = await getDb();
  const rows = await db.selectFrom("trash_items").selectAll().orderBy("trashed_at", "desc").execute();
  return opts.withRestored ? rows : rows.filter((row) => inTrash(row.state));
}

/**
 * The entry that holds a project or a database, as its own or as a member —
 * a staging copy is in its production's entry, a database deleted together
 * with its project in the project's.
 */
export async function itemHolding(kind: TrashKind, id: string): Promise<TrashItem | null> {
  for (const item of await listItems()) {
    const members = parseMembers(item.members);
    if ((item.kind === kind && item.ref_id === id) || (kind === "project" ? members.projects : members.services).includes(id)) return item;
  }
  return null;
}

/**
 * Entries whose rows are all gone — a staging in the trash deleted for good
 * with its production, a database taken by its project's delete — are
 * forgotten: listed, they would promise to bring back nothing.
 */
export async function forgetEmptyEntries(): Promise<number> {
  const db = await getDb();
  let forgotten = 0;
  for (const item of await listItems()) {
    if (item.state !== "trashed" && item.state !== "failed") continue;
    const members = parseMembers(item.members);
    const projectIds = item.kind === "project" ? (members.projects.length > 0 ? members.projects : [item.ref_id]) : [];
    const serviceIds = item.kind === "service" ? [item.ref_id] : [];
    const [projects, services] = await Promise.all([
      projectIds.length > 0 ? db.selectFrom("projects").select("id").where("id", "in", projectIds).execute() : [],
      serviceIds.length > 0 ? db.selectFrom("services").select("id").where("id", "in", serviceIds).execute() : [],
    ]);
    if (projects.length + services.length > 0) continue;
    await deleteItem(item.id);
    forgotten++;
  }
  return forgotten;
}

/** The room the trash takes, as measured: what «disk.low» adds a line about. */
export async function trashBytes(): Promise<number> {
  return (await listItems()).reduce((sum, item) => sum + (item.bytes ?? 0), 0);
}

export async function updateItem(id: string, patch: Partial<Omit<TrashItem, "id">>): Promise<void> {
  const db = await getDb();
  await db.updateTable("trash_items").set({ ...patch, updated_at: nowIso() }).where("id", "=", id).execute();
}

/** Move to `to` only from one of `from`: a second request for the same entry finds it taken. */
export async function claimItem(id: string, from: readonly string[], to: string): Promise<boolean> {
  const db = await getDb();
  const result = await db
    .updateTable("trash_items")
    .set({ state: to, error: null, updated_at: nowIso() })
    .where("id", "=", id)
    .where("state", "in", [...from])
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

export async function deleteItem(id: string): Promise<void> {
  const db = await getDb();
  await db.deleteFrom("trash_items").where("id", "=", id).execute();
}

export function sealSnapshot(snapshot: TrashSnapshot): string {
  return encrypt(encodeSnapshot(snapshot), TRASH_PURPOSE);
}

/** The snapshot, or an empty one when it cannot be opened: the entry still restores, with less put back. */
export function openSnapshot(item: Pick<TrashItem, "snapshot">): TrashSnapshot {
  const plain = item.snapshot ? tryDecrypt(item.snapshot, TRASH_PURPOSE) : null;
  return decodeSnapshot(plain) ?? { projects: [], services: [] };
}

export function membersOf(item: Pick<TrashItem, "members">): TrashMembers {
  return parseMembers(item.members);
}

/** Outcome lines as stored. */
export function outcomeOf(item: Pick<TrashItem, "outcome">): string[] {
  try {
    const parsed = JSON.parse(item.outcome ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === "string") : [];
  } catch {
    return [];
  }
}

/** What was kept, measured in the background: the expert view of an entry. */
export interface KeptParts {
  containers: string[];
  volumes: { name: string; bytes: number | null }[];
  images: { ref: string; bytes: number | null }[];
  checkoutBytes: number | null;
  ports: number[];
  slugs: string[];
  measuredAt: string;
}
