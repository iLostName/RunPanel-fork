/**
 * Lines out of a stream of bytes, wherever its chunks happen to split them.
 *
 * Both dumps a copy rewrites are made of lines: PostgreSQL's COPY data has one
 * row per line, with every newline inside a value escaped, and mysqldump writes
 * each INSERT on one line, escaping newlines inside strings the same way. So a
 * transformer only ever decides about whole lines, and this is the one place
 * that puts them together from chunks — split anywhere, inside a multi-byte
 * character too: a line is cut only at a 0x0A byte, which UTF-8 never uses
 * inside a character.
 *
 * Bytes, never strings, for what passes through: a line nobody changes comes
 * out byte for byte as it went in, whatever its encoding. Runs of such lines
 * are handed on as slices of the chunk they arrived in, without a copy.
 *
 * Zero imports: the unit suite loads this file directly.
 */

/** What becomes of a line: as it is, replaced (without its newline), or dropped with its newline. */
export type LineVerdict = "pass" | Uint8Array | null;

const NEWLINE = new Uint8Array([10]);

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** For names and for what a rule compares: never for what passes through. */
export function fromUtf8(bytes: Uint8Array, start = 0, end = bytes.length): string {
  return decoder.decode(bytes.subarray(start, end));
}

export function bytesEqual(a: Uint8Array, aStart: number, aEnd: number, b: Uint8Array): boolean {
  if (aEnd - aStart !== b.length) return false;
  for (let i = 0; i < b.length; i++) if (a[aStart + i] !== b[i]) return false;
  return true;
}

/** Whether the bytes from `start` begin with this ASCII text. */
export function startsWithAscii(buf: Uint8Array, start: number, end: number, text: string): boolean {
  if (end - start < text.length) return false;
  for (let i = 0; i < text.length; i++) if (buf[start + i] !== text.charCodeAt(i)) return false;
  return true;
}

/** Thrown for a dump that is not what the transformer expects: the copy stops, nothing is written. */
export class DumpFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DumpFormatError";
  }
}

/** A line longer than this is not a dump's: a gigabyte, far past what an engine sends in one statement or row. */
export const MAX_LINE_BYTES = 1024 * 1024 * 1024;

export class LineSplitter {
  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private readonly onLine: (buf: Uint8Array, start: number, end: number) => LineVerdict;
  private readonly maxLine: number;

  /** `onLine` gets the line without its newline, as `buf[start, end)`; it must not keep `buf`. */
  constructor(onLine: (buf: Uint8Array, start: number, end: number) => LineVerdict, maxLine = MAX_LINE_BYTES) {
    this.onLine = onLine;
    this.maxLine = maxLine;
  }

  private hold(piece: Uint8Array): void {
    this.pendingLength += piece.length;
    if (this.pendingLength > this.maxLine) {
      throw new DumpFormatError(`Una riga del dump supera ${Math.round(this.maxLine / 1024 / 1024)} MB: non so leggerla.`);
    }
    // A copy: the chunk belongs to whoever produced it.
    this.pending.push(piece.slice());
  }

  private emit(out: Uint8Array[], verdict: LineVerdict, line: Uint8Array, newline: boolean): void {
    if (verdict === null) return;
    out.push(verdict === "pass" ? line : verdict);
    if (newline) out.push(NEWLINE);
  }

  push(chunk: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    let pos = 0;
    if (this.pendingLength > 0) {
      const nl = chunk.indexOf(10);
      if (nl < 0) {
        this.hold(chunk);
        return out;
      }
      if (this.pendingLength + nl > this.maxLine) {
        throw new DumpFormatError(`Una riga del dump supera ${Math.round(this.maxLine / 1024 / 1024)} MB: non so leggerla.`);
      }
      const line = concatBytes([...this.pending, chunk.subarray(0, nl)]);
      this.pending = [];
      this.pendingLength = 0;
      this.emit(out, this.onLine(line, 0, line.length), line, true);
      pos = nl + 1;
    }
    let run = pos;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(10, pos);
      if (nl < 0) break;
      const verdict = this.onLine(chunk, pos, nl);
      if (verdict !== "pass") {
        if (pos > run) out.push(chunk.subarray(run, pos));
        if (verdict !== null) {
          out.push(verdict);
          out.push(NEWLINE);
        }
        run = nl + 1;
      }
      pos = nl + 1;
    }
    if (pos > run) out.push(chunk.subarray(run, pos));
    if (pos < chunk.length) this.hold(chunk.subarray(pos));
    return out;
  }

  /** The last line, when the stream did not end with a newline. */
  end(): Uint8Array[] {
    if (this.pendingLength === 0) return [];
    const line = concatBytes(this.pending);
    this.pending = [];
    this.pendingLength = 0;
    const out: Uint8Array[] = [];
    this.emit(out, this.onLine(line, 0, line.length), line, false);
    return out;
  }
}
