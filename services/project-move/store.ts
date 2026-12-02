import { encrypt, tryDecrypt } from "@/lib/crypto";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectMovesTable } from "@/lib/db/schema";
import { inMaintenanceWindow, isActiveState, isMoveStep, moveBackupPinned, type MoveStep } from "@/lib/project-move";
import { itemHolding } from "../trash/store";

/**
 * The moves' rows (migration 074): reading and writing `project_moves`, the
 * journal sealed for "project-move", and `projects.move_id`. The work is
 * `source.ts` on the server a project leaves and `target.ts` on the one it
 * arrives at.
 */

export type MoveRow = ProjectMovesTable;

const PURPOSE = "project-move";

export async function getMove(id: string): Promise<MoveRow | null> {
  const db = await getDb();
  return (await db.selectFrom("project_moves").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

/** The move under way for a project here, either way, or null. */
export async function activeMoveOf(projectId: string): Promise<MoveRow | null> {
  const db = await getDb();
  return (
    (await db
      .selectFrom("project_moves")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("finished_at", "is", null)
      .executeTakeFirst()) ?? null
  );
}

/** The last move of a project here, finished or not: what its page shows. */
export async function latestMoveOf(projectId: string, direction?: "out" | "in"): Promise<MoveRow | null> {
  const db = await getDb();
  let query = db.selectFrom("project_moves").selectAll().where("project_id", "=", projectId);
  if (direction) query = query.where("direction", "=", direction);
  return (await query.orderBy("started_at", "desc").limit(1).executeTakeFirst()) ?? null;
}

/** What a project's page and the lists say of a move under way: which way, with whom, where it is. */
export interface MoveSummary {
  id: string;
  direction: "out" | "in";
  memberId: string;
  memberName: string;
  step: string;
  state: string;
}

export function summaryOf(move: MoveRow): MoveSummary {
  return {
    id: move.id,
    direction: move.direction === "in" ? "in" : "out",
    memberId: move.member_id,
    memberName: move.member_name,
    step: move.step,
    state: move.state,
  };
}

/** The moves under way, by project: one read for a whole list. */
export async function activeSummaries(): Promise<Map<string, MoveSummary>> {
  return new Map((await activeMoves()).map((move) => [move.project_id, summaryOf(move)]));
}

/** Every move under way on this server. */
export async function activeMoves(): Promise<MoveRow[]> {
  const db = await getDb();
  return db.selectFrom("project_moves").selectAll().where("finished_at", "is", null).orderBy("started_at", "asc").execute();
}

export async function insertMove(row: MoveRow): Promise<void> {
  const db = await getDb();
  await db.insertInto("project_moves").values(row).execute();
}

export async function updateMove(id: string, patch: Partial<Omit<MoveRow, "id">>): Promise<void> {
  const db = await getDb();
  await db.updateTable("project_moves").set({ ...patch, heartbeat_at: nowIso() }).where("id", "=", id).execute();
}

/** The journal, sealed: what it holds names servers, ids, a password. */
export function sealJournal(journal: unknown): string {
  return encrypt(JSON.stringify(journal), PURPOSE);
}

/** The journal, or null when it cannot be opened (the panel's key changed). */
export function openJournal<T>(row: Pick<MoveRow, "journal">): T | null {
  if (!row.journal) return null;
  const plain = tryDecrypt(row.journal, PURPOSE);
  if (plain === null) return null;
  try {
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

/** Point a project at the move that holds it, or let it go. */
export async function setProjectMove(projectId: string, moveId: string | null): Promise<void> {
  const db = await getDb();
  await db.updateTable("projects").set({ move_id: moveId, updated_at: nowIso() }).where("id", "=", projectId).execute();
}

/**
 * The pins of the backups the moves of these projects took, as
 * `moveBackupPinned` says: kept while a move runs or the copy it left waits in
 * the trash, dropped once it is undone, purged or restored. Only the pin: the
 * archive is never deleted here. A trash entry counts for the move that made
 * it — put in between its start and its end — and only one left by a move.
 */
export async function syncMoveBackupPins(projectIds: readonly string[]): Promise<number> {
  if (projectIds.length === 0) return 0;
  const db = await getDb();
  const moves = await db.selectFrom("project_moves").selectAll().where("direction", "=", "out").where("project_id", "in", [...projectIds]).execute();
  let changed = 0;
  for (const move of moves) {
    const runId = openJournal<{ export?: { runId?: string } }>(move)?.export?.runId;
    if (!runId) continue;
    const held = await itemHolding("project", move.project_id);
    const own = held && held.reason === "moved" && held.trashed_at >= move.started_at && (!move.finished_at || held.trashed_at <= move.finished_at) ? held : null;
    const pinned = moveBackupPinned({ moveState: move.state, trashState: own?.state ?? null }) ? 1 : 0;
    const result = await db
      .updateTable("backup_runs")
      .set({ pinned })
      .where("id", "=", runId)
      .where("trigger", "=", "move")
      .where("pinned", "!=", pinned)
      .executeTakeFirst();
    changed += Number(result.numUpdatedRows ?? 0);
  }
  return changed;
}

/** The same for every move this server drove that has ended: at boot, so a restart between a purge and its unpin leaves no pin behind. */
export async function syncEndedMoveBackupPins(): Promise<number> {
  const db = await getDb();
  const rows = await db.selectFrom("project_moves").select("project_id").distinct().where("direction", "=", "out").where("finished_at", "is not", null).execute();
  return syncMoveBackupPins(rows.map((row) => row.project_id));
}

/**
 * A move of this server whose site is in its maintenance window: the backup
 * scheduler skips its turn meanwhile, so a nightly does not land on the disk
 * and the line the archive is crossing.
 */
export async function moveWindowOpen(): Promise<boolean> {
  for (const move of await activeMoves()) {
    if (move.direction !== "out" || !isActiveState(move.state) || !isMoveStep(move.step)) continue;
    const journal = openJournal<{ window?: unknown; switched?: { done?: boolean } }>(move);
    if (journal?.window && inMaintenanceWindow(move.step as MoveStep, journal.switched?.done === true)) return true;
  }
  return false;
}
