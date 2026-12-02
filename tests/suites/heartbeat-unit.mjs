import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The checks of the cron jobs, without a server (`lib/heartbeat-rules.ts`):
 * what a ping's path means, when the next one is due — a period, or a cron
 * line in its zone — what a check is at an instant, what a ping does to it,
 * when the watcher says «giù» and that it says it once per outage, what a
 * panel that was off does to the deadlines, and the projects' scheduled
 * tasks read in the same states. Then migration 062, twice over one store.
 */
export const meta = { name: "heartbeat-unit", needsDocker: false, drivers: [], standalone: true };

const MIN = 60_000;
const HOUR = 60 * MIN;

export async function run({ repoRoot }) {
  const r = createReporter("heartbeat-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const h = await load("lib", "heartbeat-rules.ts");
  const cron = await load("lib", "cron.ts");

  // --- the path ----------------------------------------------------------------------------
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  r.check("the bare address worked", same(h.parsePing([]), { kind: "success", exitCode: null }));
  r.check("/start, /fail and /log", h.parsePing(["start"])?.kind === "start" && h.parsePing(["fail"])?.kind === "fail" && h.parsePing(["log"])?.kind === "log");
  r.check("an exit code of 0 worked", same(h.parsePing(["0"]), { kind: "success", exitCode: 0 }));
  r.check("any other failed, with its code", same(h.parsePing(["2"]), { kind: "fail", exitCode: 2 }) && h.parsePing(["255"])?.exitCode === 255);
  r.check("past 255 is no exit code", h.parsePing(["256"]) === null);
  r.check("nor is a leading zero, a sign or a word", h.parsePing(["01"]) === null && h.parsePing(["-1"]) === null && h.parsePing(["ok"]) === null);
  r.check("two parts mean nothing", h.parsePing(["start", "now"]) === null);
  r.check("a token has the shape the panel makes", h.isTokenShape("A".repeat(22)) && h.isTokenShape("abc_-".padEnd(22, "x")));
  r.check("anything else is not one", !h.isTokenShape("short") && !h.isTokenShape("a".repeat(23)) && !h.isTokenShape("a/b".padEnd(22, "x")));

  // --- when the next ping is due ----------------------------------------------------------------
  const T0 = Date.UTC(2026, 0, 15, 9, 0);
  r.check("a period later", h.nextDue({ kind: "period", periodSec: 300 }, T0, () => null) === T0 + 5 * MIN);
  r.check("a period of nothing never fires", h.nextDue({ kind: "period", periodSec: 0 }, T0, () => null) === null);
  {
    const parsed = cron.parseCron("0 3 * * *");
    const next = (from) => cron.nextAfter(parsed.spec, new Date(from), "Europe/Rome")?.getTime() ?? null;
    const due = h.nextDue({ kind: "cron", periodSec: null }, Date.UTC(2026, 0, 15, 2, 30), next);
    r.check("a cron line in its zone: 03:00 in Rome is 02:00 UTC in winter", due === Date.UTC(2026, 0, 16, 2, 0), new Date(due).toISOString());
    const summer = h.nextDue({ kind: "cron", periodSec: null }, Date.UTC(2026, 6, 15, 2, 30), next);
    r.check("and 01:00 UTC in summer", summer === Date.UTC(2026, 6, 16, 1, 0), new Date(summer).toISOString());
  }

  // --- a check at an instant ---------------------------------------------------------------------
  const GRACE = 5 * MIN;
  const record = (extra = {}) => ({
    status: "up",
    paused: false,
    dueAt: T0,
    graceMs: GRACE,
    lastPingAt: T0 - 5 * MIN,
    startedAt: null,
    statusSince: T0 - HOUR,
    lastPingKind: "success",
    lastDurationMs: null,
    notifiedDown: false,
    downCause: null,
    ...extra,
  });
  r.check("never heard from: waiting", h.heartbeatState(record({ status: "new", dueAt: null, lastPingAt: null }), T0) === "new");
  r.check("before its time: OK", h.heartbeatState(record(), T0 - MIN) === "up");
  r.check("past its time, within the grace: late", h.heartbeatState(record(), T0 + 2 * MIN) === "late");
  r.check("past the grace: down, even before the watcher says so", h.heartbeatState(record(), T0 + GRACE + 1) === "down");
  r.check("a start without its end: running", h.heartbeatState(record({ startedAt: T0 }), T0 + MIN) === "running");
  r.check("and past the grace, down", h.heartbeatState(record({ startedAt: T0 }), T0 + GRACE + 1) === "down");
  r.check("paused wins over everything", h.heartbeatState(record({ paused: true, status: "down" }), T0 + HOUR) === "paused");

  // --- what a ping does -------------------------------------------------------------------------------
  const every5 = (from) => from + 5 * MIN;
  {
    const first = h.applyPing(record({ status: "new", dueAt: null, lastPingAt: null }), { kind: "success", exitCode: null }, T0, every5);
    r.check("the first ping makes a check OK, quietly", first.check.status === "up" && first.notice === null && first.check.dueAt === T0 + 5 * MIN);
    const start = h.applyPing(record({ status: "new", dueAt: null, lastPingAt: null }), { kind: "start", exitCode: null }, T0, every5);
    r.check("a start is a sign of life too", start.check.status === "up" && start.check.startedAt === T0);
    const end = h.applyPing(start.check, { kind: "success", exitCode: 0 }, T0 + 90_000, every5);
    r.check("its end says how long it took", end.check.lastDurationMs === 90_000 && end.check.startedAt === null);

    const fail = h.applyPing(record(), { kind: "fail", exitCode: 3 }, T0, every5);
    r.check("a failure goes down at once, and says so", fail.check.status === "down" && fail.check.downCause === "failed" && fail.notice?.up === false && fail.notice?.cause === "failed");
    const again = h.applyPing(fail.check, { kind: "fail", exitCode: 3 }, T0 + 5 * MIN, every5);
    r.check("a second failure says nothing more", again.check.status === "down" && again.notice === null);
    const back = h.applyPing(again.check, { kind: "success", exitCode: null }, T0 + 10 * MIN, every5);
    r.check("the next ping that works brings it back, and says since when", back.check.status === "up" && back.notice?.up === true && back.notice?.downSince === T0);
    r.check("its outage is over", back.check.notifiedDown === false && back.check.downCause === null);

    const log = h.applyPing(record(), { kind: "log", exitCode: null }, T0, every5);
    r.check("/log changes nothing", JSON.stringify(log.check) === JSON.stringify(record()) && log.notice === null);
    const paused = h.applyPing(record({ paused: true }), { kind: "fail", exitCode: 1 }, T0, every5);
    r.check("a paused check records the ping and announces nothing", paused.notice === null && paused.check.status === "up" && paused.check.lastPingAt === T0);
  }

  // --- what the watcher says ------------------------------------------------------------------------------
  {
    r.check("within the grace, nothing", h.evaluate(record(), T0 + GRACE).notice === null);
    const down = h.evaluate(record(), T0 + GRACE + 1);
    r.check("past it, down: it did not make itself heard", down.notice?.cause === "missing" && down.check.status === "down" && down.check.notifiedDown);
    r.check("once: a check already down says nothing more", h.evaluate(down.check, T0 + 2 * HOUR).notice === null);
    const stuck = h.evaluate(record({ startedAt: T0, dueAt: T0 + HOUR }), T0 + GRACE + 1);
    r.check("a start never followed by its end is down too", stuck.notice?.cause === "stuck");
    r.check("a check never heard from never goes down", h.evaluate(record({ status: "new", dueAt: null }), T0 + 10 * HOUR).notice === null);
    r.check("nor does a paused one", h.evaluate(record({ paused: true }), T0 + 10 * HOUR).notice === null);

    // One «giù» and one «di nuovo regolare» per outage, however long it lasts.
    let state = record();
    const notices = [];
    for (let t = T0; t <= T0 + 3 * HOUR; t += 30_000) {
      const step = h.evaluate(state, t);
      state = step.check;
      if (step.notice) notices.push(step.notice);
    }
    const back = h.applyPing(state, { kind: "success", exitCode: null }, T0 + 3 * HOUR, every5);
    if (back.notice) notices.push(back.notice);
    state = back.check;
    for (let t = T0 + 3 * HOUR; t <= T0 + 3 * HOUR + 4 * MIN; t += 30_000) {
      const step = h.evaluate(state, t);
      state = step.check;
      if (step.notice) notices.push(step.notice);
    }
    r.check(
      "three hours without a ping: one «giù», then one «di nuovo regolare»",
      notices.length === 2 && notices[0].up === false && notices[1].up === true,
      JSON.stringify(notices)
    );
  }

  // --- a panel that was off ----------------------------------------------------------------------------------
  {
    const TICK = 30_000;
    r.check("a tick on time changes nothing", h.afterOutage(record(), T0 + GRACE - TICK, T0 + GRACE, TICK) === null);
    const resumed = h.afterOutage(record(), T0 - MIN, T0 + 20 * MIN, TICK);
    r.check("a deadline that fell while off gets a whole grace from now", resumed?.dueAt === T0 + 20 * MIN, JSON.stringify(resumed));
    r.check("so the watcher waits that grace", h.evaluate(resumed, T0 + 20 * MIN + GRACE).notice === null && h.evaluate(resumed, T0 + 20 * MIN + GRACE + 1).notice?.cause === "missing");
    r.check(
      "one already overdue before the panel stopped is the job's own",
      h.afterOutage(record(), T0 + GRACE + MIN, T0 + 20 * MIN, TICK) === null
    );
    const started = h.afterOutage(record({ startedAt: T0 - MIN, dueAt: T0 + HOUR }), T0, T0 + 20 * MIN, TICK);
    r.check("a run that had started is forgotten: its end may be the ping that was lost", started?.startedAt === null && started?.dueAt === T0 + HOUR);
    r.check("never watched before reads as an outage too", h.afterOutage(record(), null, T0 + 20 * MIN, TICK)?.dueAt === T0 + 20 * MIN);
    r.check("a future deadline is left alone", h.afterOutage(record({ dueAt: T0 + HOUR }), T0 - MIN, T0 + 20 * MIN, TICK) === null);
    r.check("a check down or paused is left alone", h.afterOutage(record({ status: "down" }), null, T0 + HOUR, TICK) === null && h.afterOutage(record({ paused: true }), null, T0 + HOUR, TICK) === null);
  }

  // --- a project that sleeps ---------------------------------------------------------------------------------
  {
    const TICK = 30_000;
    const late = h.whileAsleep(record(), T0 + GRACE + HOUR, TICK);
    r.check("while the app sleeps an overdue deadline moves ahead of now", late?.dueAt === T0 + GRACE + HOUR + 2 * TICK, JSON.stringify(late));
    r.check("so nothing goes down while it sleeps", h.evaluate(late, T0 + GRACE + HOUR).notice === null);
    r.check(
      "once it wakes, the whole grace again",
      h.evaluate(late, late.dueAt + GRACE).notice === null && h.evaluate(late, late.dueAt + GRACE + 1).notice?.cause === "missing"
    );
    const run = h.whileAsleep(record({ startedAt: T0 - MIN, dueAt: T0 + HOUR }), T0, TICK);
    r.check("a run that had started is forgotten", run?.startedAt === null && run?.dueAt === T0 + HOUR, JSON.stringify(run));
    r.check("a far deadline is left alone", h.whileAsleep(record({ dueAt: T0 + HOUR }), T0, TICK) === null);
    r.check("a check down or paused is left alone", h.whileAsleep(record({ status: "down" }), T0 + HOUR, TICK) === null && h.whileAsleep(record({ paused: true }), T0 + HOUR, TICK) === null);
  }

  // --- paused and resumed ----------------------------------------------------------------------------------------
  {
    const resumed = h.resumeCheck(record({ paused: true, dueAt: T0 - HOUR }), T0, every5);
    r.check("resuming starts the deadline from now", resumed.paused === false && resumed.dueAt === T0 + 5 * MIN);
    const down = h.resumeCheck(record({ paused: true, status: "down", dueAt: T0 - HOUR }), T0, every5);
    r.check("a check that was down stays down until a ping", down.status === "down" && down.dueAt === T0 - HOUR);
    const never = h.resumeCheck(record({ paused: true, status: "new", dueAt: null, lastPingAt: null }), T0, every5);
    r.check("one never heard from keeps waiting for its first ping", never.dueAt === null);
  }

  // --- the projects' scheduled tasks -----------------------------------------------------------------------------
  {
    const state = (status, enabled = true) => h.taskState({ enabled, lastRun: status ? { status, trigger: "schedule" } : null });
    r.check("a task's state from its last run", state("succeeded") === "up" && state("running") === "running" && state(null) === "new");
    r.check("failed, timed out and skipped are down", state("failed") === "down" && state("timed_out") === "down" && state("skipped") === "down");
    r.check("stopped or cut by a restart says nothing about the command", state("cancelled") === "up" && state("interrupted") === "up");
    r.check("a task switched off is paused", state("failed", false) === "paused");

    const notice = (watchMissed, missedNotified, event) => h.taskNotice({ watchMissed, missedNotified }, event);
    r.check("with the switch off, a skip says nothing", notice(false, false, "skipped") === null);
    r.check("with it on, the first skip says «giù»", notice(true, false, "skipped") === "down");
    r.check("the skips after it say nothing more", notice(true, true, "skipped") === null);
    r.check("the first run that starts says it is back", notice(true, true, "started") === "up");
    r.check("even if the switch went off meanwhile", notice(false, true, "started") === "up");
    r.check("a run that starts with nothing announced says nothing", notice(true, false, "started") === null);
  }

  // --- words ---------------------------------------------------------------------------------------------------------
  r.check("periods in words", h.periodWords(300) === "ogni 5 minuti" && h.periodWords(3600) === "ogni ora" && h.periodWords(86_400) === "ogni giorno" && h.periodWords(7 * 86_400) === "ogni settimana" && h.periodWords(6 * 3600) === "ogni 6 ore");
  r.check("tolerances in words", h.graceWords(300) === "5 min" && h.graceWords(3600) === "1 h" && h.graceWords(5400) === "1 h 30 min" && h.graceWords(86_400) === "1 g");
  {
    const url = "https://panel.esempio.it/api/webhooks/hb/abc";
    const ex = h.crontabExamples(url);
    r.check("the plain example calls the address", ex.plain.endsWith(` ${url}`) && ex.plain.startsWith("curl -fsS -m 10 --retry 3"));
    r.check("a start the panel does not answer never stops the job", ex.startEnd.includes(`${url}/start; `) && ex.startEnd.endsWith(`${url}/fail`));
    r.check("the exit code goes in the path", ex.exitCode.endsWith(`${url}/$?`));
  }
  r.check("every state has a label and a tone", ["new", "up", "running", "late", "down", "paused"].every((s) => h.STATE_LABEL[s] && h.STATE_TONE[s]));

  await migration(r, repoRoot);
  return r.result();
}

/** Migration 062 twice over one store, and what its foreign keys do. */
async function migration(r, repoRoot) {
  const require = createRequire(join(repoRoot, "package.json"));
  let Kysely, SqliteDialect, SQLite;
  try {
    ({ Kysely, SqliteDialect } = require("kysely"));
    SQLite = require("better-sqlite3");
  } catch (err) {
    r.note(`store checks skipped: ${err.message}`);
    return;
  }
  const sqlite = new SQLite(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  const dir = join(repoRoot, "lib", "db", "migrations");
  const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
  const m041 = await import(pathToFileURL(join(dir, "041-project-tasks.ts")).href);
  const m062 = await import(pathToFileURL(join(dir, "062-heartbeats.ts")).href);
  try {
    await m001.up(db);
    await m041.up(db);
    const now = new Date().toISOString();
    await db
      .insertInto("projects")
      .values({ id: "p1", name: "Shop", slug: "shop", source_type: "upload", source_branch: "main", runtime_type: "docker", builder_config: "{}", status: "running", auto_deploy: 0, webhook_secret: "s", created_at: now, updated_at: now })
      .execute();
    await db.insertInto("project_tasks").values({ id: "t1", project_id: "p1", name: "Cache", command: "true", runs_in: "container", created_at: now, updated_at: now }).execute();

    await m062.up(db);
    let again = true;
    try {
      await m062.up(db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 062 runs twice over the same store", again);

    const task = await db.selectFrom("project_tasks").selectAll().where("id", "=", "t1").executeTakeFirst();
    r.check("a task that existed keeps working as before: the switch off", task?.watch_missed === 0 && task?.missed_notified_at === null, JSON.stringify(task));

    const check = (id, projectId, hash) => ({
      id, name: id, project_id: projectId, token_hash: hash, token_sealed: "x", schedule_kind: "period", period_sec: 300, grace_sec: 300,
      status: "new", status_since: now, created_at: now, updated_at: now,
    });
    await db.insertInto("heartbeat_checks").values(check("c1", "p1", "h1")).execute();
    let unique = false;
    try {
      await db.insertInto("heartbeat_checks").values(check("c2", null, "h1")).execute();
    } catch {
      unique = true;
    }
    r.check("two checks never share a secret", unique);
    await db.insertInto("heartbeat_pings").values({ id: "g1", check_id: "c1", at: now, kind: "success" }).execute();

    await db.deleteFrom("projects").where("id", "=", "p1").execute();
    const orphan = await db.selectFrom("heartbeat_checks").selectAll().where("id", "=", "c1").executeTakeFirst();
    r.check("a check outlives its project, without one", orphan?.project_id === null && orphan?.paused === 0 && orphan?.notified_down === 0, JSON.stringify(orphan));
    r.check("with its pings", (await db.selectFrom("heartbeat_pings").select("id").execute()).length === 1);
    await db.deleteFrom("heartbeat_checks").where("id", "=", "c1").execute();
    r.check("deleting a check takes its pings", (await db.selectFrom("heartbeat_pings").select("id").execute()).length === 0);
  } finally {
    await db.destroy();
  }
}
