/**
 * Where the traffic reader is in each name's log, and what it reads next.
 *
 * Every name has two files: `<name>.access.log`, which nginx writes, and
 * `<name>.access.log.1`, the one before it. The panel rotates them itself by
 * renaming (`shouldRotate`), and an operator's logrotate may too, by renaming
 * (`create`) or by copying and truncating (`copytruncate`). Whatever happened
 * between two looks, `planRead` says which bytes of which file are new, so a
 * line is never counted twice and none is skipped that could be read.
 *
 * A file is recognised by its first line's time (`head`, nginx's `$msec`),
 * not only by its inode: after a rename the inode is the same and the name is
 * not, after a copy the inode is new and the content the same, and a file
 * deleted can leave its inode to the next one created. The inode decides only
 * where a file has no first line yet.
 *
 * Zero imports, like `lib/traffic.ts`: the unit suite drives it with stats it
 * makes up.
 */

export interface FileStat {
  ino: number;
  size: number;
  /** Epoch ms of the first line, or null for an empty file or one whose first line is not ours. */
  head: number | null;
}

export interface ReadState {
  /** The file followed as the name's log; null while waiting for nginx to create it. */
  ino: number | null;
  head: number | null;
  offset: number;
  /**
   * The previous log, still read while nginx's old workers finish writing it
   * — known, like the log, by its first line as well as its inode, so a `.1`
   * replaced by another file is never read from where the old one stopped.
   */
  prevIno: number | null;
  prevHead: number | null;
  prevOffset: number;
}

export interface ReadLimits {
  /** At most this much of one file per look: the rest waits for the next. */
  maxRead: number;
  /** A file further behind than this is read from its last `keepTail` bytes. */
  maxBehind: number;
  keepTail: number;
}

/** 4 MB a file a look; past 512 MB behind (a panel that was off for days), the last 64 MB. */
export const READ_LIMITS: ReadLimits = { maxRead: 4 * 1024 * 1024, maxBehind: 512 * 1024 * 1024, keepTail: 64 * 1024 * 1024 };

export interface PlannedRead {
  file: "current" | "rotated";
  /** Which offset of the state the bytes consumed move. */
  slot: "main" | "prev";
  from: number;
  to: number;
}

export interface ReadPlan {
  /** The state moved to what the files are now: a rotation followed, a new file begun. */
  state: ReadState;
  /** The older file first, so the lines arrive in the order nginx wrote them. */
  reads: PlannedRead[];
  /** Bytes given up on: a file that was too far behind. */
  skipped: number;
  /** The file being followed vanished before it could be finished. */
  lost: boolean;
}

export function emptyReadState(): ReadState {
  return { ino: null, head: null, offset: 0, prevIno: null, prevHead: null, prevOffset: 0 };
}

/** Whether a stat is the file the state follows: by its first line when both are known, by inode otherwise. */
export function sameFile(stat: FileStat | null, ino: number | null, head: number | null): boolean {
  if (!stat || ino === null) return false;
  if (head !== null && stat.head !== null) return stat.head === head;
  return stat.ino === ino;
}

/** Read `[from, size)`, or only its tail when it is too far behind; capped at `maxRead`. */
function span(from: number, size: number, limits: ReadLimits): { from: number; to: number; skipped: number } {
  let start = Math.max(0, Math.min(from, size));
  let skipped = 0;
  if (size - start > limits.maxBehind) {
    skipped = size - limits.keepTail - start;
    start = size - limits.keepTail;
  }
  return { from: start, to: Math.min(size, start + limits.maxRead), skipped };
}

/**
 * What to read now, from where the reader is (`null` the first time it sees
 * the name) and what the two files are.
 *
 * - The followed file grew: its new bytes.
 * - It became `.1` (renamed, or copied before a truncate): the rest of it,
 *   then the new log from the start. It is kept as the previous file, which
 *   nginx's old workers may still be writing.
 * - It shrank in place, or its first line changed (truncated, or a new file
 *   on a reused inode): the new content from the start.
 * - It is gone: the new log from the start, and the loss is reported.
 * - The first look reads the whole file, unless it is too far behind.
 */
export function planRead(
  state: ReadState | null,
  current: FileStat | null,
  rotated: FileStat | null,
  limits: ReadLimits = READ_LIMITS
): ReadPlan {
  const reads: PlannedRead[] = [];
  let skipped = 0;
  const add = (file: PlannedRead["file"], slot: PlannedRead["slot"], from: number, size: number): number => {
    const part = span(from, size, limits);
    skipped += part.skipped;
    if (part.to > part.from) reads.push({ file, slot, from: part.from, to: part.to });
    return part.from;
  };

  if (state === null) {
    if (!current) return { state: emptyReadState(), reads, skipped, lost: false };
    const offset = add("current", "main", 0, current.size);
    return { state: { ...emptyReadState(), ino: current.ino, head: current.head, offset }, reads, skipped, lost: false };
  }

  const next: ReadState = { ...state };
  const isMain = (stat: FileStat | null): stat is FileStat => stat !== null && sameFile(stat, state.ino, state.head);
  const isPrev = (stat: FileStat | null): stat is FileStat => stat !== null && !isMain(stat) && sameFile(stat, state.prevIno, state.prevHead);

  // The followed file is still the log, and it did not shrink.
  if (isMain(current) && current.size >= state.offset) {
    if (isPrev(rotated)) {
      next.prevHead = state.prevHead ?? rotated.head;
      next.prevOffset = add("rotated", "prev", Math.min(state.prevOffset, rotated.size), rotated.size);
    }
    next.head = state.head ?? current.head;
    next.offset = add("current", "main", state.offset, current.size);
    return { state: next, reads, skipped, lost: false };
  }

  // It is `.1` now: finish it as the previous file, then the new log.
  if (isMain(rotated) && rotated.size >= state.offset) {
    next.prevIno = rotated.ino;
    next.prevHead = state.head ?? rotated.head;
    next.prevOffset = add("rotated", "prev", state.offset, rotated.size);
    if (current && !sameFile(current, state.ino, state.head)) {
      next.ino = current.ino;
      next.head = current.head;
      next.offset = add("current", "main", 0, current.size);
    } else {
      // Renamed, and nginx has not opened the new one yet.
      next.ino = null;
      next.head = null;
      next.offset = 0;
    }
    return { state: next, reads, skipped, lost: false };
  }

  // The previous file, while it is still there and growing.
  if (isPrev(rotated)) {
    next.prevHead = state.prevHead ?? rotated.head;
    next.prevOffset = add("rotated", "prev", Math.min(state.prevOffset, rotated.size), rotated.size);
  } else {
    next.prevIno = null;
    next.prevHead = null;
    next.prevOffset = 0;
  }

  // Truncated, rewritten on the same inode, replaced, or not created yet.
  const lost = state.ino !== null && state.offset > 0 && !isMain(current);
  if (current) {
    next.ino = current.ino;
    next.head = current.head;
    next.offset = add("current", "main", 0, current.size);
  } else {
    next.ino = null;
    next.head = null;
    next.offset = 0;
  }
  return { state: next, reads, skipped, lost };
}

/** The state after a read consumed `consumed` bytes from its start. */
export function advance(state: ReadState, read: PlannedRead, consumed: number): ReadState {
  const at = read.from + Math.max(0, Math.min(consumed, read.to - read.from));
  return read.slot === "main" ? { ...state, offset: at } : { ...state, prevOffset: at };
}

/**
 * How many bytes of a chunk to count as read. Up to its last newline: a line
 * nginx is still writing waits for the next look. A chunk of the full size
 * with no newline at all is a line nobody can use, and is passed over rather
 * than read again for ever.
 */
export function consumedBytes(chunkLength: number, toLastNewline: number, limits: ReadLimits = READ_LIMITS): number {
  if (toLastNewline > 0) return toLastNewline;
  return chunkLength >= limits.maxRead ? chunkLength : 0;
}

/** Bytes still to read in the two files. */
export function lagBytes(state: ReadState, current: FileStat | null, rotated: FileStat | null): number {
  let lag = 0;
  if (current && sameFile(current, state.ino, state.head)) lag += Math.max(0, current.size - state.offset);
  if (rotated && !sameFile(rotated, state.ino, state.head) && sameFile(rotated, state.prevIno, state.prevHead)) {
    lag += Math.max(0, rotated.size - state.prevOffset);
  }
  return lag;
}

/**
 * Whether the `.1` there now may go: read to its end — as the previous log,
 * or as the followed one renamed before the reader noticed — or not a file
 * the reader follows at all.
 */
export function previousRead(state: ReadState, rotated: FileStat | null): boolean {
  if (!rotated) return true;
  if (sameFile(rotated, state.ino, state.head)) return rotated.size <= state.offset;
  if (sameFile(rotated, state.prevIno, state.prevHead)) return state.prevOffset >= rotated.size;
  return true;
}

/** The panel's own rotation: past 64 MB, or a day after its first line. */
export const ROTATE_BYTES = 64 * 1024 * 1024;
export const ROTATE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether to move the log to `.1` now. Only once the previous `.1` has been
 * read to its end — it is deleted to make room — and only a file with
 * something in it.
 */
export function shouldRotate(current: FileStat | null, now: number, previousRead: boolean): boolean {
  if (!current || current.size === 0 || !previousRead) return false;
  if (current.size >= ROTATE_BYTES) return true;
  return current.head !== null && now - current.head >= ROTATE_AGE_MS;
}

/** The first line's time, from the first bytes of a file: nginx writes `{"t":<msec>` first. */
export function headOf(start: string): number | null {
  const match = /^\{"t":(\d{9,11}(?:\.\d{1,3})?)[,}]/.exec(start);
  if (!match) return null;
  const ms = Math.round(Number(match[1]) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}
