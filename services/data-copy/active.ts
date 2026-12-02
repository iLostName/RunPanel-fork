/**
 * The copy of production's data under way on this server, if any: one at a
 * time, like a restore. On `globalThis`, because route modules and the boot
 * are bundled apart and a module-level variable would be several.
 *
 * It also says which databases the copy holds, so that nothing moves them
 * underneath it: a destination linked to another project while it is being
 * written would be someone else's database by the time it is emptied.
 *
 * No imports, so a restore and the routes of a database can ask without
 * loading the copy's machinery.
 */

interface ActiveCopy {
  id: string;
  controller: AbortController;
  /** Set once the destination has been touched: from then on a stop empties it. */
  touched: boolean;
  /** Set once the destination holds the whole copy, checked: a stop can no longer undo it. */
  finishing: boolean;
  /** The source's and the destination's ids. */
  services: string[];
}

const globalRef = globalThis as typeof globalThis & { __runpanelDataCopy?: ActiveCopy | null };

export function activeDataCopy(): ActiveCopy | null {
  return globalRef.__runpanelDataCopy ?? null;
}

export function activeDataCopyId(): string | null {
  return globalRef.__runpanelDataCopy?.id ?? null;
}

/** Claim the server for one copy; null when another holds it. Synchronous, so two starts cannot both pass. */
export function claimDataCopy(id: string, services: string[]): AbortController | null {
  if (globalRef.__runpanelDataCopy) return null;
  const controller = new AbortController();
  globalRef.__runpanelDataCopy = { id, controller, touched: false, finishing: false, services: [...services] };
  return controller;
}

export function markTouched(id: string): void {
  if (globalRef.__runpanelDataCopy?.id === id) globalRef.__runpanelDataCopy.touched = true;
}

export function markFinishing(id: string): void {
  if (globalRef.__runpanelDataCopy?.id === id) globalRef.__runpanelDataCopy.finishing = true;
}

export function releaseDataCopy(id: string): void {
  if (globalRef.__runpanelDataCopy?.id === id) globalRef.__runpanelDataCopy = null;
}

/** Whether the copy under way reads from or writes into this database. */
export function dataCopyHolds(serviceId: string): boolean {
  return globalRef.__runpanelDataCopy?.services.includes(serviceId) ?? false;
}

export const DATA_COPY_BUSY_MESSAGE = "C'è una copia dei dati di produzione in corso su questo server: aspetta che finisca.";

/** What a database answers while a copy holds it, to a change of its project or a delete. */
export const DATA_COPY_HOLDS_MESSAGE = "Una copia dei dati di produzione sta usando questo database: aspetta che finisca, o annullala.";
