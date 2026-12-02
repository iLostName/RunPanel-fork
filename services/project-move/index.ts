import { reconcileOutgoing } from "./source";
import { syncEndedMoveBackupPins } from "./store";
import { reconcileIncoming } from "./target";

/**
 * Moving a project to another server of the cluster (lib/project-move.ts).
 *
 *   source.ts   the server it leaves, which drives the move
 *   target.ts   the server it arrives at, which answers
 *   package.ts  what crosses before the data: the configuration, sealed
 *   remote.ts   the signed calls from one to the other
 *   store.ts    the rows of both sides
 */

/**
 * At boot, before anything else runs: a move this server was driving is
 * paused, with a notification — a person decides, and inside the maintenance
 * window ten minutes with no decision take it back. A job the other side was
 * running for a move is marked interrupted, so the step is asked again. The
 * pins of the moves' backups are put right: one whose copy left the trash
 * while the process stopped is no longer held for ever.
 * Correctness rather than a chore: not behind the schedulers' flag.
 */
export async function reconcileMoves(): Promise<{ paused: number; interrupted: number }> {
  const paused = await reconcileOutgoing();
  const interrupted = await reconcileIncoming();
  await syncEndedMoveBackupPins().catch(() => 0);
  return { paused, interrupted };
}
