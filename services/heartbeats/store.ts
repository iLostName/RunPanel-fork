import crypto from "crypto";
import { getDb, nowIso } from "@/lib/db";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { describeCron, isValidTimeZone, nextAfter, parseCron } from "@/lib/cron";
import type { HeartbeatChecksTable, HeartbeatPingsTable } from "@/lib/db/schema";
import {
  PINGS_KEPT,
  applyPing,
  heartbeatState,
  nextDue,
  periodWords,
  type HeartbeatCause,
  type HeartbeatNotice,
  type HeartbeatPingKind,
  type HeartbeatRecord,
  type HeartbeatScheduleKind,
  type HeartbeatState,
  type PingRequest,
} from "@/lib/heartbeat-rules";
import { cronSentence } from "@/lib/schedule";
import { redactValues } from "@/lib/redact";
import { generateId } from "@/lib/utils";
import { knownValues } from "@/services/project-env";
import { panelTimeZone } from "@/services/tasks/store";

/**
 * Reading and writing the checks of the cron jobs, and their pings.
 *
 * The rules are `lib/heartbeat-rules.ts`; this is the store, the secret of
 * each address, and the one door every change of a check's state goes
 * through (`withCheck`): a ping and the watcher's sweep may meet on the same
 * check, and the second must read what the first wrote.
 */

/** The address's secret: 16 random bytes, 22 characters of base64url. */
export function newToken(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** Sealed for this use only, so the page can show the address again. */
export function sealToken(token: string): string {
  return encrypt(token, "heartbeat");
}

export function openToken(sealed: string): string | null {
  return tryDecrypt(sealed, "heartbeat");
}

export function pingPath(token: string): string {
  return `/api/webhooks/hb/${token}`;
}

/**
 * The check a ping's secret names, or null. Looked up by its hash, then the
 * hashes compared in constant time: what the database's comparison could
 * reveal is a hash, never the secret.
 */
export async function checkByToken(token: string): Promise<HeartbeatChecksTable | null> {
  const hash = hashToken(token);
  const db = await getDb();
  const row = await db.selectFrom("heartbeat_checks").selectAll().where("token_hash", "=", hash).executeTakeFirst();
  if (!row) return null;
  const stored = Buffer.from(row.token_hash, "hex");
  const given = Buffer.from(hash, "hex");
  return stored.length === given.length && crypto.timingSafeEqual(stored, given) ? row : null;
}

export async function getCheck(id: string): Promise<HeartbeatChecksTable | null> {
  const db = await getDb();
  return (await db.selectFrom("heartbeat_checks").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

// --- The record the rules work on ---------------------------------------------------------

function ms(iso: string | null): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

export function recordOf(row: HeartbeatChecksTable): HeartbeatRecord {
  return {
    status: row.status,
    paused: row.paused === 1,
    dueAt: ms(row.due_at),
    graceMs: row.grace_sec * 1000,
    lastPingAt: ms(row.last_ping_at),
    startedAt: ms(row.last_start_at),
    statusSince: ms(row.status_since) ?? ms(row.created_at) ?? Date.now(),
    lastPingKind: row.last_ping_kind,
    lastDurationMs: row.last_duration_ms,
    notifiedDown: row.notified_down === 1,
    downCause: row.down_cause,
  };
}

export function patchOf(record: HeartbeatRecord): Partial<HeartbeatChecksTable> {
  return {
    status: record.status,
    status_since: iso(record.statusSince) ?? nowIso(),
    due_at: iso(record.dueAt),
    last_ping_at: iso(record.lastPingAt),
    last_ping_kind: record.lastPingKind,
    last_start_at: iso(record.startedAt),
    last_duration_ms: record.lastDurationMs,
    notified_down: record.notifiedDown ? 1 : 0,
    down_cause: record.downCause,
    paused: record.paused ? 1 : 0,
  };
}

/** The zone a cron line is read in: its own, the panel's, then UTC. */
export async function zoneFor(row: Pick<HeartbeatChecksTable, "timezone">): Promise<string> {
  return row.timezone && isValidTimeZone(row.timezone) ? row.timezone : panelTimeZone();
}

/** When the ping after one at `from` is expected, for this check's schedule. */
export async function dueFor(
  row: Pick<HeartbeatChecksTable, "schedule_kind" | "period_sec" | "cron" | "timezone">
): Promise<(fromMs: number) => number | null> {
  if (row.schedule_kind === "period") return (from) => nextDue({ kind: "period", periodSec: row.period_sec }, from, () => null);
  const parsed = parseCron(row.cron ?? "");
  if (!parsed.ok) return () => null;
  const zone = await zoneFor(row);
  return (from) => nextDue({ kind: "cron", periodSec: null }, from, (at) => nextAfter(parsed.spec, new Date(at), zone)?.getTime() ?? null);
}

/** The schedule in words: "ogni 5 minuti", "ogni giorno alle 03:00". */
export function scheduleWords(row: Pick<HeartbeatChecksTable, "schedule_kind" | "period_sec" | "cron">): string {
  if (row.schedule_kind === "period") return row.period_sec ? periodWords(row.period_sec) : "";
  return row.cron ? cronSentence(row.cron, describeCron(row.cron)) : "";
}

// --- One door per check ---------------------------------------------------------------------

const globalRef = globalThis as typeof globalThis & { __runpanelHeartbeatLocks?: Map<string, Promise<unknown>> };

/**
 * Run `fn` alone for this check: a ping, the watcher, a pause. Each reads the
 * row again inside, so none of them writes over what another just did. In
 * memory, which is enough: one process serves the panel.
 */
export async function withCheck<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalRef.__runpanelHeartbeatLocks ??= new Map());
  const previous = locks.get(id) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(id, tail);
  try {
    return await run;
  } finally {
    if (locks.get(id) === tail) locks.delete(id);
  }
}

/** Write a record back, with nothing else. */
export async function saveRecord(id: string, record: HeartbeatRecord): Promise<void> {
  const db = await getDb();
  await db.updateTable("heartbeat_checks").set(patchOf(record)).where("id", "=", id).execute();
}

// --- Pings -------------------------------------------------------------------------------------

export interface PingMeta {
  at: number;
  ip: string | null;
  userAgent: string | null;
  body: string | null;
}

export interface ReceivedPing {
  row: HeartbeatChecksTable;
  before: HeartbeatRecord;
  after: HeartbeatRecord;
  notice: HeartbeatNotice;
}

/**
 * A ping: written to the history, applied to the check, the history pruned to
 * its last hundred. Null when the check went while the ping waited its turn.
 */
export async function receivePing(checkId: string, ping: PingRequest, meta: PingMeta): Promise<ReceivedPing | null> {
  return withCheck(checkId, async () => {
    const row = await getCheck(checkId);
    if (!row) return null;
    const before = recordOf(row);
    const { check: after, notice } = applyPing(before, ping, meta.at, await dueFor(row));
    const ended = ping.kind === "success" || ping.kind === "fail";
    // What a script sends is its own output: a value of the project's
    // variables printed by mistake never reaches the history in clear, nor a
    // git credential or a private key (lib/redact.ts).
    const body = meta.body === null ? null : redactValues(meta.body, row.project_id ? await knownValues(row.project_id) : []);

    const db = await getDb();
    await db
      .insertInto("heartbeat_pings")
      .values({
        id: generateId(),
        check_id: row.id,
        at: new Date(meta.at).toISOString(),
        kind: ping.kind,
        exit_code: ping.exitCode,
        duration_ms: ended ? after.lastDurationMs : null,
        source_ip: meta.ip?.slice(0, 64) ?? null,
        user_agent: meta.userAgent,
        body,
      })
      .execute();
    if (ping.kind !== "log") await saveRecord(row.id, after);
    await prunePings(row.id);
    return { row, before, after, notice };
  });
}

async function prunePings(checkId: string): Promise<void> {
  const db = await getDb();
  const edge = await db
    .selectFrom("heartbeat_pings")
    .select("at")
    .where("check_id", "=", checkId)
    .orderBy("at", "desc")
    .limit(1)
    .offset(PINGS_KEPT - 1)
    .executeTakeFirst();
  if (edge) await db.deleteFrom("heartbeat_pings").where("check_id", "=", checkId).where("at", "<", edge.at).execute();
}

export interface PingView {
  id: string;
  at: string;
  kind: HeartbeatPingKind;
  exitCode: number | null;
  durationMs: number | null;
  ip: string | null;
  userAgent: string | null;
  /** What a POST carried: only for whoever may read the project's logs. */
  body: string | null;
  hasBody: boolean;
}

export async function listPings(checkId: string, withBodies: boolean): Promise<PingView[]> {
  const db = await getDb();
  const rows = await db
    .selectFrom("heartbeat_pings")
    .selectAll()
    .where("check_id", "=", checkId)
    .orderBy("at", "desc")
    .limit(PINGS_KEPT)
    .execute();
  return rows.map((row: HeartbeatPingsTable) => ({
    id: row.id,
    at: row.at,
    kind: row.kind,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    ip: row.source_ip,
    userAgent: row.user_agent,
    body: withBodies ? row.body : null,
    hasBody: Boolean(row.body),
  }));
}

// --- Views ---------------------------------------------------------------------------------------

export interface HeartbeatView {
  id: string;
  name: string;
  projectId: string | null;
  projectName: string | null;
  scheduleKind: HeartbeatScheduleKind;
  periodSec: number | null;
  cron: string | null;
  timezone: string | null;
  /** In words: "ogni 5 minuti", "ogni giorno alle 03:00". */
  schedule: string;
  graceSec: number;
  state: HeartbeatState;
  downCause: HeartbeatCause | null;
  statusSince: string;
  lastPingAt: string | null;
  lastPingKind: HeartbeatPingKind | null;
  lastDurationMs: number | null;
  /** When the next ping is expected. */
  dueAt: string | null;
  paused: boolean;
  /** May edit, pause, renew and delete it — and so sees its address. */
  canManage: boolean;
  /** The address, for whoever manages the check: `path` always, `url` when the panel knows its own. */
  path: string | null;
  createdAt: string;
  updatedAt: string;
}

export function heartbeatView(
  row: HeartbeatChecksTable,
  opts: { projectName: string | null; canManage: boolean; now?: number }
): HeartbeatView {
  const token = opts.canManage ? openToken(row.token_sealed) : null;
  return {
    id: row.id,
    name: row.name,
    projectId: row.project_id,
    projectName: opts.projectName,
    scheduleKind: row.schedule_kind,
    periodSec: row.period_sec,
    cron: row.cron,
    timezone: row.timezone,
    schedule: scheduleWords(row),
    graceSec: row.grace_sec,
    state: heartbeatState(recordOf(row), opts.now ?? Date.now()),
    downCause: row.status === "down" ? row.down_cause : null,
    statusSince: row.status_since,
    lastPingAt: row.last_ping_at,
    lastPingKind: row.last_ping_kind,
    lastDurationMs: row.last_duration_ms,
    dueAt: row.due_at,
    paused: row.paused === 1,
    canManage: opts.canManage,
    path: token ? pingPath(token) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A new check's row: never heard from, its address fresh. */
export function newCheckRow(input: {
  name: string;
  projectId: string | null;
  scheduleKind: HeartbeatScheduleKind;
  periodSec: number | null;
  cron: string | null;
  timezone: string | null;
  graceSec: number;
  createdBy: string | null;
}): { row: HeartbeatChecksTable; token: string } {
  const token = newToken();
  const now = nowIso();
  return {
    token,
    row: {
      id: generateId(),
      name: input.name,
      project_id: input.projectId,
      token_hash: hashToken(token),
      token_sealed: sealToken(token),
      schedule_kind: input.scheduleKind,
      period_sec: input.scheduleKind === "period" ? input.periodSec : null,
      cron: input.scheduleKind === "cron" ? input.cron : null,
      timezone: input.scheduleKind === "cron" ? input.timezone : null,
      grace_sec: input.graceSec,
      status: "new",
      status_since: now,
      down_cause: null,
      last_ping_at: null,
      last_ping_kind: null,
      last_start_at: null,
      last_duration_ms: null,
      due_at: null,
      notified_down: 0,
      paused: 0,
      created_by: input.createdBy,
      created_at: now,
      updated_at: now,
    },
  };
}
