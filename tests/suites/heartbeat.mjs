import { client, createReporter, sleep, SETUP_TOKEN, deleteProjectForGood } from "../harness.mjs";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The checks of the cron jobs over HTTP: who may create and read them, and
 * the public address a job calls.
 *
 * The address is the part that needs a real server: no session and no
 * cookie, `OK` for a ping and the same `not found` for a secret nobody holds
 * — which writes nothing — 429 past the limits, a failure that goes down at
 * once and lands in the notification centre, a body cut at 10 KB, a new
 * address that retires the old one, and a check that outlives its project.
 * The watcher's timer is off in test servers: what it decides is
 * `heartbeat-unit`. Run on Postgres too when it is configured, for migration
 * 062.
 */
export const meta = { name: "heartbeat", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** A count on the server's store, whichever driver it runs. */
async function storeHandle(dataDir) {
  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  if (existsSync(file)) {
    const { Kysely, SqliteDialect } = require("kysely");
    const sqlite = new (require("better-sqlite3"))(file);
    sqlite.pragma("busy_timeout = 5000");
    return { db: new Kysely({ dialect: new SqliteDialect({ database: sqlite }) }) };
  }
  const url = process.env.RUNPANEL_TEST_PG_URL;
  if (!url) return null;
  const { Kysely, PostgresDialect } = require("kysely");
  const { Pool } = require("pg");
  return { db: new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 2 }) }) }) };
}

async function invite(owner, base, email, password) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  return { id, account };
}

/** A ping as a cron sends it: no cookie, plain text back. */
async function ping(base, path, init = {}) {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("heartbeat");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "heartbeat-suite-pw" }));
  const store = await storeHandle(dataDir);
  const count = async (table) => (store ? Number((await store.db.selectFrom(table).select((eb) => eb.fn.countAll().as("n")).executeTakeFirst())?.n ?? 0) : null);

  // --- migration 062, again, over the server's own store ------------------------------
  if (store) {
    const m062 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "062-heartbeats.ts")).href);
    let again = true;
    try {
      await m062.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 062 runs twice over the server's store", again);
  } else {
    r.note("no handle on the store: the checks that count its rows are skipped");
  }

  let res = await client(base).call("/api/heartbeats");
  r.check("no session, no checks", res.status === 401, String(res.status));

  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body?.id;
  res = await owner.call("/api/projects", json("POST", { name: "Altro" }));
  const otherId = res.body?.id;

  // --- creating ----------------------------------------------------------------------------
  res = await owner.call("/api/heartbeats", json("POST", { name: "", scheduleKind: "period", periodSec: 300 }));
  r.check("a check without a name is refused, in Italian", res.status === 400 && /nome/.test(res.body?.error ?? ""), JSON.stringify(res.body));
  res = await owner.call("/api/heartbeats", json("POST", { name: "x", scheduleKind: "cron" }));
  r.check("a cron check without its line is refused", res.status === 400, JSON.stringify(res.body));
  res = await owner.call("/api/heartbeats", json("POST", { name: "x", scheduleKind: "period", periodSec: 10 }));
  r.check("a period under a minute is refused", res.status === 400, JSON.stringify(res.body));

  res = await owner.call("/api/heartbeats", json("POST", { name: "Backup notte", projectId, scheduleKind: "period", periodSec: 300, graceSec: 60 }));
  const backup = res.body?.check;
  r.check("a check of a project", res.status === 201 && backup?.projectId === projectId && backup?.state === "new", JSON.stringify(res.body).slice(0, 300));
  r.check("with its address for whoever manages it", /^\/api\/webhooks\/hb\/[A-Za-z0-9_-]{22}$/.test(backup?.path ?? ""), String(backup?.path));
  const token = backup?.path?.split("/").pop();
  res = await owner.call("/api/heartbeats", json("POST", { name: "Fuori dai progetti", scheduleKind: "cron", cron: "0 3 * * *", timezone: "Europe/Rome" }));
  const loose = res.body?.check;
  r.check("and one of its own, the owner's", res.status === 201 && loose?.projectId === null && /03:00/.test(loose?.schedule ?? ""), JSON.stringify(res.body).slice(0, 300));

  // --- who sees what -------------------------------------------------------------------------
  const viewer = await invite(owner, base, "viewer@runpanel.test", "viewer-password-1");
  await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await viewer.account.call("/api/heartbeats");
  const seen = res.body?.checks ?? [];
  r.check("a reader sees the checks of its project", res.status === 200 && seen.some((c) => c.id === backup?.id), JSON.stringify(res.body).slice(0, 300));
  r.check("without their address", seen.every((c) => c.path === null && c.canManage === false), JSON.stringify(seen));
  r.check("and never a check of its own, which is the Monitor's", !seen.some((c) => c.id === loose?.id));
  res = await viewer.account.call(`/api/heartbeats/${loose?.id}`);
  r.check("not even by its id", res.status === 404, String(res.status));
  res = await viewer.account.call("/api/heartbeats", json("POST", { name: "x", projectId, scheduleKind: "period", periodSec: 300 }));
  r.check("reading a project does not create checks on it", res.status === 403, String(res.status));
  res = await viewer.account.call("/api/heartbeats", json("POST", { name: "x", scheduleKind: "period", periodSec: 300 }));
  r.check("nor one of its own", res.status === 403, String(res.status));
  res = await viewer.account.call(`/api/heartbeats/${backup?.id}`, json("PATCH", { paused: true }));
  r.check("nor pause one", res.status === 403, String(res.status));

  const manager = await invite(owner, base, "manager@runpanel.test", "manager-password-1");
  await owner.call(`/api/users/${manager.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "manage", terminal: false }] } }));
  res = await manager.account.call("/api/heartbeats", json("POST", { name: "Pulizia", projectId, scheduleKind: "period", periodSec: 3600 }));
  r.check("whoever manages the project creates one there", res.status === 201 && Boolean(res.body?.check?.path), JSON.stringify(res.body).slice(0, 200));
  const cleanup = res.body?.check;
  res = await manager.account.call(`/api/heartbeats/${cleanup?.id}`, json("PATCH", { projectId: otherId }));
  r.check("but cannot move it to a project it does not manage", res.status === 404 || res.status === 403, String(res.status));

  // --- the address -----------------------------------------------------------------------------
  const pingsBefore = await count("heartbeat_pings");
  const limitsBefore = await count("rate_limits");
  let answer = await ping(base, `/api/webhooks/hb/${"z".repeat(22)}`);
  r.check("an unknown secret is not found, in plain text", answer.status === 404 && answer.text === "not found", `${answer.status} ${answer.text}`);
  answer = await ping(base, `/api/webhooks/hb/${token}/whatever`);
  r.check("so is a path that means nothing", answer.status === 404 && answer.text === "not found", `${answer.status} ${answer.text}`);
  if (store) {
    r.check("and neither writes anything", (await count("heartbeat_pings")) === pingsBefore && (await count("rate_limits")) === limitsBefore);
  }

  answer = await ping(base, `/api/webhooks/hb/${token}`);
  r.check("a ping without a session is OK", answer.status === 200 && answer.text === "OK", `${answer.status} ${answer.text}`);
  r.check("plain text, never cached, no cookie", /text\/plain/.test(answer.headers.get("content-type") ?? "") && answer.headers.get("cache-control") === "no-store" && !answer.headers.get("set-cookie"));
  res = await owner.call(`/api/heartbeats/${backup?.id}`);
  r.check("the check is OK now", res.body?.check?.state === "up" && Boolean(res.body?.check?.lastPingAt) && Boolean(res.body?.check?.dueAt), JSON.stringify(res.body?.check));

  answer = await ping(base, `/api/webhooks/hb/${token}`, { method: "HEAD" });
  r.check("HEAD works too, with no body", answer.status === 200 && answer.text === "", `${answer.status} ${answer.text}`);
  await ping(base, `/api/webhooks/hb/${token}/start`);
  await sleep(50);
  answer = await ping(base, `/api/webhooks/hb/${token}/0`, { method: "POST" });
  r.check("an exit code of 0 is a ping that worked", answer.status === 200);
  res = await owner.call(`/api/heartbeats/${backup?.id}/pings`);
  const history = res.body?.pings ?? [];
  r.check("the history has every call, newest first", history.length === 4 && history[0].kind === "success" && history[0].exitCode === 0 && history[1].kind === "start", JSON.stringify(history).slice(0, 400));
  r.check("the end of a run says how long it took", typeof history[0].durationMs === "number" && history[0].durationMs >= 0);

  // --- a failure -------------------------------------------------------------------------------
  answer = await ping(base, `/api/webhooks/hb/${token}/fail`);
  r.check("a failure is accepted", answer.status === 200);
  res = await owner.call(`/api/heartbeats/${backup?.id}`);
  r.check("and the check is down at once", res.body?.check?.state === "down" && res.body?.check?.downCause === "failed", JSON.stringify(res.body?.check));
  let inbox = null;
  for (let i = 0; i < 20 && !inbox; i++) {
    const page = await owner.call("/api/notifications?limit=50");
    inbox = (page.body?.items ?? []).find((item) => item.event === "heartbeat.down" && item.level === "danger") ?? null;
    if (!inbox) await sleep(150);
  }
  r.check("the notification centre says so", Boolean(inbox) && /Backup notte/.test(inbox?.title ?? ""), JSON.stringify(inbox));
  res = await viewer.account.call("/api/notifications?limit=50");
  r.check("to whoever sees the project", (res.body?.items ?? []).some((item) => item.event === "heartbeat.down"), JSON.stringify(res.body).slice(0, 200));
  await ping(base, `/api/webhooks/hb/${token}`);
  let back = null;
  for (let i = 0; i < 20 && !back; i++) {
    const page = await owner.call("/api/notifications?limit=50");
    back = (page.body?.items ?? []).find((item) => item.event === "heartbeat.down" && item.level === "ok") ?? null;
    if (!back) await sleep(150);
  }
  r.check("the next ping that works says it is back", Boolean(back) && /regolare/i.test(`${back?.title} ${back?.body}`), JSON.stringify(back));

  // --- what a POST carried --------------------------------------------------------------------------
  const big = "a".repeat(11 * 1024);
  answer = await ping(base, `/api/webhooks/hb/${token}/log`, { method: "POST", body: big, headers: { "content-type": "text/plain" } });
  r.check("a long text is accepted", answer.status === 200, `${answer.status} ${answer.text}`);
  res = await owner.call(`/api/heartbeats/${backup?.id}/pings`);
  const logged = (res.body?.pings ?? []).find((p) => p.kind === "log");
  r.check("cut at 10 KB", logged?.body?.length === 10 * 1024, String(logged?.body?.length));
  res = await owner.call(`/api/heartbeats/${backup?.id}`);
  r.check("/log changes nothing but the history", res.body?.check?.state === "up" && res.body?.check?.lastPingKind === "success", JSON.stringify(res.body?.check));
  res = await viewer.account.call(`/api/heartbeats/${backup?.id}/pings`);
  r.check("a reader of the project's logs reads it", (res.body?.pings ?? []).some((p) => p.kind === "log" && p.body?.length === 10 * 1024));

  // A value of the project's variables, printed by the job, never reaches the history.
  const secret = "sk_live_hb_51NoTaRealKeyButLongEnough";
  res = await owner.call(`/api/projects/${projectId}/env`, json("PUT", { vars: [{ key: "STRIPE_KEY", value: secret }] }));
  r.check("a variable for the project", res.status === 200, JSON.stringify(res.body).slice(0, 200));
  answer = await ping(base, `/api/webhooks/hb/${token}/log`, { method: "POST", body: `charging with ${secret} now`, headers: { "content-type": "text/plain" } });
  res = await owner.call(`/api/heartbeats/${backup?.id}/pings`);
  const printed = (res.body?.pings ?? []).find((p) => p.kind === "log" && /charging with/.test(p.body ?? ""));
  r.check(
    "the project's values are taken out of what a ping carried",
    answer.status === 200 && Boolean(printed) && !printed.body.includes(secret) && printed.body.includes("<redatto>"),
    JSON.stringify(printed)
  );

  // --- pause, new address, the project gone ---------------------------------------------------------------
  res = await owner.call(`/api/heartbeats/${backup?.id}`, json("PATCH", { paused: true }));
  r.check("paused", res.status === 200 && res.body?.check?.state === "paused", JSON.stringify(res.body));
  answer = await ping(base, `/api/webhooks/hb/${token}/fail`);
  res = await owner.call(`/api/heartbeats/${backup?.id}`);
  r.check("a paused check still takes its pings, and does not go down", answer.status === 200 && res.body?.check?.state === "paused" && res.body?.check?.lastPingKind === "fail", JSON.stringify(res.body?.check));
  res = await owner.call(`/api/heartbeats/${backup?.id}`, json("PATCH", { paused: false }));
  r.check("resumed", res.status === 200 && res.body?.check?.paused === false, JSON.stringify(res.body?.check));
  const audit = await owner.call(`/api/audit?action=heartbeat.pause`);
  r.check("pausing is in the activity log", (audit.body?.entries ?? []).length >= 2, JSON.stringify(audit.body).slice(0, 200));

  res = await owner.call(`/api/heartbeats/${backup?.id}/token`, json("POST", {}));
  const renewed = res.body?.check?.path?.split("/").pop();
  r.check("a new address", res.status === 200 && Boolean(renewed) && renewed !== token, JSON.stringify(res.body).slice(0, 200));
  answer = await ping(base, `/api/webhooks/hb/${token}`);
  r.check("the old one is not found from now on", answer.status === 404, String(answer.status));
  answer = await ping(base, `/api/webhooks/hb/${renewed}`);
  r.check("the new one works", answer.status === 200, String(answer.status));

  // For good: in the trash its checks keep their project (see `trash`).
  res = await deleteProjectForGood(owner, projectId);
  r.check("the project is deleted", res.status < 400, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  answer = await ping(base, `/api/webhooks/hb/${renewed}`);
  r.check("its check's address still answers", answer.status === 200, String(answer.status));
  res = await owner.call(`/api/heartbeats/${backup?.id}`);
  r.check("the check is still there, without a project", res.status === 200 && res.body?.check?.projectId === null, JSON.stringify(res.body?.check));

  // --- scheduled tasks ---------------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${otherId}/tasks`, json("POST", { name: "Notte", command: "true", cron: "0 3 * * *" }));
  const task = res.body?.task;
  r.check("a task starts with «Avvisami anche se non parte» off", res.status === 201 && task?.watchMissed === false, JSON.stringify(res.body).slice(0, 200));
  res = await owner.call(`/api/projects/${otherId}/tasks/${task?.id}`, json("PATCH", { watchMissed: true }));
  r.check("and it is switched on", res.status === 200 && res.body?.task?.watchMissed === true, JSON.stringify(res.body).slice(0, 200));
  res = await owner.call("/api/heartbeats");
  r.check("the tasks of the projects are in the list by themselves", (res.body?.tasks ?? []).some((t) => t.id === task?.id && t.watchMissed === true && t.state === "new"), JSON.stringify(res.body?.tasks));

  // --- deleting, and the limits ---------------------------------------------------------------------------------
  res = await owner.call(`/api/heartbeats/${loose?.id}`, { method: "DELETE" });
  r.check("deleted", res.status === 200, String(res.status));
  answer = await ping(base, `/api/webhooks/hb/${loose?.path?.split("/").pop()}`);
  r.check("its address is not found", answer.status === 404, String(answer.status));

  res = await owner.call("/api/heartbeats", json("POST", { name: "Raffica", scheduleKind: "period", periodSec: 60 }));
  const burst = res.body?.check?.path;
  const statuses = [];
  for (let i = 0; i < 60; i++) statuses.push((await ping(base, burst)).status);
  r.check("sixty pings a minute go through", statuses.every((s) => s === 200), statuses.join(","));
  const over = await ping(base, burst);
  r.check("past them, 429 with Retry-After", over.status === 429 && Number(over.headers.get("retry-after")) >= 1, `${over.status} ${over.headers.get("retry-after")}`);

  const guesses = [];
  for (let i = 0; i < 35; i++) guesses.push((await ping(base, `/api/webhooks/hb/${String(i).padStart(22, "q")}`)).status);
  r.check("guessing secrets runs into 429 too", guesses.includes(429) && guesses[0] === 404, guesses.join(","));

  if (store) await store.db.destroy();
  return r.result();
}
