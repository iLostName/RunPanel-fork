import zlib from "node:zlib";
import type { Transform } from "node:stream";
import { promisify } from "node:util";
import type { BodyEncoding } from "./error-envelope";

/**
 * The body an SDK of Sentry posts, decoded (services/errors/ingest.ts): all
 * of it, up to a cap, once its key has matched — or only its start, for a
 * request that names its key in the envelope's first line, which may cost no
 * more than that line before the key is known.
 *
 * Apart from lib/error-envelope.ts, which imports nothing: this needs
 * `node:zlib`, which the standalone suite still loads directly.
 */

export type Decoded = Buffer | "unsupported" | "too-big" | "corrupt";

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotli = promisify(zlib.brotliDecompress);

/** Only where this Node has zstd. */
const zstd = zlib as unknown as {
  zstdDecompress?: (buf: Buffer, o: object, cb: (err: Error | null, out: Buffer) => void) => void;
  createZstdDecompress?: () => Transform;
};

const NEWLINE = 0x0a;

/** The whole body, never past `max` decoded: a gzip bomb stops there. */
export async function decodeBody(body: Buffer, encoding: BodyEncoding, max: number): Promise<Decoded> {
  const opts = { maxOutputLength: max };
  try {
    switch (encoding) {
      case "identity":
        return body;
      case "gzip":
        return await gunzip(body, opts);
      case "deflate":
        // HTTP's deflate is zlib-wrapped; a few clients send it raw.
        return await inflate(body, opts).catch(() => inflateRaw(body, opts));
      case "br":
        return await brotli(body, opts);
      case "zstd": {
        const decompress = zstd.zstdDecompress;
        if (typeof decompress !== "function") return "unsupported";
        return await new Promise<Buffer>((resolve, reject) => decompress(body, opts, (err, out) => (err ? reject(err) : resolve(out))));
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError ? "too-big" : "corrupt";
  }
}

/**
 * The start of a body, decoded: at most `max` bytes, and no further than the
 * end of its first line. The decoder stops there, so neither a first line
 * that runs on for megabytes nor a bomb behind a short one costs more than
 * `max` and one of zlib's chunks.
 */
export async function decodeHead(body: Buffer, encoding: BodyEncoding, max: number): Promise<Buffer | "unsupported" | "corrupt"> {
  switch (encoding) {
    case "identity":
      return body.subarray(0, max);
    case "gzip":
      return headOf(zlib.createGunzip(), body, max);
    case "deflate": {
      const wrapped = await headOf(zlib.createInflate(), body, max);
      return wrapped === "corrupt" ? headOf(zlib.createInflateRaw(), body, max) : wrapped;
    }
    case "br":
      return headOf(zlib.createBrotliDecompress(), body, max);
    case "zstd": {
      const create = zstd.createZstdDecompress;
      return typeof create === "function" ? headOf(create(), body, max) : "unsupported";
    }
  }
}

/** What a decompressor gives until a newline or `max` bytes, then it is stopped. */
function headOf(stream: Transform, body: Buffer, max: number): Promise<Buffer | "corrupt"> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (value: Buffer | "corrupt") => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(value);
    };
    const head = () => Buffer.concat(chunks, size).subarray(0, max);
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= max || chunk.includes(NEWLINE)) settle(head());
    });
    stream.on("end", () => settle(head()));
    // Broken before the first line was out: there is no key to read.
    stream.on("error", () => settle("corrupt"));
    stream.end(body);
  });
}
