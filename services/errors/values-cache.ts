/**
 * The values of a project's variables, read to take them out of its app's
 * errors (`redactValues`, services/errors/ingest.ts): kept at most a minute,
 * so a burst of errors does not decrypt every variable each time, and
 * forgotten whenever a variable is written (services/env-writes.ts), so a
 * secret just added is never one minute late.
 *
 * Its own file, with nothing in it but the map: the writer of the variables
 * imports it without pulling in the ingest.
 */

const globalRef = globalThis as typeof globalThis & {
  __runpanelErrorValues?: Map<string, { values: string[]; at: number }>;
};

export function errorValuesCache(): Map<string, { values: string[]; at: number }> {
  return (globalRef.__runpanelErrorValues ??= new Map());
}

export function forgetErrorValues(): void {
  globalRef.__runpanelErrorValues?.clear();
}
