/**
 * The copy of production's data under way on this server, if any: one at a
 * time, like a restore. On `globalThis`, because route modules and the boot
 * are bundled apart and a module-level variable would be several.
 *
 * No imports, so a restore can ask without loading the copy's machinery.
 */

interface ActiveCopy {
  id: string;
  controller: AbortController;
  /** Set once the destination has been touched: from then on a stop empties it. */
  touched: boolean;
}

const globalRef = globalThis as typeof globalThis & { __runpanelDataCopy?: ActiveCopy | null };

export function activeDataCopy(): ActiveCopy | null {
  return globalRef.__runpanelDataCopy ?? null;
}

export function activeDataCopyId(): string | null {
  return globalRef.__runpanelDataCopy?.id ?? null;
}

/** Claim the server for one copy; false when another holds it. Synchronous, so two starts cannot both pass. */
export function claimDataCopy(id: string): AbortController | null {
  if (globalRef.__runpanelDataCopy) return null;
  const controller = new AbortController();
  globalRef.__runpanelDataCopy = { id, controller, touched: false };
  return controller;
}

export function markTouched(id: string): void {
  if (globalRef.__runpanelDataCopy?.id === id) globalRef.__runpanelDataCopy.touched = true;
}

export function releaseDataCopy(id: string): void {
  if (globalRef.__runpanelDataCopy?.id === id) globalRef.__runpanelDataCopy = null;
}

export const DATA_COPY_BUSY_MESSAGE = "C'è una copia dei dati di produzione in corso su questo server: aspetta che finisca.";
