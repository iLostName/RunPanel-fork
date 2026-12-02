import fs from "fs";
import path from "path";
import { createHmac } from "crypto";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGzip } from "zlib";
import { audit } from "@/lib/audit";
import { config } from "@/lib/config";
import { purposeKey } from "@/lib/crypto";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectsTable, ServicesTable } from "@/lib/db/schema";
import { RDB_HEADER_BYTES, canRestoreInto, engineImage, rdbIntoValkeyProblem } from "@/lib/service-versions";
import {
  analyzeRules,
  familyHasRules,
  ruleLabel,
  tableLabel,
  unacceptedPlain,
  type CopyRule,
  type RuleFamily,
} from "@/lib/data-copy/rules";
import { copyBlocker, databaseNameProblem, engineFamily } from "@/lib/data-copy/guards";
import { buildPlans, type TransformStats } from "@/lib/data-copy/plan";
import { PgCopyTransformer } from "@/lib/data-copy/pg-copy";
import { MysqlInsertTransformer } from "@/lib/data-copy/mysql-insert";
import {
  mongoDumpCall,
  mongoRestoreCall,
  mysqlAdminCall,
  mysqlCharsetSql,
  mysqlDumpCall,
  mysqlDumpers,
  mysqlEmptySql,
  mysqlKillSql,
  mysqlRestoreCall,
  mysqlSessionsSql,
  pgAdminCall,
  pgDumpCall,
  pgEmptyStatements,
  pgRestoreCall,
  pgSessionsSql,
  readTarget,
  redisDumpCall,
  writeTarget,
  type WriteTarget,
} from "@/lib/data-copy/commands";
import {
  countsByAction,
  maxBytesOf,
  outcomeSentence,
  redactEngineLine,
  redactEngineText,
  sizeProblem,
  spaceProblem,
  MAX_GB_SETTING,
  type CopyPhase,
} from "@/lib/data-copy/text";
import { DumpFormatError } from "@/lib/data-copy/lines";
import { getSetting } from "@/lib/settings";
import { AppendLogFile, logPathFor } from "../log-file";
import { DockerError, docker, dockerFromFile, dockerToFile, dockerTry } from "../docker/cli";
import { containerMounts } from "../docker/volumes";
import { processManager } from "../process-manager";
import { appIsUp } from "../project-restart";
import { busyMessage, isPanelClosing, PANEL_CLOSING_MESSAGE, tryLock } from "../project-lock";
import { databaseAdmin, serviceTarget } from "../service-databases";
import { FREE_SPACE_RESERVE } from "../backup/paths";
import { activeRestoreId, restoreRedis } from "../backup/restore";
import { notify } from "../notify";
import { activeDataCopy, claimDataCopy, markFinishing, markTouched, releaseDataCopy, DATA_COPY_BUSY_MESSAGE } from "./active";
import { containerRunning, destinationCounts, missingExtensions, plainSize, readSchema, ruleCounts } from "./inspect";
import { insertCopy, updateCopy, type CopyCounts } from "./store";

/**
 * One copy of production's data into an environment's database, from start
 * to end. In this order, each step only once the one before it held:
 *
 *  1. **check** — the guards again on rows read now, both databases up,
 *     production's schema read, the rules checked against it, the columns left
 *     in clear among those accepted, the size within the limit and the disk;
 *  2. **dump** — production read once, in one transaction, into a file 0600
 *     only this process reads, with the flags of a copy (lib/data-copy/commands.ts);
 *  3. **transform** — that file through the rules into a second one, and the
 *     first deleted at once: production's values never reach the destination,
 *     nor its binlog or its free pages, which an UPDATE afterwards would leave;
 *  4. **write** — the guards once more, then the environment's app stopped,
 *     its database emptied and the second file restored with the engine's own
 *     client; the rows counted against what was sent;
 *  5. **restart** — the app back up if it was.
 *
 * A failure or a stop after the destination was touched empties it: a copy
 * leaves either the whole anonymised data or nothing. Production is only ever
 * read — every command that writes takes a `WriteTarget`, made here from the
 * destination's row alone.
 */

export function copyTmpRoot(): string {
  return path.join(config.tmpDir, "data-copies");
}

export function copyLogPath(copyId: string): string {
  return logPathFor(path.join(config.logsDir, "data-copies"), copyId);
}

export interface StartCopyInput {
  copyId: string;
  environment: ProjectsTable;
  production: ProjectsTable;
  source: ServicesTable;
  target: ServicesTable;
  sourceDatabase: string | null;
  targetDatabase: string | null;
  rules: CopyRule[];
  rulesHash: string | null;
  /** `columnKey`s of the personal-looking columns whoever started it accepted in clear. */
  acceptedPlain: string[];
  /** Copied as it is: MongoDB, Redis, Valkey. */
  plain: boolean;
  userId: string;
  /** Started without a browser behind it — a token, an assistant — so its success is news too. */
  announceSuccess: boolean;
}

export type StartCopyOutcome = { ok: true; copyId: string } | { ok: false; status: number; error: string; code: string };

/**
 * Take the server and the environment for this copy and start it. Every
 * refusal here comes before anything is read: the 409s of a busy server.
 */
export async function startDataCopy(input: StartCopyInput): Promise<StartCopyOutcome> {
  if (isPanelClosing()) return { ok: false, status: 409, error: PANEL_CLOSING_MESSAGE, code: "panel_closing" };
  if (activeRestoreId()) {
    return { ok: false, status: 409, error: "È in corso un ripristino su questo server: aspetta che finisca.", code: "restore_running" };
  }
  // Both databases are held from here: nothing links them to another project until it ends.
  const controller = claimDataCopy(input.copyId, [input.source.id, input.target.id]);
  if (!controller) return { ok: false, status: 409, error: DATA_COPY_BUSY_MESSAGE, code: "busy" };
  const release = tryLock(input.environment.id, "data-copy");
  if (!release) {
    releaseDataCopy(input.copyId);
    return { ok: false, status: 409, error: busyMessage(input.environment.id), code: "project_busy" };
  }
  try {
    const now = nowIso();
    await insertCopy({
      id: input.copyId,
      environment_id: input.environment.id,
      source_service_id: input.source.id,
      target_service_id: input.target.id,
      source_database: input.sourceDatabase,
      target_database: input.targetDatabase,
      status: "running",
      phase: "check",
      bytes_total: null,
      rules_hash: input.rulesHash,
      plain: input.plain ? 1 : 0,
      started_by: input.userId,
      started_at: now,
      heartbeat_at: now,
    });
  } catch (err) {
    release();
    releaseDataCopy(input.copyId);
    throw err;
  }
  void execute(input, controller.signal)
    .catch((err) => console.error("[data-copy] A copy ended badly:", err instanceof Error ? err.message : err))
    .finally(() => {
      release();
      releaseDataCopy(input.copyId);
    });
  return { ok: true, copyId: input.copyId };
}

/**
 * Stop the copy under way, if it is this one and it can still be stopped:
 * once the destination holds the whole copy, checked, there is nothing left to
 * undo. What it touched before that is emptied by the copy itself.
 */
export function cancelDataCopy(copyId: string): "cancelling" | "finishing" | "not_running" {
  const active = activeDataCopy();
  if (!active || active.id !== copyId) return "not_running";
  if (active.finishing) return "finishing";
  active.controller.abort();
  return "cancelling";
}

/** An engine's words in an error, without a value it may quote; the panel's own sentences as they are. */
function failureText(err: unknown): string {
  if (err instanceof DockerError || err instanceof DumpFormatError) return redactEngineText(err.message);
  return err instanceof Error ? err.message : String(err);
}

class Cancelled extends Error {
  constructor() {
    super("Copia annullata.");
    this.name = "Cancelled";
  }
}

function stopIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new Cancelled();
}

/** The rows the copy decides on, read again now: whatever the route saw may have changed. */
async function currentRows(input: StartCopyInput) {
  const db = await getDb();
  const [environment, production, source, target] = await Promise.all([
    db.selectFrom("projects").selectAll().where("id", "=", input.environment.id).executeTakeFirst(),
    db.selectFrom("projects").selectAll().where("id", "=", input.production.id).executeTakeFirst(),
    db.selectFrom("services").selectAll().where("id", "=", input.source.id).executeTakeFirst(),
    db.selectFrom("services").selectAll().where("id", "=", input.target.id).executeTakeFirst(),
  ]);
  if (!environment) throw new Error("L'ambiente non c'è più.");
  if (!source) throw new Error("Il database della produzione non c'è più.");
  if (!target) throw new Error("Il database dell'ambiente non c'è più.");
  const blocker = copyBlocker({ environment, production: production ?? null, source, target });
  if (blocker) throw new Error(blocker);
  return { environment, production: production as ProjectsTable, source, target };
}

function keyedFor(productionId: string): (value: Uint8Array) => Uint8Array {
  // Derived once per copy: the same production gives the same fakes in every copy.
  const key = purposeKey(`data-copy:${productionId}`);
  return (value) => new Uint8Array(createHmac("sha256", key).update(value).digest());
}

function freeBytesAt(dir: string): number | null {
  try {
    const stat = fs.statfsSync(dir);
    return Number(stat.bsize) * Number(stat.bavail);
  } catch {
    return null;
  }
}

/** The rules' engine-side transformer, as a stream. */
function transformStream(transformer: { push(chunk: Uint8Array): Uint8Array[]; end(): Uint8Array[] }, onBytes: (n: number) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        onBytes(chunk.length);
        const parts = transformer.push(chunk);
        if (parts.length > 0) this.push(Buffer.concat(parts));
        callback();
      } catch (err) {
        callback(err as Error);
      }
    },
    flush(callback) {
      try {
        const parts = transformer.end();
        if (parts.length > 0) this.push(Buffer.concat(parts));
        callback();
      } catch (err) {
        callback(err as Error);
      }
    },
  });
}

/** Who else is connected to the destination's database, asked a few times: an app just stopped takes a moment to let go. */
async function refuseOpenSessions(family: string, target: WriteTarget, database: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    let open: number;
    if (family === "postgresql") {
      const call = pgAdminCall(target, [pgSessionsSql(database)]);
      const result = await dockerTry(call.argv, { env: call.env, timeout: 15_000 });
      if (!result) throw new Error("Il database dell'ambiente non risponde: niente è stato toccato.");
      open = Number(result.stdout.trim()) || 0;
    } else {
      const call = mysqlAdminCall(target, mysqlSessionsSql(database));
      const result = await dockerTry(call.argv, { env: call.env, timeout: 15_000 });
      if (!result) throw new Error("Il database dell'ambiente non risponde: niente è stato toccato.");
      open = result.stdout.split("\n").filter((line) => line.trim()).length;
    }
    if (open === 0) return;
  }
  throw new Error(
    `Ci sono ancora connessioni aperte sul database «${database}» dell'ambiente: chiudile e ripeti la copia. Niente è stato toccato.`
  );
}

/**
 * The destination's database emptied: dropped and made again for PostgreSQL
 * and MySQL, dropped for MongoDB, its files removed for Redis and Valkey.
 * `force` ends the sessions still on it — only on the way out of a copy that
 * wrote into it, never before.
 */
async function emptyDestination(service: ServicesTable, target: WriteTarget, database: string | null, force: boolean, emit: (line: string) => void): Promise<void> {
  const family = engineFamily(service.type);
  if (family === "postgresql" && database) {
    const call = pgAdminCall(target, pgEmptyStatements(database, force));
    await docker(call.argv, { env: call.env, timeout: 120_000 });
    return;
  }
  if (family === "mysql" && database) {
    if (force) {
      const sessions = mysqlAdminCall(target, mysqlSessionsSql(database));
      const open = await dockerTry(sessions.argv, { env: sessions.env, timeout: 15_000 });
      for (const id of open?.stdout.split("\n").map((line) => line.trim()).filter(Boolean) ?? []) {
        const sql = mysqlKillSql(id);
        if (!sql) continue;
        const kill = mysqlAdminCall(target, sql);
        await dockerTry(kill.argv, { env: kill.env, timeout: 15_000 });
      }
    }
    const read = mysqlAdminCall(target, mysqlCharsetSql(database));
    const current = await dockerTry(read.argv, { env: read.env, timeout: 15_000 });
    const [charset, collation] = (current?.stdout.trim().split("\t") ?? []).map((part) => part.trim() || null);
    const call = mysqlAdminCall(target, mysqlEmptySql(database, charset ?? null, collation ?? null));
    await docker(call.argv, { env: call.env, timeout: 120_000 });
    return;
  }
  if (family === "mongodb" && database) {
    await databaseAdmin("mongodb").drop(target, database);
    return;
  }
  if (family === "redis") {
    await emptyRedis(service, emit);
    return;
  }
  throw new Error(`Non so svuotare un database di tipo «${service.type}».`);
}

/**
 * Redis's and Valkey's data is a file: the server stopped, its dump and its
 * append-only files removed by a throwaway container of the same image, and
 * started again empty — what a failed restore leaves needs nothing more.
 */
async function emptyRedis(service: ServicesTable, emit: (line: string) => void): Promise<void> {
  const image = engineImage(service.type, service.version);
  const data = (await containerMounts(service.container_name)).find((mount) => mount.destination === "/data");
  const source = data?.name || data?.source;
  if (!image || !source) throw new Error("Non riesco a capire dove il database dell'ambiente tiene i dati.");
  emit("  svuoto il database dell'ambiente…");
  await dockerTry(["stop", service.container_name], { timeout: 60_000 });
  try {
    await docker(["run", "--rm", "-v", `${source}:/data`, image, "sh", "-c", "rm -f /data/dump.rdb /data/appendonly.aof; rm -rf /data/appendonlydir"], {
      timeout: 120_000,
    });
  } finally {
    await dockerTry(["start", service.container_name], { timeout: 60_000 });
  }
}

/** The first bytes of a gzipped file. */
async function gunzipHead(file: string, bytes: number): Promise<Uint8Array> {
  const { createGunzip } = await import("zlib");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const input = fs.createReadStream(file);
    const gunzip = createGunzip();
    const done = () => {
      input.destroy();
      gunzip.destroy();
      resolve(new Uint8Array(Buffer.concat(chunks).subarray(0, bytes)));
    };
    gunzip.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= bytes) done();
    });
    gunzip.on("end", done);
    gunzip.on("error", done);
    input.on("error", done);
    input.pipe(gunzip);
  });
}

function countsOf(rules: readonly CopyRule[], stats: TransformStats | null, family: string | null): CopyCounts {
  return {
    rules: rules.map((rule, index) => ({ label: ruleLabel(rule), action: rule.action, count: stats?.rules[index] ?? 0 })),
    tables: stats
      ? [...stats.tables.values()]
          .slice(0, 500)
          .map((t) => ({ label: family === "postgresql" ? tableLabel(t.schema, t.table) : t.table, rows: t.rows, removed: t.removed }))
      : [],
  };
}

/**
 * The destination, read again before it is emptied on the way out: still the
 * environment's, in the container that was written. Anything else — a
 * database linked elsewhere since, a container renamed — is left alone.
 */
async function cleanupTarget(input: StartCopyInput, written: WriteTarget): Promise<{ service: ServicesTable; write: WriteTarget } | null> {
  const db = await getDb();
  const [service, environment] = await Promise.all([
    db.selectFrom("services").selectAll().where("id", "=", input.target.id).executeTakeFirst(),
    db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", input.environment.id).executeTakeFirst(),
  ]);
  if (!service || !environment?.environment_of || service.project_id !== environment.id) return null;
  if (service.container_name !== written.containerName) return null;
  return { service, write: writeTarget(service.type, serviceTarget(service)) };
}

async function execute(input: StartCopyInput, signal: AbortSignal): Promise<void> {
  const id = input.copyId;
  const log = new AppendLogFile(copyLogPath(id));
  const emit = (line: string) => log.append(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  const engineLine = (line: string) => emit(`  ${redactEngineLine(line)}`);
  const dir = path.join(copyTmpRoot(), id);

  let phase: CopyPhase = "check";
  let bytesDone = 0;
  let bytesTotal: number | null = null;
  /** The destination has been touched: a failure or a stop from here empties it. */
  let touched = false;
  /** It holds the whole copy, checked: nothing undoes it any more. */
  let complete = false;
  let stoppedApp: { slug: string; runtime: string } | null = null;
  let failure: string | null = null;
  let warning: string | null = null;
  let cancelled = false;
  let stats: TransformStats | null = null;
  let write: WriteTarget | null = null;

  // The phase is written only here, awaited and in order: a restart reads it to
  // know whether the destination was touched, and a late write must never
  // take it back. The heartbeat writes progress only.
  const setPhase = async (next: CopyPhase) => {
    phase = next;
    bytesDone = 0;
    await updateCopy(id, { phase: next, bytes_done: 0, heartbeat_at: nowIso() });
  };
  const heartbeat = setInterval(() => {
    void updateCopy(id, { bytes_done: bytesDone, heartbeat_at: nowIso() }).catch(() => {});
  }, 2_000);
  heartbeat.unref?.();

  try {
    // --- 1. check -------------------------------------------------------------------------------
    emit("Controllo origine e destinazione…");
    let rows = await currentRows(input);
    const { source, target } = rows;
    const family = engineFamily(source.type);
    if (!family) throw new Error(`Non so copiare un database di tipo «${source.type}».`);
    for (const [role, name] of [["source", input.sourceDatabase], ["target", input.targetDatabase]] as const) {
      const problem = databaseNameProblem(family, name, role);
      if (problem) throw new Error(problem);
    }
    if (!(await containerRunning(source.container_name))) throw new Error("Il database della produzione è fermo: avvialo e riprova.");
    if (!(await containerRunning(target.container_name))) throw new Error("Il database dell'ambiente è fermo: avvialo e riprova.");
    const sourceAccess = readTarget(source.type, serviceTarget(source));
    const withRules = familyHasRules(family);
    let schema: Awaited<ReturnType<typeof readSchema>> | null = null;

    if (withRules) {
      const ruleFamily = family as RuleFamily;
      schema = await readSchema(ruleFamily, source.type, sourceAccess, input.sourceDatabase as string);
      if (schema.truncated) throw new Error("La produzione ha più di 2000 tabelle: una copia con regole non le legge tutte.");
      // Removals only: whether one breaks a foreign key depends on whether it finds rows.
      const removals = input.rules.map((rule, index) => ({ index, rule })).filter(({ rule }) => rule.action === "remove");
      const counts = await ruleCounts(ruleFamily, source.type, sourceAccess, input.sourceDatabase as string, removals, input.rules.length);
      const analysis = analyzeRules({ family: ruleFamily, schema: schema.schema, rules: input.rules, counts });
      if (analysis.errors.length > 0) throw new Error(`Le regole non vanno bene: ${analysis.errors[0]}`);
      const unaccepted = unacceptedPlain(analysis.plain, input.acceptedPlain);
      if (unaccepted.length > 0) {
        throw new Error(
          `Restano in chiaro colonne che sembrano personali e che nessuno ha confermato: ${unaccepted.map((c) => c.label).slice(0, 5).join(", ")}. Rifai l'anteprima.`
        );
      }
      if (family === "postgresql") {
        const missing = await missingExtensions(serviceTarget(target), schema.extensions);
        if (missing && missing.length > 0) throw new Error(`Il database dell'ambiente non ha le estensioni ${missing.join(", ")}: la copia fallirebbe.`);
      }
      bytesTotal = schema.schema.tables.reduce((sum, table) => sum + (table.bytes ?? 0), 0);
    } else {
      if (!input.plain) throw new Error("Questo database si copia così com'è: serve la conferma «Copia senza anonimizzazione».");
      bytesTotal = await plainSize(source, sourceAccess, input.sourceDatabase);
    }
    const limit = maxBytesOf(await getSetting(MAX_GB_SETTING));
    const tooBig = sizeProblem(bytesTotal, limit) ?? spaceProblem(bytesTotal, freeBytesAt(config.dataDir), FREE_SPACE_RESERVE);
    if (tooBig) throw new Error(tooBig);
    await updateCopy(id, { bytes_total: bytesTotal });
    stopIfCancelled(signal);

    // --- 2. dump ----------------------------------------------------------------------------------
    await setPhase("dump");
    emit("Leggo la produzione…");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const raw = path.join(dir, "production.dump");
    const watch = setInterval(() => {
      try {
        bytesDone = fs.statSync(raw).size;
      } catch {
        /* not there yet */
      }
    }, 1_000);
    let restoreFile: string;
    let restoreCompressed: boolean;
    try {
      if (family === "postgresql") {
        const call = pgDumpCall(sourceAccess, input.sourceDatabase as string);
        await dockerToFile(call.argv, raw, { env: call.env, compress: false, onStderr: engineLine, signal });
      } else if (family === "mysql") {
        // The image's own dumper: MariaDB 11 has only mariadb-dump.
        let binary: string | null = null;
        for (const candidate of mysqlDumpers(source.type)) {
          const found = await dockerTry(["exec", source.container_name, "sh", "-c", `command -v ${candidate}`], { timeout: 10_000 });
          if (found?.stdout.trim()) {
            binary = candidate;
            break;
          }
        }
        if (!binary) throw new Error("L'immagine del database della produzione non ha un programma per il dump.");
        const call = mysqlDumpCall(sourceAccess, binary, input.sourceDatabase as string);
        await dockerToFile(call.argv, raw, { env: call.env, compress: false, onStderr: engineLine, signal });
      } else if (family === "mongodb") {
        const call = mongoDumpCall(sourceAccess, input.sourceDatabase as string);
        await dockerToFile(call.argv, raw, { env: call.env, compress: false, onStderr: engineLine, signal });
      } else {
        // Redis and Valkey: a snapshot read over the wire, never a BGSAVE that makes production write.
        const call = redisDumpCall(sourceAccess);
        try {
          await dockerToFile(call.argv, raw, { env: call.env, compress: true, onStderr: engineLine, signal });
        } catch (err) {
          if (signal.aborted) throw err;
          throw new Error(
            `Il database della produzione non dà un'istantanea con --rdb - (${failureText(err)}): una versione più recente sì. Niente è stato scritto.`
          );
        }
      }
    } finally {
      clearInterval(watch);
    }
    emit(`  letti ${(fs.statSync(raw).size / 1024 / 1024).toFixed(1)} MB`);
    stopIfCancelled(signal);

    // --- 3. transform -------------------------------------------------------------------------------
    await setPhase("transform");
    if (withRules) {
      emit(input.rules.length > 0 ? `Anonimizzo con ${input.rules.length} regol${input.rules.length === 1 ? "a" : "e"}…` : "Preparo la copia: nessuna regola…");
      const plans = buildPlans(input.rules, schema?.schema ?? null);
      const keyed = keyedFor(rows.production.id);
      const transformer =
        family === "postgresql"
          ? new PgCopyTransformer(plans, keyed, input.rules.length)
          : new MysqlInsertTransformer(plans, keyed, input.rules.length);
      const clean = path.join(dir, "copy.sql.gz");
      try {
        await pipeline(
          fs.createReadStream(raw),
          transformStream(transformer, (n) => (bytesDone += n)),
          createGzip({ level: 1 }),
          fs.createWriteStream(clean, { mode: 0o600 }),
          { signal }
        );
      } finally {
        // Production's values, in clear: gone as soon as they are read, whatever happened.
        fs.rmSync(raw, { force: true });
      }
      stats = transformer.stats;
      restoreFile = clean;
      restoreCompressed = true;
    } else {
      emit("Si copia così com'è: le regole non valgono per questo tipo di database.");
      restoreFile = raw;
      restoreCompressed = family === "redis";
      if (source.type === "redis" && target.type === "valkey") {
        // Read before anything is stopped: Valkey refuses a newer Redis format only when it starts.
        const problem = rdbIntoValkeyProblem(await gunzipHead(raw, RDB_HEADER_BYTES));
        if (problem) throw new Error(problem);
      } else if (family === "redis" && !canRestoreInto(source.type, target.type)) {
        throw new Error("Questi due database non leggono lo stesso formato.");
      }
    }
    stopIfCancelled(signal);

    // --- 4. prepare: the app stopped, its connections gone, nothing touched ------------------------------
    await setPhase("prepare");
    rows = await currentRows(input);
    const environment = rows.environment;
    if (await appIsUp(environment)) {
      emit("Fermo l'app dell'ambiente…");
      stoppedApp = { slug: environment.slug, runtime: environment.runtime_type };
    }
    await processManager.stop(environment.slug, environment.runtime_type).catch(() => {});
    if (family === "postgresql" || family === "mysql") {
      await refuseOpenSessions(family, writeTarget(rows.target.type, serviceTarget(rows.target)), input.targetDatabase as string);
    }
    stopIfCancelled(signal);

    // --- 5. write -------------------------------------------------------------------------------------
    // The guards one last time, right before the first write, on rows read now;
    // and the phase saved before anything is touched, so that a restart of the
    // panel from here on empties the destination, and not before.
    rows = await currentRows(input);
    write = writeTarget(rows.target.type, serviceTarget(rows.target));
    await setPhase("write");
    emit("Svuoto il database dell'ambiente…");
    touched = true;
    markTouched(id);
    if (family !== "redis") await emptyDestination(rows.target, write, input.targetDatabase, false, emit);
    emit("Scrivo i dati…");
    if (family === "postgresql") {
      const call = pgRestoreCall(write, input.targetDatabase as string);
      await dockerFromFile(call.argv, restoreFile, { env: call.env, decompress: restoreCompressed, onStderr: engineLine, signal });
    } else if (family === "mysql") {
      const call = mysqlRestoreCall(write, input.targetDatabase as string);
      await dockerFromFile(call.argv, restoreFile, { env: call.env, decompress: restoreCompressed, onStderr: engineLine, signal });
    } else if (family === "mongodb") {
      // Not stopped halfway: mongorestore would go on inside its container after
      // its client was killed, and fill the database again behind the emptying.
      // A stop waits for it, then empties.
      const call = mongoRestoreCall(write, input.sourceDatabase as string, input.targetDatabase as string);
      await dockerFromFile(call.argv, restoreFile, { env: call.env, decompress: false, onStderr: engineLine });
    } else {
      await restoreRedis(rows.target, restoreFile, emit);
    }
    stopIfCancelled(signal);

    // What arrived, against what was sent: a table short of rows is a copy that did not work.
    if (stats && withRules) {
      const tables = [...stats.tables.values()];
      const counted = await destinationCounts(family as RuleFamily, rows.target.type, write, input.targetDatabase as string, tables);
      const short = tables.filter((t, index) => counted.get(index) !== t.rows);
      if (short.length > 0) {
        const t = short[0];
        throw new Error(
          `Nel database dell'ambiente ${family === "postgresql" ? tableLabel(t.schema, t.table) : t.table} ha ${counted.get(tables.indexOf(t)) ?? "?"} righe invece di ${t.rows}.`
        );
      }
      emit(`  righe controllate in ${tables.length} tabell${tables.length === 1 ? "a" : "e"}`);
    }
    stopIfCancelled(signal);
    // The point of no return: the destination holds the whole copy, checked.
    complete = true;
    markFinishing(id);

    // --- 6. restart -------------------------------------------------------------------------------------
    // Saved before the app is touched: a restart of the panel from here keeps the data.
    await setPhase("restart").catch(() => {});
    if (stoppedApp) {
      emit("Riavvio l'app dell'ambiente…");
      const app = stoppedApp;
      stoppedApp = null;
      try {
        await processManager.restart(app.slug, app.runtime);
      } catch (err) {
        // The data is there and stays: only the app did not come back.
        warning = `I dati sono stati copiati, ma l'app non è ripartita: ${failureText(err)} Avviala dalla pagina dell'ambiente.`;
        emit(warning);
      }
    }
    phase = "done";
    emit("Copia completata.");
  } catch (err) {
    cancelled = signal.aborted || err instanceof Cancelled;
    failure = cancelled ? "Copia annullata." : failureText(err);
    emit(cancelled ? "Copia annullata." : `ERRORE: ${failure}`);
    if (touched && !complete && write) {
      // Either the whole anonymised data or nothing: never half of it. Only
      // if it is still the environment's database, read again now.
      try {
        const again = await cleanupTarget(input, write);
        if (!again) {
          failure = `${failure} Il database non risulta più dell'ambiente: non l'ho svuotato.`;
        } else {
          emit("Svuoto il database dell'ambiente, che la copia aveva cominciato a scrivere…");
          await emptyDestination(again.service, again.write, input.targetDatabase, true, emit);
          failure = `${failure} Il database dell'ambiente è stato svuotato.`;
        }
      } catch (cleanup) {
        failure = `${failure} Non sono riuscito a svuotare il database dell'ambiente: ${failureText(cleanup)}`;
      }
      emit(failure);
    }
  } finally {
    clearInterval(heartbeat);
    // Nothing stays down because of a copy.
    if (stoppedApp) {
      try {
        emit("Riavvio l'app dell'ambiente…");
        await processManager.restart(stoppedApp.slug, stoppedApp.runtime);
      } catch (err) {
        emit(`Non sono riuscito a riavviare l'app: ${failureText(err)}`);
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // Left for the next boot, which removes every copy's folder.
      emit(`Non sono riuscito a cancellare i file temporanei: ${err instanceof Error ? err.message : String(err)}`);
    }
    log.flush();
    await finish(input, { failure, warning, cancelled, phase, stats });
  }
}

async function finish(
  input: StartCopyInput,
  result: { failure: string | null; warning: string | null; cancelled: boolean; phase: CopyPhase; stats: TransformStats | null }
): Promise<void> {
  const status = result.cancelled ? "cancelled" : result.failure ? "failed" : "success";
  const family = engineFamily(input.source.type);
  const counts = countsOf(input.rules, result.stats, family);
  const outcome = status === "success" ? outcomeSentence(countsByAction(input.rules.map((r) => r.action), counts.rules.map((r) => r.count)), input.plain) : null;
  try {
    await updateCopy(input.copyId, {
      status,
      phase: status === "success" ? "done" : result.phase,
      counts: JSON.stringify(counts),
      // A copy that worked may still say why its app did not come back.
      error: result.failure ?? result.warning,
      finished_at: nowIso(),
      heartbeat_at: nowIso(),
    });
  } catch (err) {
    console.error("[data-copy] Could not record the end of a copy:", err instanceof Error ? err.message : err);
  }

  const source = input.source.display_name || input.source.name;
  const target = input.target.display_name || input.target.name;
  // Its end, whatever it was, under whoever started it; a stop is also recorded by whoever pressed it.
  await audit({
    userId: input.userId,
    category: "backup",
    action: "data-copy.finish",
    scope: "project",
    scopeId: input.environment.id,
    detail:
      status === "success"
        ? `«${source}» → «${target}»: ${input.plain ? "copiato così com'è" : `${input.rules.length} regole. ${outcome}`}`
        : status === "cancelled"
          ? `«${source}» → «${target}»: annullata`
          : `«${source}» → «${target}»: non riuscita (${(result.failure ?? "").slice(0, 200)})`,
  });

  if (status === "failed" || (status === "success" && input.announceSuccess)) {
    void notify({
      key: "data-copy.finished",
      name: input.environment.name,
      environment: input.environment.environment === "preview" ? "preview" : "staging",
      ok: status === "success",
      source,
      target,
      outcome,
      error: status === "failed" ? result.failure : null,
      projectId: input.environment.id,
    });
  }
}

/** Times the boot tries to empty a destination a restart left half written, and how far apart: Docker may still be starting it. */
const EMPTY_ATTEMPTS = 10;
const EMPTY_DELAY_MS = 15_000;

/**
 * At boot: a copy still `running` was cut short by the restart. It becomes
 * `failed`; one that was writing has its destination emptied — in the
 * background, a few times while Docker starts its containers, with the
 * environment held so that nothing starts its app on half a database
 * meanwhile — and the files it left are removed. Its app stays stopped:
 * started on the emptied database, it would do more harm than good.
 */
export async function reconcileDataCopies(): Promise<void> {
  try {
    fs.rmSync(copyTmpRoot(), { recursive: true, force: true });
  } catch (err) {
    console.error("[data-copy] Could not remove the temporary files of interrupted copies:", err instanceof Error ? err.message : err);
  }
  const db = await getDb();
  const running = await db.selectFrom("data_copies").selectAll().where("status", "=", "running").execute();
  for (const copy of running) {
    const writing = copy.phase === "write";
    const message =
      copy.phase === "restart"
        ? "Il pannello si è riavviato prima di riaccendere l'ambiente: i dati sono stati copiati, avvia l'app quando vuoi."
        : writing
          ? "Il pannello si è riavviato mentre scrivevo nel database dell'ambiente: lo svuoto."
          : copy.phase === "prepare"
            ? "Il pannello si è riavviato mentre fermavo l'app dell'ambiente: niente è stato scritto, avviala quando vuoi."
            : "Il pannello si è riavviato durante la copia: niente è stato scritto nell'ambiente.";
    await db
      .updateTable("data_copies")
      .set({ status: "failed", error: message, finished_at: nowIso(), heartbeat_at: nowIso() })
      .where("id", "=", copy.id)
      .execute();
    const environment = await db.selectFrom("projects").selectAll().where("id", "=", copy.environment_id).executeTakeFirst();
    if (writing && environment) {
      // Taken now, before the autostart looks at it: released once emptied.
      const release = tryLock(environment.id, "data-copy");
      void emptyAfterRestart(copy.id, copy.target_service_id, copy.target_database, environment).finally(() => release?.());
    }
    if (environment && copy.phase !== "restart") {
      void notify({
        key: "data-copy.finished",
        name: environment.name,
        environment: environment.environment === "preview" ? "preview" : "staging",
        ok: false,
        source: "",
        target: "",
        outcome: null,
        error: message,
        projectId: environment.id,
      });
    }
  }
}

async function emptyAfterRestart(copyId: string, targetId: string, database: string | null, environment: ProjectsTable): Promise<void> {
  const db = await getDb();
  let outcome = "";
  await processManager.stop(environment.slug, environment.runtime_type).catch(() => {});
  for (let attempt = 1; attempt <= EMPTY_ATTEMPTS; attempt++) {
    try {
      const target = await db.selectFrom("services").selectAll().where("id", "=", targetId).executeTakeFirst();
      if (!target) throw new Error("il database dell'ambiente non c'è più");
      // The guards hold here too: only ever a database of this environment.
      const owner = target.project_id
        ? await db.selectFrom("projects").select(["id", "environment_of"]).where("id", "=", target.project_id).executeTakeFirst()
        : null;
      if (!owner?.environment_of || owner.id !== environment.id) {
        outcome = "Il pannello si è riavviato mentre scrivevo nel database dell'ambiente, che non risulta più dell'ambiente: non l'ho toccato.";
        break;
      }
      if (engineFamily(target.type) !== "redis" && !(await containerRunning(target.container_name))) throw new Error("il database dell'ambiente non è ancora partito");
      await emptyDestination(target, writeTarget(target.type, serviceTarget(target)), database, true, () => {});
      outcome = "Il pannello si è riavviato mentre scrivevo nel database dell'ambiente: l'ho svuotato. L'app è rimasta ferma.";
      break;
    } catch (err) {
      outcome = `Il pannello si è riavviato mentre scrivevo nel database dell'ambiente, e non sono riuscito a svuotarlo: ${failureText(err)}`;
      if (attempt < EMPTY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, EMPTY_DELAY_MS));
    }
  }
  await db.updateTable("data_copies").set({ error: outcome }).where("id", "=", copyId).execute().catch(() => {});
}

/** The last lines of a copy's log, for expert mode. */
export function copyLogTail(copyId: string, maxBytes = 64 * 1024): string | null {
  try {
    const file = copyLogPath(copyId);
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const length = Math.min(maxBytes, stat.size);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, stat.size - length);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
