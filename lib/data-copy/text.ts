/**
 * What a copy says: its steps, its estimate, its outcome in one sentence, and
 * the limits it keeps. The server and the pages say the same words.
 *
 * Imports only `lib/format.ts`, which has none.
 */

import { formatBytes, formatCount } from "../format";
import type { CopyAction } from "./rules";

export const COPY_STATUSES = ["running", "success", "failed", "cancelled"] as const;
export type CopyStatus = (typeof COPY_STATUSES)[number];

/**
 * The steps, in order. `check` happens before anything is read; `prepare`
 * stops the environment's app and waits for its connections, touching
 * nothing; `write` begins right before the destination is touched — what a
 * restart of the panel empties — and `restart` once it holds the whole copy.
 */
export const COPY_PHASES = ["check", "dump", "transform", "prepare", "write", "restart", "done"] as const;
export type CopyPhase = (typeof COPY_PHASES)[number];

export function isCopyPhase(value: unknown): value is CopyPhase {
  return typeof value === "string" && (COPY_PHASES as readonly string[]).includes(value);
}

/** «lo staging», «l'anteprima», and what agrees with them. */
export function environmentNoun(kind: string | null): { the: string; The: string; inThe: string; stopped: string } {
  return kind === "preview"
    ? { the: "l'anteprima", The: "L'anteprima", inThe: "nell'anteprima", stopped: "ferma" }
    : { the: "lo staging", The: "Lo staging", inThe: "nello staging", stopped: "fermo" };
}

/** The four steps the page shows, in its words. */
export function phaseSteps(kind: string | null, plain: boolean): { phase: CopyPhase; label: string }[] {
  const noun = environmentNoun(kind);
  return [
    { phase: "dump", label: "Leggo la produzione" },
    { phase: "transform", label: plain ? "Preparo la copia" : "Anonimizzo" },
    { phase: "write", label: `Scrivo ${noun.inThe}` },
    { phase: "restart", label: `Riavvio ${noun.the}` },
  ];
}

/** Where a phase stands among the steps: 0 before the first, 4 when all are done. */
export function phaseIndex(phase: string): number {
  switch (phase) {
    case "check":
      return 0;
    case "dump":
      return 0;
    case "transform":
      return 1;
    case "prepare":
    case "write":
      return 2;
    case "restart":
      return 3;
    case "done":
      return 4;
    default:
      return 0;
  }
}

const COUNTED: Record<CopyAction, [string, string]> = {
  email: ["email sostituita", "email sostituite"],
  name: ["nome sostituito", "nomi sostituiti"],
  hash: ["valore sostituito da un hash", "valori sostituiti da un hash"],
  null: ["valore svuotato", "valori svuotati"],
  fixed: ["valore sostituito da un valore fisso", "valori sostituiti da un valore fisso"],
  remove: ["riga rimossa", "righe rimosse"],
};

const ORDER: CopyAction[] = ["email", "name", "hash", "null", "fixed", "remove"];

/** «12.400 email sostituite, 380 righe rimosse.» — what the rules did, by action. */
export function outcomeSentence(byAction: Partial<Record<CopyAction, number>>, plain: boolean): string {
  if (plain) return "Copiati così come sono, senza regole.";
  const parts = ORDER.filter((action) => (byAction[action] ?? 0) > 0).map((action) => {
    const n = byAction[action] ?? 0;
    return `${formatCount(n)} ${COUNTED[action][n === 1 ? 0 : 1]}`;
  });
  return parts.length === 0 ? "Nessun valore cambiato: nessuna regola ha trovato qualcosa da fare." : `${parts.join(", ")}.`;
}

/** Counts per rule, summed by what each rule does. */
export function countsByAction(actions: readonly CopyAction[], counts: readonly number[]): Partial<Record<CopyAction, number>> {
  const out: Partial<Record<CopyAction, number>> = {};
  actions.forEach((action, index) => {
    out[action] = (out[action] ?? 0) + (counts[index] ?? 0);
  });
  return out;
}

// --- the estimate and the limits -------------------------------------------------------------------

/** The largest copy a server takes unless its owner says otherwise, in GB. */
export const DEFAULT_MAX_GB = 10;
export const MAX_GB_CHOICES = ["1", "2", "5", "10", "20", "50", "100"] as const;
export const MAX_GB_SETTING = "data_copy_max_gb";
const GB = 1024 ** 3;

export function maxBytesOf(setting: string | null | undefined): number {
  const gb = setting && (MAX_GB_CHOICES as readonly string[]).includes(setting) ? Number(setting) : DEFAULT_MAX_GB;
  return gb * GB;
}

/**
 * Minutes, from the size of production's tables: read, rewritten and written
 * again with the indexes rebuilt, between 5 and 8 MB a second on a server of
 * the kind the panel runs on.
 */
export function copyMinutes(bytes: number): { min: number; max: number } {
  const mb = bytes / 1024 / 1024;
  const min = Math.max(1, Math.round(mb / 8 / 60));
  const max = Math.max(min, Math.round(mb / 5 / 60), 1);
  return { min, max };
}

/** «Circa 1.8 GB, 4–6 minuti. Lo staging resta fermo durante la scrittura.» */
export function estimateSentence(bytes: number | null, kind: string | null): string {
  const noun = environmentNoun(kind);
  const stop = `${noun.The} resta ${noun.stopped} durante la scrittura.`;
  if (bytes === null) return `Non so quanto pesa: dipende dai dati. ${stop}`;
  const { min, max } = copyMinutes(bytes);
  const minutes = min === max ? (min === 1 ? "circa un minuto" : `${min} minuti`) : `${min}–${max} minuti`;
  return `Circa ${formatBytes(bytes)}, ${minutes}. ${stop}`;
}

/** Why a copy of this size is refused here, or null. */
export function sizeProblem(bytes: number | null, maxBytes: number): string | null {
  if (bytes === null || bytes <= maxBytes) return null;
  return `La produzione pesa circa ${formatBytes(bytes)}, più del limite di ${formatBytes(maxBytes)} per una copia su questo server.`;
}

/**
 * Why the disk cannot take it, or null: two files on the way — what was read
 * and what is written — compressed, but counted whole, plus the reserve the
 * backups keep.
 */
export function spaceProblem(bytes: number | null, freeBytes: number | null, reserve: number): string | null {
  if (bytes === null || freeBytes === null) return null;
  const need = bytes * 2 + reserve;
  if (freeBytes >= need) return null;
  return `Servono circa ${formatBytes(need)} liberi sul disco del pannello e ce ne sono ${formatBytes(freeBytes)}.`;
}

/**
 * A line an engine wrote, with what may be a value taken out. psql quotes the
 * value it refused (`"abc"`), a duplicate key names its value
 * (`Key (email)=(…)`), a check names the whole row (`Failing row contains
 * (…)`), MySQL quotes it (`Duplicate entry '…'`), MongoDB prints the key
 * (`dup key: { … }`): the log keeps the line and loses the data.
 */
export function redactEngineLine(line: string): string {
  return line
    .replace(/\bcontains \(.*\)/gi, "contains (…)")
    .replace(/\bdup key: \{.*\}/gi, "dup key: { … }")
    .replace(/"(?:[^"\\]|\\.)*"/g, '"…"')
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "'…'")
    .replace(/=\((?:[^()]|\([^()]*\))*\)/g, "=(…)")
    .slice(0, 500);
}

/** A message made of an engine's lines — an error's, whole — the same way, line by line. */
export function redactEngineText(text: string): string {
  return text
    .split("\n")
    .map((line) => redactEngineLine(line))
    .join("\n")
    .slice(0, 2000);
}
