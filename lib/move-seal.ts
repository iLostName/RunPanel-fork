import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * The seal on what a move hands the other server: the project's
 * configuration with its variables, their history, the databases'
 * credentials, the archive's password.
 *
 * Every call between two members is already signed, and the guide asks for
 * an encrypted network between them; this is the second defence, for a
 * cluster whose members talk plain HTTP on a network someone else can read.
 * AES-256-GCM under a key derived with HKDF from the cluster's secret and the
 * move's id, the id also bound as additional data: what one move sealed opens
 * for no other, and a byte changed anywhere is refused rather than read.
 *
 * A rotation of the cluster's secret in the middle of a move is survived:
 * opening tries the current secret and then the previous one, still accepted
 * for its grace period, and the next step seals with the current one.
 *
 * Zero imports beyond `node:crypto`, so `project-move-unit` loads it directly.
 */

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT = Buffer.from("runpanel-project-move", "utf8");

export class MoveSealError extends Error {
  constructor(message = "Il pacchetto del trasloco non si apre: è stato alterato, o i server non hanno lo stesso segreto del cluster") {
    super(message);
    this.name = "MoveSealError";
  }
}

function keyFor(secret: string, moveId: string): Buffer {
  if (!secret || !moveId) throw new MoveSealError("Manca il segreto del cluster o l'identificativo del trasloco");
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), SALT, Buffer.from(`move:${moveId}`, "utf8"), 32));
}

/** `v1.<base64url of iv | tag | ciphertext>` */
export function sealMovePayload(secret: string, moveId: string, plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret, moveId), iv);
  cipher.setAAD(Buffer.from(moveId, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

function openWith(secret: string, moveId: string, data: Buffer): string | null {
  try {
    const iv = data.subarray(0, IV_BYTES);
    const tag = data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret, moveId), iv);
    decipher.setAAD(Buffer.from(moveId, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Open with the first secret that fits: the current one, then the previous one. Throws when none does. */
export function openMovePayload(secrets: readonly (string | null | undefined)[], moveId: string, sealed: string): string {
  if (typeof sealed !== "string" || !sealed.startsWith(`${VERSION}.`)) throw new MoveSealError();
  const data = Buffer.from(sealed.slice(VERSION.length + 1), "base64url");
  if (data.length < IV_BYTES + TAG_BYTES) throw new MoveSealError();
  for (const secret of secrets) {
    if (!secret) continue;
    const plain = openWith(secret, moveId, data);
    if (plain !== null) return plain;
  }
  throw new MoveSealError();
}
