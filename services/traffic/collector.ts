import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getDb } from "@/lib/db";
import { getSetting, setSetting } from "@/lib/settings";
import {
  TIER_5M,
  TIER_DAY,
  TIER_HOUR,
  TOP_KEEP,
  TRAFFIC_SALT_SETTING,
  addLine,
  bucketStart,
  bumpTop,
  classify,
  countsAsVisit,
  dayStart,
  emptyCounts,
  hllAdd,
  hllMerge,
  hllNew,
  parseLine,
  parseTrafficSalt,
  splitLines,
  topEntries,
  type OffsetAt,
  type TrafficLine,
  type LineClass,
  type TrafficSalt,
} from "@/lib/traffic";
import {
  advance,
  consumedBytes,
  headOf,
  lagBytes,
  planRead,
  shouldRotate,
  type FileStat,
  type ReadState,
} from "@/lib/traffic-files";
import { canApply, lastProxyReload, proxyProbe, reopenAccessLogs } from "@/services/proxy";
import { accessLogFileName } from "@/services/proxy/render";
import { loadTrafficSettings, panelOffset, trafficLogsDir, trafficTestDir } from "./settings";
import {
  closeDays,
  forgetFile,
  loadFiles,
  loadSketch,
  loadTop,
  purgeTraffic,
  writeTick,
  type FileWrite,
  type SampleDelta,
  type SketchWrite,
  type StoredFile,
  type TopWrite,
} from "./store";

/**
 * The traffic reader: every few seconds, the new lines of every name's log,
 * counted and written down.
 *
 * One tick, for each name: look at its log and the one before it, ask
 * `planRead` which bytes are new, read at most 4 MB of each up to the last
 * whole line, and add every line to its buckets, the day's visitors and the
 * day's lists. Then one transaction for all of it, file positions included
 * (`writeTick`): a panel stopped halfway reads the same bytes again and
 * counts them once.
 *
 * Every hour: the logs past 64 MB or a day old move to `.1` and nginx is
 * reloaded once to open new ones (an apply already did, when one ran since);
 * the days that are over turn their sketch into a number; old rows go.
 *
 * Nothing here may take the panel down: a tick that throws is noted and the
 * next one starts from what the store says. Behind the schedulers' flag in
 * `instrumentation.ts` — except for the traffic suite's stand-in for nginx,
 * a directory it writes logs into, which is read every second instead.
 */

const TICK_MS = 15_000;
const TEST_TICK_MS = 1_000;
const CHORE_MS = 60 * 60_000;
/** After boot, the first chores wait this long: boot has enough to do. */
const FIRST_CHORE_MS = 2 * 60_000;
/** A day's sketch waits this long after midnight, for its last lines still in nginx's buffer. */
const CLOSE_GRACE_MS = 10 * 60_000;
/** ...and the reader to catch up, at most this long. */
const CLOSE_LATEST_MS = 6 * 60 * 60_000;
/** A read problem stays on the page this long. */
const ERROR_KEEP_MS = 24 * 60 * 60_000;
/** A log nginx has not written for this long is no longer open there: once read, it may go. */
const QUIET_MS = 2 * 60_000;

interface CollectorState {
  timer?: NodeJS.Timeout;
  running: boolean;
  startedAt: number;
  /** Where the reader is in each name's log, as the store last recorded it. Null until loaded. */
  files: Map<string, StoredFile> | null;
  /** When each name's read problem appeared. */
  errorAt: Map<string, number>;
  /** The open days' sketches and lists, as the store has them. */
  sketches: Map<string, Uint8Array>;
  tops: Map<string, Map<string, number>>;
  salt: TrafficSalt | null;
  /** Yesterday's salt, for its last lines, until its sketches are closed. Never stored. */
  previousSalt: TrafficSalt | null;
  saltLoaded: boolean;
  lastTickAt: number | null;
  lastChoresAt: number;
  lastError: string | null;
}

const globalRef = globalThis as typeof globalThis & { __runpanelTraffic?: CollectorState };

function collector(): CollectorState {
  return (globalRef.__runpanelTraffic ??= {
    running: false,
    startedAt: Date.now(),
    files: null,
    errorAt: new Map(),
    sketches: new Map(),
    tops: new Map(),
    salt: null,
    previousSalt: null,
    saltLoaded: false,
    lastTickAt: null,
    lastChoresAt: 0,
    lastError: null,
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const key = (...parts: (string | number)[]) => parts.join("\u0000");

// --- The files -----------------------------------------------------------------------------

interface LogStat extends FileStat {
  mtimeMs: number;
}

async function statLog(file: string): Promise<LogStat | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let head: number | null = null;
  if (stat.size > 0) {
    const handle = await fs.promises.open(file, "r");
    try {
      const buffer = Buffer.alloc(32);
      const { bytesRead } = await handle.read(buffer, 0, 32, 0);
      head = headOf(buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await handle.close();
    }
  }
  return { ino: stat.ino, size: stat.size, head, mtimeMs: stat.mtimeMs };
}

async function readRange(file: string, from: number, length: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, from + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return buffer.subarray(0, got);
  } finally {
    await handle.close();
  }
}

/** The names that have a log in the directory, current or previous. */
function namesWithLogs(dir: string): Set<string> {
  const names = new Set<string>();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return names;
  }
  for (const entry of entries) {
    const match = /^(.+)\.access\.log(?:\.1)?$/.exec(entry);
    if (match) names.add(match[1]);
  }
  return names;
}

function logPaths(dir: string, hostname: string): { current: string; rotated: string } {
  const current = path.join(dir, accessLogFileName(hostname));
  return { current, rotated: `${current}.1` };
}

function removeLogs(dir: string, hostname: string): void {
  try {
    const { current, rotated } = logPaths(dir, hostname);
    fs.rmSync(current, { force: true });
    fs.rmSync(rotated, { force: true });
  } catch {
    /* the next tick tries again */
  }
}

// --- One tick ---------------------------------------------------------------------------------

/** A local day's first instant, remembered: the zone is asked twice a day, not twice a line. */
function dayCache(offset: OffsetAt): (at: number) => number {
  const known: { start: number; end: number }[] = [];
  return (at) => {
    for (const range of known) if (at >= range.start && at < range.end) return range.start;
    const start = dayStart(at, offset);
    let end = dayStart(start + 30 * TIER_HOUR, offset);
    if (end <= start) end = start + TIER_DAY;
    known.push({ start, end });
    if (known.length > 8) known.shift();
    return start;
  };
}

/** The visitor, as a 64-bit hash of the day's salt, the address and the browser. In memory only. */
function visitorHash(salt: string, ip: string, agent: string): [number, number] {
  const digest = crypto.createHash("sha256").update(salt).update("\u0000").update(ip).update("\u0000").update(agent).digest();
  return [digest.readUInt32BE(0), digest.readUInt32BE(4)];
}

/** What one tick read, before it is merged with what the store has. */
interface Pending {
  samples: Map<string, SampleDelta>;
  visits: Map<string, number>;
  sketches: Map<string, { projectId: string; hostname: string; day: number; registers: Uint8Array }>;
  tops: Map<string, { projectId: string; day: number; kind: "path" | "referrer"; counts: Map<string, number> }>;
  files: FileWrite[];
}

function addSample(pending: Pending, projectId: string, hostname: string, tier: number, ts: number, line: TrafficLine, cls: LineClass): void {
  const id = key(projectId, hostname, tier, ts);
  let delta = pending.samples.get(id);
  if (!delta) {
    delta = { projectId, hostname, tier, ts, counts: emptyCounts() };
    pending.samples.set(id, delta);
  }
  addLine(delta.counts, line, cls);
}

function addVisitor(pending: Pending, projectId: string, hostname: string, day: number, hash: [number, number]): void {
  const id = key(projectId, hostname, day);
  let sketch = pending.sketches.get(id);
  if (!sketch) {
    sketch = { projectId, hostname, day, registers: hllNew() };
    pending.sketches.set(id, sketch);
  }
  hllAdd(sketch.registers, hash[0], hash[1]);
}

function addTop(pending: Pending, projectId: string, day: number, kind: "path" | "referrer", value: string): void {
  const id = key(projectId, day, kind);
  let top = pending.tops.get(id);
  if (!top) {
    top = { projectId, day, kind, counts: new Map() };
    pending.tops.set(id, top);
  }
  bumpTop(top.counts, value);
}

/**
 * The salt for a day's visitors. A newer day than the stored one turns it
 * over — written at once, the previous kept in memory for the stragglers of
 * its day. An older day than both gets none: its visitors are no longer
 * counted, its requests still are.
 */
function saltFor(state: CollectorState, day: number): { salt: string | null; rotated: boolean } {
  if (state.salt && state.salt.day === day) return { salt: state.salt.salt, rotated: false };
  if (!state.salt || day > state.salt.day) {
    state.previousSalt = state.salt;
    state.salt = { day, salt: crypto.randomBytes(16).toString("hex") };
    return { salt: state.salt.salt, rotated: true };
  }
  return { salt: state.previousSalt?.day === day ? state.previousSalt.salt : null, rotated: false };
}

interface HostRead {
  hostname: string;
  lag: number;
  quiet: boolean;
}

async function readHost(
  state: CollectorState,
  pending: Pending,
  opts: { dir: string; hostname: string; projectId: string; own: ReadonlySet<string>; dayOf: (at: number) => number; now: number }
): Promise<{ hostRead: HostRead | null; saltRotated: boolean }> {
  const { dir, hostname, projectId, own, dayOf, now } = opts;
  const paths = logPaths(dir, hostname);
  const [current, rotated] = await Promise.all([statLog(paths.current), statLog(paths.rotated)]);
  const stored = state.files?.get(hostname) ?? null;
  if (!current && !rotated && !stored) return { hostRead: null, saltRotated: false };

  const plan = planRead(stored?.state ?? null, current, rotated);
  let position: ReadState = plan.state;
  let problem: string | null = null;
  let saltRotated = false;
  if (plan.skipped > 0) {
    problem = `Saltati ${Math.round(plan.skipped / (1024 * 1024))} MB del log di ${hostname}: la lettura era troppo indietro.`;
  } else if (plan.lost) {
    problem = `Il log di ${hostname} è stato sostituito prima che il pannello finisse di leggerlo.`;
  }

  for (const read of plan.reads) {
    let chunk: Buffer;
    try {
      chunk = await readRange(read.file === "current" ? paths.current : paths.rotated, read.from, read.to - read.from);
    } catch (err) {
      problem = `Il pannello non riesce a leggere il log di ${hostname}: ${message(err)}`;
      break;
    }
    const { lines, consumed } = splitLines(chunk);
    for (const text of lines) {
      const line = parseLine(text);
      if (!line) continue;
      const cls = classify(line, own);
      if (!cls) continue;
      const day = dayOf(line.at);
      addSample(pending, projectId, "", TIER_5M, bucketStart(line.at, TIER_5M), line, cls);
      addSample(pending, projectId, "", TIER_HOUR, bucketStart(line.at, TIER_HOUR), line, cls);
      addSample(pending, projectId, "", TIER_DAY, day, line, cls);
      addSample(pending, projectId, hostname, TIER_HOUR, bucketStart(line.at, TIER_HOUR), line, cls);
      addSample(pending, projectId, hostname, TIER_DAY, day, line, cls);
      if (countsAsVisit(line, cls)) {
        pending.visits.set(projectId, Math.max(pending.visits.get(projectId) ?? 0, line.at));
        const salt = saltFor(state, day);
        saltRotated ||= salt.rotated;
        if (salt.salt) {
          const hash = visitorHash(salt.salt, line.ip, line.agent);
          addVisitor(pending, projectId, "", day, hash);
          addVisitor(pending, projectId, hostname, day, hash);
        }
      }
      if (cls.page) addTop(pending, projectId, day, "path", cls.page);
      if (cls.from) addTop(pending, projectId, day, "referrer", cls.from);
    }
    position = advance(position, read, consumedBytes(chunk.length, consumed));
  }

  const lag = lagBytes(position, current, rotated);
  // A problem stays for a day, then goes with the next clean, caught-up look.
  // One found in the store after a restart starts its day now.
  if (problem || (stored?.lastError && !state.errorAt.has(hostname))) state.errorAt.set(hostname, now);
  const since = state.errorAt.get(hostname);
  const keep = problem ?? (since !== undefined && (lag > 0 || now - since < ERROR_KEEP_MS) ? (stored?.lastError ?? null) : null);
  if (!keep) state.errorAt.delete(hostname);
  pending.files.push({ hostname, projectId, state: position, readAt: now, lagBytes: lag, lastError: keep });

  const newest = Math.max(current?.mtimeMs ?? 0, rotated?.mtimeMs ?? 0);
  return { hostRead: { hostname, lag, quiet: now - newest >= QUIET_MS }, saltRotated };
}

async function readAll(now: number): Promise<void> {
  const state = collector();
  const db = await getDb();
  const settings = await loadTrafficSettings();
  const dir = trafficLogsDir();
  const present = namesWithLogs(dir);
  if (!settings.enabled && present.size === 0) return;

  const hosts = await db.selectFrom("project_hosts").select(["hostname", "project_id", "redirect_to"]).execute();
  const projectOf = new Map(hosts.filter((host) => !host.redirect_to).map((host) => [host.hostname, host.project_id]));
  const own = new Map<string, Set<string>>();
  for (const host of hosts) {
    const names = own.get(host.project_id) ?? new Set<string>();
    names.add(host.hostname);
    own.set(host.project_id, names);
  }

  if (!state.files) state.files = new Map((await loadFiles(db)).map((file) => [file.hostname, file]));
  if (!state.saltLoaded) {
    state.salt = parseTrafficSalt(await getSetting(TRAFFIC_SALT_SETTING));
    state.saltLoaded = true;
  }
  const dayOf = dayCache(await panelOffset());

  const pending: Pending = { samples: new Map(), visits: new Map(), sketches: new Map(), tops: new Map(), files: [] };
  const reads: HostRead[] = [];
  let saltRotated = false;
  for (const hostname of new Set([...(settings.enabled ? projectOf.keys() : []), ...present])) {
    const projectId = projectOf.get(hostname);
    if (!projectId) {
      // A name that is no longer served: its raw lines go with it.
      removeLogs(dir, hostname);
      state.files.delete(hostname);
      await forgetFile(db, hostname);
      continue;
    }
    const result = await readHost(state, pending, { dir, hostname, projectId, own: own.get(projectId) ?? new Set(), dayOf, now });
    if (result.hostRead) reads.push(result.hostRead);
    saltRotated ||= result.saltRotated;
  }
  if (saltRotated && state.salt) await setSetting(TRAFFIC_SALT_SETTING, JSON.stringify(state.salt));

  // Merged with what the store has, without touching the cache until the store took it.
  const sketches: SketchWrite[] = [];
  const nextSketches = new Map<string, Uint8Array>();
  for (const [id, sketch] of pending.sketches) {
    const base = state.sketches.get(id) ?? (await loadSketch(db, sketch.projectId, sketch.hostname, sketch.day)) ?? hllNew();
    const merged = hllMerge(Uint8Array.from(base), sketch.registers);
    nextSketches.set(id, merged);
    if (merged.some((value, i) => value !== base[i]) || !state.sketches.has(id)) sketches.push({ ...sketch, registers: merged });
  }
  const tops: TopWrite[] = [];
  const nextTops = new Map<string, Map<string, number>>();
  for (const [id, top] of pending.tops) {
    const merged = new Map(state.tops.get(id) ?? (await loadTop(db, top.projectId, top.day, top.kind)));
    for (const [value, hits] of top.counts) bumpTop(merged, value, hits);
    nextTops.set(id, merged);
    tops.push({ projectId: top.projectId, day: top.day, kind: top.kind, entries: topEntries(merged, TOP_KEEP) });
  }

  await writeTick(db, { now, samples: [...pending.samples.values()], tops, sketches, lastRequests: pending.visits, files: pending.files });

  for (const [id, registers] of nextSketches) state.sketches.set(id, registers);
  for (const [id, counts] of nextTops) state.tops.set(id, counts);
  for (const file of pending.files) {
    state.files.set(file.hostname, {
      hostname: file.hostname,
      projectId: file.projectId,
      state: file.state,
      readAt: file.readAt,
      lagBytes: file.lagBytes,
      lastError: file.lastError,
    });
  }

  // Turned off: once a log is read to its end and nginx has stopped writing it, it goes.
  if (!settings.enabled) {
    for (const read of reads) {
      if (read.lag > 0 || !read.quiet) continue;
      removeLogs(dir, read.hostname);
      state.files.delete(read.hostname);
      await forgetFile(db, read.hostname);
    }
  }
}

// --- Every hour ----------------------------------------------------------------------------------

/** The logs past their size or age move to `.1`, and nginx opens new ones with a single reload. */
async function rotate(now: number): Promise<void> {
  const state = collector();
  if (!state.files || trafficTestDir()) return;
  const found = await proxyProbe();
  if (!canApply(found)) return;
  const dir = trafficLogsDir();
  const renamedAt = Date.now();
  let renamed = 0;
  for (const [hostname, stored] of state.files) {
    const paths = logPaths(dir, hostname);
    const [current, rotated] = await Promise.all([statLog(paths.current), statLog(paths.rotated)]);
    // The `.1` there now goes: read to its end, or not one the reader follows.
    const previousRead = !rotated || rotated.ino !== stored.state.prevIno || stored.state.prevOffset >= rotated.size;
    if (!shouldRotate(current, now, previousRead)) continue;
    try {
      fs.rmSync(paths.rotated, { force: true });
      fs.renameSync(paths.current, paths.rotated);
      renamed++;
    } catch (err) {
      console.warn(`[traffic] Rotazione del log di ${hostname} non riuscita: ${message(err)}`);
    }
  }
  // An apply since the renames reloaded nginx already: it writes the new files.
  if (renamed > 0 && lastProxyReload() < renamedAt) {
    const result = await reopenAccessLogs();
    if (!result.ok) console.warn(`[traffic] nginx non ha riaperto i log: ${result.message}`);
  }
}

async function chores(now: number): Promise<void> {
  const state = collector();
  state.lastChoresAt = now;
  const settings = await loadTrafficSettings();
  if (settings.enabled) await rotate(now).catch((err) => console.warn(`[traffic] ${message(err)}`));

  const db = await getDb();
  const offset = await panelOffset();
  const today = dayStart(now, offset);
  const yesterday = dayStart(today - 1, offset);
  const lag = [...(state.files?.values() ?? [])].reduce((sum, file) => sum + file.lagBytes, 0);
  // Yesterday closes once its last lines are surely in, and the reader has them — or six hours on, whatever.
  const ready = now - today >= CLOSE_GRACE_MS && (lag === 0 || now - today >= CLOSE_LATEST_MS);
  const closed = await closeDays(db, ready ? today : yesterday);
  for (const day of closed) state.sketches.delete(key(day.projectId, day.hostname, day.day));
  if (ready && state.previousSalt && state.previousSalt.day < today) state.previousSalt = null;

  await purgeTraffic(db, now);
  // Lists and sketches of days that will not grow again.
  for (const id of [...state.tops.keys()]) {
    if (Number(id.split("\u0000")[1]) < yesterday) state.tops.delete(id);
  }
  for (const id of [...state.sketches.keys()]) {
    if (Number(id.split("\u0000")[2]) < yesterday) state.sketches.delete(id);
  }
}

async function tick(): Promise<void> {
  const state = collector();
  if (state.running) return;
  state.running = true;
  const now = Date.now();
  try {
    try {
      await readAll(now);
      state.lastError = null;
    } catch (err) {
      state.lastError = message(err);
      console.warn(`[traffic] ${state.lastError}`);
      // The store has the truth: the next tick starts from it.
      state.files = null;
      state.sketches.clear();
      state.tops.clear();
    }
    const due = state.lastChoresAt === 0 ? now - state.startedAt >= FIRST_CHORE_MS : now - state.lastChoresAt >= CHORE_MS;
    if (due) await chores(now).catch((err) => console.warn(`[traffic] ${message(err)}`));
  } finally {
    state.lastTickAt = now;
    state.running = false;
  }
}

/** Every 15 seconds, behind the schedulers' flag (`instrumentation.ts`); every second for the suite's stand-in. */
export function startTrafficCollector(): void {
  const state = collector();
  if (state.timer) return;
  state.startedAt = Date.now();
  state.timer = setInterval(() => void tick(), trafficTestDir() ? TEST_TICK_MS : TICK_MS);
  state.timer.unref?.();
}

/** Whether the reader runs in this process, and how its last look went. */
export function trafficReaderInfo(): { running: boolean; intervalMs: number; lastTickAt: number | null; lastError: string | null } {
  const state = collector();
  return {
    running: Boolean(state.timer),
    intervalMs: trafficTestDir() ? TEST_TICK_MS : TICK_MS,
    lastTickAt: state.lastTickAt,
    lastError: state.lastError,
  };
}
