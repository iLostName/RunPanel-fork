import { createHash } from "node:crypto";

/**
 * The revision of a list of variables, as an `ETag`, and the `If-Match` that
 * names the revision a client read.
 *
 * What `runpanel env push`, or any script, uses to know whether a list moved
 * since it was read, so a file pulled an hour ago does not quietly undo what
 * somebody saved on the panel in between.
 *
 * The newest version of the list's history when it has one: its id changes with
 * every write that changes the list and with nothing else, so saving the same
 * values again keeps the revision (services/env-history.ts). The id and not the
 * number, which starts again after «Svuota la cronologia». A list with no
 * history yet — nobody changed it since the history began, or it was just
 * emptied — gets a digest of its names and stored ciphertexts instead. Either
 * way nothing about a value can be read from it: an id is random, a ciphertext
 * is sealed, and the digest of either is one-way.
 *
 * Only `node:crypto`: the unit suite loads this file directly.
 */

export function envRevision(latest: { id: string } | null, rows: readonly { key: string; value: string }[]): string {
  const hash = createHash("sha256");
  if (latest) {
    hash.update(`version\n${latest.id}`);
  } else {
    hash.update("rows\n");
    const sorted = [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const row of sorted) hash.update(`${row.key}\u0000${row.value}\n`);
  }
  return hash.digest("base64url").slice(0, 27);
}

/** The header value: a strong entity tag. */
export function formatEtag(revision: string): string {
  return `"${revision}"`;
}

/**
 * What an `If-Match` asks for: any revision (`*`), the strong tags it lists, or
 * null without the header. A weak tag never matches here (RFC 9110 §13.1.1), so
 * a list of weak tags only is a list that nothing satisfies.
 */
export function parseIfMatch(header: string | null): "*" | string[] | null {
  if (header === null) return null;
  const value = header.trim();
  if (value === "*") return "*";
  const tags: string[] = [];
  for (const match of value.matchAll(/(W\/)?"([^"]*)"/g)) {
    if (!match[1]) tags.push(match[2]);
  }
  return tags;
}

export function ifMatchAllows(condition: "*" | readonly string[], revision: string): boolean {
  return condition === "*" || condition.includes(revision);
}

/** The words of a 412: the client read the list before somebody changed it. */
export const ENV_CHANGED_MESSAGE = "Le variabili sono cambiate dopo che le hai lette: rileggile e riprova.";
