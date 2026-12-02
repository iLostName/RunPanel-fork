import { nowIso } from "@/lib/db";
import { purgeDue, purgeOrder, restoredExpired, warnDue } from "@/lib/trash";
import { notify } from "../notify";
import { runPurge } from "./index";
import * as store from "./store";

/**
 * The trash's own round, on the Docker clean-up's timer and before the rest
 * of it (services/docker/gc.ts), every six hours: what is past its seven days
 * goes for good — databases first, see `purgeOrder` — what goes tomorrow is
 * said once, and a restored entry is forgotten after a day.
 *
 * A purge that fails leaves its entry in the trash with the reason and is
 * tried again at the next round; it is said once, the first time.
 */
export async function sweepTrash(now = Date.now()): Promise<{ purged: number; failed: number; warned: number }> {
  const result = { purged: 0, failed: 0, warned: 0 };
  const items = await store.listItems({ withRestored: true });

  for (const item of items) {
    if (restoredExpired(item, now)) await store.deleteItem(item.id);
  }
  // An entry whose rows went another way (deleted for good with their project) holds nothing.
  await store.forgetEmptyEntries();

  for (const item of purgeOrder(items.filter((candidate) => purgeDue(candidate, now)))) {
    // Taken meanwhile — restored, deleted by hand, or the database of a project purged just before.
    if (!(await store.claimItem(item.id, ["trashed", "failed"], "purging"))) continue;
    const saidBefore = item.error !== null;
    const outcome = await runPurge(item.id, null);
    if (outcome.ok) {
      result.purged++;
      continue;
    }
    result.failed++;
    if (!saidBefore) {
      await notify({
        key: "trash.expiring",
        kind: item.kind === "service" ? "service" : "project",
        name: item.name,
        purgeAfter: item.purge_after,
        error: outcome.error ?? "errore sconosciuto",
        ...(item.kind === "service" ? { serviceId: item.ref_id } : { projectId: item.ref_id }),
      }).catch(() => undefined);
    }
  }

  for (const item of items) {
    if (!warnDue(item, now)) continue;
    const current = await store.getItem(item.id);
    if (!current || !warnDue(current, now)) continue;
    await store.updateItem(item.id, { warned_at: nowIso() });
    result.warned++;
    await notify({
      key: "trash.expiring",
      kind: item.kind === "service" ? "service" : "project",
      name: item.name,
      purgeAfter: item.purge_after,
      error: null,
      ...(item.kind === "service" ? { serviceId: item.ref_id } : { projectId: item.ref_id }),
    }).catch(() => undefined);
  }

  if (result.purged + result.failed + result.warned > 0) {
    console.log(`[trash] Pulizia: ${result.purged} eliminati per sempre, ${result.failed} non riusciti, ${result.warned} avvisati`);
  }
  return result;
}
