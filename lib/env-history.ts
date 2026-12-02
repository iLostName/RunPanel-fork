/**
 * The history of a list of variables, without the database: what a version
 * holds, what changed between two lists, which versions go when there are too
 * many, and how a change reads.
 *
 * A version is the whole list as it was after a save, sealed with a key of its
 * own (`HISTORY_PURPOSE`, see `lib/crypto.ts`): a version cannot be opened as
 * a variable, nor a variable as a version. A value the panel could not decrypt
 * when the version was taken — a store restored under another secret — is
 * kept as the ciphertext it was, so restoring the version puts it back as it
 * was instead of losing it.
 *
 * `services/env-writes.ts` records versions, `services/env-history.ts` reads
 * them.
 *
 * Zero imports: the unit suite loads this file directly, and the browser
 * imports the words.
 */

/** What `encrypt` derives the history's key from. */
export const HISTORY_PURPOSE = "env-history";

/** Versions kept per list: the newest ones. */
export const KEEP_VERSIONS = 50;
/** What the kept versions of one list may weigh together, before the oldest go. */
export const MAX_HISTORY_BYTES = 10 * 1024 * 1024;
/** Versions kept whatever they weigh: a list of large values still has its last few. */
export const MIN_KEEP_VERSIONS = 5;

/** How a value reads to whoever may not see it, as the variables API masks it. */
export const MASK = "••••••••";

/** Whose list: a project's own variables, the ones every preview of it receives, or a shared group's. */
export type HistoryScope = "project" | "previews" | "group";

/**
 * Why a version exists.
 *
 * - `edit`: a save, from the panel or the API;
 * - `restore`: an older version put back (`restored_from` says which);
 * - `copy`: a project duplicated, or a staging copy created;
 * - `catalog`: an app installed from the catalog;
 * - `backup`: a project's configuration restored from a backup;
 * - `initial`: the list as it was before the first change the history saw.
 */
export const VERSION_REASONS = ["edit", "restore", "copy", "catalog", "backup", "initial"] as const;
export type VersionReason = (typeof VERSION_REASONS)[number];

export function isVersionReason(value: unknown): value is VersionReason {
  return typeof value === "string" && (VERSION_REASONS as readonly string[]).includes(value);
}

/** The reason as expert mode names it. */
export const REASON_LABEL: Record<VersionReason, string> = {
  edit: "modifica",
  restore: "ripristino",
  copy: "copia",
  catalog: "catalogo",
  backup: "backup",
  initial: "stato iniziale",
};

/**
 * One variable as a version holds it: its value, or — when the panel could
 * not decrypt it — the ciphertext as it was stored.
 */
export type HistoryEntry = { key: string; value: string } | { key: string; sealed: string };

export function isSealedEntry(entry: HistoryEntry): entry is { key: string; sealed: string } {
  return "sealed" in entry;
}

// --- the snapshot ------------------------------------------------------------------

/** The text a version seals: `{"v":1,"vars":[{"key":"A","value":"…"},{"key":"B","sealed":"…"}]}`, by name. */
export function encodeSnapshot(vars: readonly HistoryEntry[]): string {
  const sorted = [...vars].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return JSON.stringify({ v: 1, vars: sorted.map((entry) => (isSealedEntry(entry) ? { key: entry.key, sealed: entry.sealed } : { key: entry.key, value: entry.value })) });
}

/** The list a snapshot holds, or null for anything that is not one. */
export function decodeSnapshot(text: string): HistoryEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { v, vars } = parsed as { v?: unknown; vars?: unknown };
  if (v !== 1 || !Array.isArray(vars)) return null;
  const out: HistoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of vars) {
    if (typeof item !== "object" || item === null) return null;
    const { key, value, sealed } = item as { key?: unknown; value?: unknown; sealed?: unknown };
    if (typeof key !== "string" || key === "" || seen.has(key)) return null;
    seen.add(key);
    if (typeof value === "string" && sealed === undefined) out.push({ key, value });
    else if (typeof sealed === "string" && value === undefined) out.push({ key, sealed });
    else return null;
  }
  return out;
}

// --- what changed ------------------------------------------------------------------

export type ChangeKind = "added" | "removed" | "changed";

/** The names a change touched, each list by name. Names only: this is what the list of versions shows. */
export interface VersionChanges {
  added: string[];
  removed: string[];
  changed: string[];
}

const byName = (a: string, b: string) => a.localeCompare(b);

function sameValue(a: HistoryEntry, b: HistoryEntry): boolean {
  if (isSealedEntry(a) || isSealedEntry(b)) return isSealedEntry(a) && isSealedEntry(b) && a.sealed === b.sealed;
  return a.value === b.value;
}

/**
 * What a save changed, by name — the rule of `diffVariables`
 * (lib/environments.ts) from the list before to the list after: `added` only
 * after, `removed` only before, `changed` in both with another value.
 *
 * A value the panel cannot read is the same as another only when it is the
 * very same ciphertext: put back as it was, it has not changed; next to any
 * value that can be read, it has.
 */
export function versionDiff(before: readonly HistoryEntry[], after: readonly HistoryEntry[]): VersionChanges {
  const was = new Map(before.map((entry) => [entry.key, entry]));
  const now = new Map(after.map((entry) => [entry.key, entry]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [key, entry] of now) {
    const old = was.get(key);
    if (!old) added.push(key);
    else if (!sameValue(old, entry)) changed.push(key);
  }
  for (const key of was.keys()) if (!now.has(key)) removed.push(key);
  return { added: added.sort(byName), removed: removed.sort(byName), changed: changed.sort(byName) };
}

export function hasChanges(changes: VersionChanges): boolean {
  return changes.added.length + changes.removed.length + changes.changed.length > 0;
}

/** "2 aggiunte, 1 tolta, 3 cambiate", for a line of the list. */
export function changeSummary(changes: { added: readonly string[]; removed: readonly string[]; changed: readonly string[] }): string {
  const parts: string[] = [];
  const say = (count: number, one: string, many: string) => {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`);
  };
  say(changes.added.length, "aggiunta", "aggiunte");
  say(changes.removed.length, "tolta", "tolte");
  say(changes.changed.length, "cambiata", "cambiate");
  return parts.length > 0 ? parts.join(", ") : "nessuna modifica";
}

/** One name of a change, with its value before and after as one reader may see them. */
export interface ChangeView {
  key: string;
  change: ChangeKind;
  /**
   * The value before the change: the mask unless revealed, null when the name
   * was not there — or, for a version whose previous one is gone from the
   * history, when it is no longer known (`beforeKnown` on the answer).
   */
  before: string | null;
  after: string | null;
  /** The sides whose value the panel cannot decrypt with its key: shown as such, never as a value. */
  unreadable?: ("before" | "after")[];
}

const CHANGE_ORDER: Record<ChangeKind, number> = { added: 0, changed: 1, removed: 2 };

/**
 * The change from `before` to `after`, value by value, for one reader: values
 * in clear only when `reveal`, the mask otherwise. With `before` unknown (the
 * version it followed is gone), the names come from what the version recorded
 * and the old values stay null.
 */
export function changeViews(
  before: readonly HistoryEntry[] | null,
  after: readonly HistoryEntry[],
  reveal: boolean,
  recorded?: VersionChanges
): ChangeView[] {
  const changes = before ? versionDiff(before, after) : (recorded ?? { added: [], removed: [], changed: [] });
  const was = new Map((before ?? []).map((entry) => [entry.key, entry]));
  const now = new Map(after.map((entry) => [entry.key, entry]));
  const views: ChangeView[] = [];
  const add = (key: string, change: ChangeKind) => {
    const old = was.get(key);
    const next = now.get(key);
    const unreadable: ("before" | "after")[] = [];
    const show = (entry: HistoryEntry | undefined, side: "before" | "after"): string | null => {
      if (!entry) return null;
      if (!reveal) return MASK;
      if (isSealedEntry(entry)) {
        unreadable.push(side);
        return null;
      }
      return entry.value;
    };
    const view: ChangeView = { key, change, before: show(old, "before"), after: show(change === "removed" ? undefined : next, "after") };
    if (unreadable.length > 0) view.unreadable = unreadable;
    views.push(view);
  };
  for (const key of changes.added) add(key, "added");
  for (const key of changes.changed) add(key, "changed");
  for (const key of changes.removed) add(key, "removed");
  return views.sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || a.key.localeCompare(b.key));
}

// --- what a write records ------------------------------------------------------------

export interface PlannedVersion {
  seq: number;
  reason: VersionReason;
  /** The whole list this version holds. */
  list: HistoryEntry[];
  changes: VersionChanges;
}

/**
 * The versions one write records, in order. None when the list did not
 * change. Otherwise the change — after, when the history is empty and the
 * list was not (a list written before the history existed, or one whose
 * history was emptied), the list as it was: "stato iniziale", so that first
 * change can be compared and undone like the others. An empty list has
 * nothing to go back to, and gets no such version.
 *
 * `lastSeq` is the newest version's number, null for an empty history.
 */
export function planVersions(
  lastSeq: number | null,
  before: readonly HistoryEntry[],
  after: readonly HistoryEntry[],
  reason: VersionReason
): PlannedVersion[] {
  const changes = versionDiff(before, after);
  if (!hasChanges(changes)) return [];
  let seq = lastSeq ?? 0;
  const planned: PlannedVersion[] = [];
  if (lastSeq === null && before.length > 0) {
    planned.push({ seq: ++seq, reason: "initial", list: [...before], changes: { added: [], removed: [], changed: [] } });
  }
  planned.push({ seq: ++seq, reason, list: [...after], changes });
  return planned;
}

// --- how many are kept ---------------------------------------------------------------

export interface PruneLimits {
  keep: number;
  maxBytes: number;
  minKeep: number;
}

const LIMITS: PruneLimits = { keep: KEEP_VERSIONS, maxBytes: MAX_HISTORY_BYTES, minKeep: MIN_KEEP_VERSIONS };

/**
 * The versions of one list that go, oldest first: everything past the newest
 * `keep`, and past `maxBytes` all together — but never one of the newest
 * `minKeep`. Always from the oldest end, so what stays is an unbroken run up
 * to now and every version kept can say what it changed from the one before.
 */
export function versionsToPrune(
  list: readonly { id: string; seq: number; bytes: number }[],
  limits: Partial<PruneLimits> = {}
): string[] {
  const { keep, maxBytes, minKeep } = { ...LIMITS, ...limits };
  const newestFirst = [...list].sort((a, b) => b.seq - a.seq);
  const pruned: string[] = [];
  let kept = 0;
  let total = 0;
  let cut = false;
  for (const version of newestFirst) {
    if (!cut && kept >= minKeep && (kept >= keep || total + version.bytes > maxBytes)) cut = true;
    if (cut) {
      pruned.push(version.id);
      continue;
    }
    kept += 1;
    total += version.bytes;
  }
  return pruned.reverse();
}

// --- what the API answers ---------------------------------------------------------------

/** One version as the list shows it: who, when, why, and which names — never a value. */
export interface VersionSummary {
  id: string;
  seq: number;
  at: string;
  /** The account's email, or "Token (email)" when it came through an API token. */
  author: string | null;
  reason: VersionReason;
  /** For a restore, the number of the version put back. */
  restoredFrom: number | null;
  added: string[];
  removed: string[];
  changed: string[];
}

/** One version opened: its change from the one before it, or from now. */
export interface VersionDetail {
  version: VersionSummary;
  /** `previous`: what this version changed. `current`: what restoring it would change now. */
  against: "previous" | "current";
  /** False when the version is sealed with another key of the panel: names only. */
  readable: boolean;
  revealed: boolean;
  /** The names the list held in this version, or null when it cannot be read. */
  keys: string[] | null;
  /** False when the version before this one is no longer in the history: old values unknown. */
  beforeKnown: boolean;
  changes: ChangeView[];
}

/** "1 versione", "12 versioni". */
export function versionsCount(count: number): string {
  return count === 1 ? "1 versione" : `${count} versioni`;
}

/** What the activity log says of a restore: numbers and names, never a value. */
export function restoreAuditDetail(from: number, to: number | null, changes: VersionChanges): string {
  if (to === null) return `Versione ${from}: le variabili erano già così`;
  const names = [...changes.added, ...changes.changed, ...changes.removed];
  return `Versione ${from} ripristinata come versione ${to}: ${names.join(", ")}`;
}
