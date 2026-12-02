/**
 * The values that take the place of the real ones.
 *
 * Deterministic: each fake is drawn from an HMAC-SHA256 of the real value,
 * keyed for one production (`data-copy:<id>`, lib/crypto.ts). The same value
 * becomes the same fake in every table and in every copy, so a customer's
 * email in `users` and in `orders` still match; without the key nothing leads
 * back. The digest is computed by the caller — Node's crypto — and handed in,
 * which keeps this file free of imports for the unit suite and the browser.
 *
 * An email finta ends in `.invalid`, a name nobody can own (RFC 2606): a
 * staging that sends mail cannot reach a real customer.
 */

export const FAKE_EMAIL_DOMAIN = "esempio.invalid";

/** HMAC-SHA256 of a value's bytes, with the production's key. */
export type Keyed = (value: Uint8Array) => Uint8Array;

export const FIRST_NAMES = [
  "Giulia", "Marco", "Sofia", "Luca", "Aurora", "Matteo", "Alice", "Lorenzo", "Ginevra", "Andrea",
  "Beatrice", "Francesco", "Chiara", "Alessandro", "Martina", "Davide", "Elena", "Simone", "Anna", "Tommaso",
  "Sara", "Riccardo", "Emma", "Federico", "Noemi", "Gabriele", "Viola", "Pietro", "Irene", "Leonardo",
] as const;

export const LAST_NAMES = [
  "Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci", "Marino", "Greco",
  "Bruno", "Gallo", "Conti", "De Luca", "Mancini", "Costa", "Giordano", "Rizzo", "Lombardi", "Moretti",
  "Barbieri", "Fontana", "Santoro", "Mariani", "Rinaldi", "Caruso", "Ferrara", "Galli", "Martini", "Leone",
] as const;

const HEX = "0123456789abcdef";

function hex(digest: Uint8Array, chars: number): string {
  let out = "";
  for (let i = 0; out.length < chars && i < digest.length; i++) out += HEX[digest[i] >> 4] + HEX[digest[i] & 15];
  return out.slice(0, chars);
}

function uint32(digest: Uint8Array, offset: number): number {
  return ((digest[offset] << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3]) >>> 0;
}

/**
 * `u3f9a0c1d2e4b5a69@esempio.invalid`: sixteen hex digits, 64 bits, so a
 * column of millions of distinct emails stays unique. A shorter column gets
 * fewer, down to eight; below that the preview refuses the rule.
 */
export function fakeEmail(digest: Uint8Array, maxLength: number | null): string {
  const room = maxLength === null ? 16 : Math.max(8, Math.min(16, maxLength - 2 - FAKE_EMAIL_DOMAIN.length));
  return `u${hex(digest, room)}@${FAKE_EMAIL_DOMAIN}`;
}

/** «Giulia Romano»: a first and a last name from the lists, cut to the column. */
export function fakeName(digest: Uint8Array, maxLength: number | null): string {
  const name = `${FIRST_NAMES[uint32(digest, 0) % FIRST_NAMES.length]} ${LAST_NAMES[uint32(digest, 4) % LAST_NAMES.length]}`;
  return maxLength === null ? name : name.slice(0, Math.max(1, maxLength));
}

/** The digest in hex, 64 characters, cut to the column. */
export function fakeHash(digest: Uint8Array, maxLength: number | null): string {
  return hex(digest, maxLength === null ? 64 : Math.max(1, Math.min(64, maxLength)));
}

export type FakeAction = "email" | "name" | "hash";

export function fakeValue(action: FakeAction, digest: Uint8Array, maxLength: number | null): string {
  if (action === "email") return fakeEmail(digest, maxLength);
  if (action === "name") return fakeName(digest, maxLength);
  return fakeHash(digest, maxLength);
}
