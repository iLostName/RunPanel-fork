import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The weekly summary over HTTP: the switch on a channel and its validation,
 * the preview of a week read from a real store, who may see and send it, and
 * one sent now to a webhook nobody answers.
 *
 * The week is written straight into the server's store — deploys of every
 * kind, backups, alarms in the notification centre, a cron gone quiet, uptime
 * samples with an outage, the Monitor's disk, an hour of traffic — and the
 * preview has to say it, and not say what is not a deploy. The timer is off
 * in test servers: when a summary is due and what a late one does is
 * `weekly-summary-unit`. Run on Postgres too when it is configured, for
 * migration 063.
 */
export const meta = { name: "weekly-summary", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;

const SECRET = "s3cr3t-signing-key-0123456789";
const HOOK = "https://hooks.example.invalid/runpanel/very-secret-path-0123456789";
const leaked = (value) => [SECRET, "very-secret-path"].some((secret) => JSON.stringify(value).includes(secret));

/** The server's store, whichever driver it runs. */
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

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("weekly-summary");

  for (const [method, path] of [
    ["GET", "/api/notifications/weekly"],
    ["POST", "/api/notifications/channels/any/weekly"],
  ]) {
    const res = await client(base).call(path, { method });
    r.check(`${method} ${path} needs a session`, res.status === 401, String(res.status));
  }

  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "weekly-suite-pw" }));
  const store = await storeHandle(dataDir);

  // --- migration 063, again, over the server's own store ---------------------------------------
  if (store) {
    const m063 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "063-weekly-summary.ts")).href);
    let again = true;
    try {
      await m063.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 063 runs twice over the server's store", again);
  } else {
    r.note("no handle on the store: the week is not written, and the preview checks are skipped");
  }

  // --- the switch ---------------------------------------------------------------------------------
  let res = await owner.call("/api/notifications/channels");
  r.check("the channels say the zone the summary is read in", res.status === 200 && res.body?.timeZone === "UTC", JSON.stringify(res.body?.timeZone));

  const hookBody = { name: "Automazioni", kind: "webhook", events: ["deploy.finished"], secrets: { url: HOOK, signingSecret: SECRET } };
  res = await owner.call("/api/notifications/channels", json("POST", hookBody));
  const plain = res.body?.channel;
  r.check("a channel is created without a summary: off by default", res.status === 201 && plain?.weekly === null, JSON.stringify(res.body).slice(0, 300));

  res = await owner.call("/api/notifications/channels", json("POST", { ...hookBody, name: "Riepilogo", weekly: { weekday: 1, hour: 9, minute: 0 } }));
  const hook = res.body?.channel;
  const next = hook?.weekly?.nextAt ? new Date(hook.weekly.nextAt) : null;
  r.check("one can be created with it on", res.status === 201 && hook?.weekly?.weekday === 1 && hook.weekly.hour === 9 && hook.weekly.minute === 0, JSON.stringify(hook?.weekly));
  r.check(
    "due next Monday at nine, the panel's zone being UTC",
    next !== null && next.getTime() > Date.now() && next.getTime() - Date.now() <= 7 * DAY && next.getUTCDay() === 1 && next.getUTCHours() === 9 && next.getUTCMinutes() === 0,
    String(hook?.weekly?.nextAt)
  );
  r.check("never sent yet", hook?.weekly?.lastAt === null);
  r.check("and the answer carries no secret", !leaked(res.body), JSON.stringify(res.body).slice(0, 300));

  for (const [label, weekly] of [
    ["a day past Saturday", { weekday: 7, hour: 9, minute: 0 }],
    ["a day before Sunday", { weekday: -1, hour: 9, minute: 0 }],
    ["half a day", { weekday: 1.5, hour: 9, minute: 0 }],
    ["a day in words", { weekday: "1", hour: 9, minute: 0 }],
    ["hour 24", { weekday: 1, hour: 24, minute: 0 }],
    ["minute 60", { weekday: 1, hour: 9, minute: 60 }],
    ["no minute", { weekday: 1, hour: 9 }],
    ["a field more", { weekday: 1, hour: 9, minute: 0, timezone: "Europe/Rome" }],
    ["a cron line", "0 9 * * 1"],
  ]) {
    res = await owner.call(`/api/notifications/channels/${hook?.id}`, json("PATCH", { weekly }));
    r.check(`${label} is refused`, res.status === 400, `${res.status} ${JSON.stringify(res.body)}`);
    r.check(`${label}: said in Italian`, typeof res.body?.error === "string" && /riepilogo/i.test(res.body.error), res.body?.error);
  }

  res = await owner.call(`/api/notifications/channels/${hook?.id}`, json("PATCH", { weekly: { weekday: 3, hour: 18, minute: 30 } }));
  const moved = res.body?.channel?.weekly;
  const movedAt = moved?.nextAt ? new Date(moved.nextAt) : null;
  r.check(
    "the day and the hour change, and so does the next one",
    res.status === 200 && moved?.weekday === 3 && movedAt?.getUTCDay() === 3 && movedAt?.getUTCHours() === 18 && movedAt?.getUTCMinutes() === 30,
    JSON.stringify(moved)
  );
  res = await owner.call(`/api/notifications/channels/${hook?.id}`, json("PATCH", { name: "Riepilogo del team" }));
  r.check("an edit of something else leaves it as it is", res.status === 200 && res.body?.channel?.weekly?.nextAt === moved?.nextAt, JSON.stringify(res.body?.channel?.weekly));
  res = await owner.call(`/api/notifications/channels/${plain?.id}`, json("PATCH", { weekly: null }));
  r.check("off stays off", res.status === 200 && res.body?.channel?.weekly === null);
  res = await owner.call(`/api/notifications/channels/${plain?.id}`, json("PATCH", { weekly: { weekday: 0, hour: 20, minute: 15 } }));
  r.check("on, on a Sunday evening", res.status === 200 && res.body?.channel?.weekly?.weekday === 0, JSON.stringify(res.body?.channel?.weekly));
  res = await owner.call(`/api/notifications/channels/${plain?.id}`, json("PATCH", { weekly: null }));
  r.check("and off again", res.status === 200 && res.body?.channel?.weekly === null, JSON.stringify(res.body?.channel?.weekly));

  // --- an empty week -------------------------------------------------------------------------------
  res = await owner.call("/api/notifications/weekly");
  r.check("the preview of an empty week answers", res.status === 200 && typeof res.body?.body === "string", `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  r.check("titled with the week", /^Riepilogo della settimana · \d{1,2}/.test(res.body?.title ?? ""), res.body?.title);
  r.check("in one quiet line", res.body?.quiet === true && res.body?.level === "ok" && !res.body.body.includes("\n"), res.body?.body);

  // --- a week written into the store ---------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body?.id;
  r.check("a project to write the week about", typeof projectId === "string", JSON.stringify(res.body).slice(0, 200));

  if (store && projectId) {
    const { db } = store;
    const now = Date.now();
    const at = (ago) => new Date(now - ago).toISOString();
    const quarter = (ms) => Math.floor(ms / (15 * MIN)) * 15 * MIN;
    const hour = (ms) => Math.floor(ms / HOUR) * HOUR;
    const day = (ms) => Math.floor(ms / DAY) * DAY;

    // A name that is markup, to be read back as text.
    await db.updateTable("projects").set({ name: "Negozio <&>" }).where("id", "=", projectId).execute();

    const deploy = (id, status, startedAgo, finishedAgo) => ({
      id,
      project_id: projectId,
      trigger_type: "webhook",
      status,
      started_at: at(startedAgo),
      finished_at: finishedAgo === null ? null : at(finishedAgo),
    });
    await db
      .insertInto("deployments")
      .values([
        deploy("w-ok", "running", DAY + 5 * MIN, DAY),
        deploy("w-failed", "failed", 2 * DAY + 5 * MIN, 2 * DAY),
        deploy("w-skipped", "skipped", 3 * DAY, 3 * DAY),
        deploy("w-waiting", "waiting", HOUR, null),
        deploy("w-old", "failed", 10 * DAY, 10 * DAY - MIN),
      ])
      .execute();

    const run = (id, status, policy, bytes, ago) => ({
      id,
      policy_name: policy,
      trigger: "schedule",
      status,
      archive_bytes: bytes,
      pinned: 0,
      started_at: at(ago),
      finished_at: at(ago - MIN),
      heartbeat_at: at(ago - MIN),
    });
    await db
      .insertInto("backup_runs")
      .values([run("w-b1", "success", "Notte", GIB, DAY), run("w-b2", "failed", "Notte", null, 2 * DAY), run("w-b3", "failed", "Vecchio", null, 9 * DAY)])
      .execute();

    const notice = (id, event, level, title, ago, repeats = 0) => ({
      id,
      event,
      level,
      title,
      body: "",
      href: null,
      scope: null,
      scope_id: null,
      permission: "monitor",
      repeats,
      created_at: at(ago),
      last_at: at(ago),
    });
    await db
      .insertInto("notifications")
      .values([
        notice("w-n1", "metrics.high", "warn", "CPU del server al 95%", DAY, 1),
        notice("w-n2", "metrics.high", "ok", "CPU del server tornata normale", DAY - HOUR),
        notice("w-n3", "heartbeat.down", "danger", "Cron fermo — backup notte", 2 * DAY),
        notice("w-n4", "uptime.down", "danger", "L'app non risponde — Negozio <&>", 2 * DAY),
        notice("w-n5", "metrics.high", "warn", "Memoria del server al 97%", 8 * DAY),
      ])
      .execute();

    // Four answers in five over a quarter of an hour two days ago, and 48 minutes down.
    await db
      .insertInto("metric_samples")
      .values({ scope: "uptime", subject_id: projectId, tier: 15 * MIN, ts: quarter(now - 2 * DAY), n: 15, up: 0.8, latency: 20 })
      .execute();
    await db
      .insertInto("uptime_incidents")
      .values({ id: "w-i1", project_id: projectId, started_at: at(2 * DAY), ended_at: at(2 * DAY - 48 * MIN), cause: "timeout", resolution: "recovered" })
      .execute();

    // The disk: 40 GB used six days ago, 42 an hour ago, of 100.
    await db
      .insertInto("metric_samples")
      .values([
        { scope: "host", subject_id: "host", tier: 15 * MIN, ts: quarter(now - 6 * DAY), n: 30, disk: 40 * GIB, disk_pct: 40 },
        { scope: "host", subject_id: "host", tier: 15 * MIN, ts: quarter(now - HOUR), n: 30, disk: 42 * GIB, disk_pct: 42 },
      ])
      .execute();

    // Traffic: 1,200 requests in an hour this week, 1,100 the week before, counted from its start.
    const traffic = (tier, ts, requests, bots, visitors = null) => ({
      project_id: projectId,
      hostname: "",
      tier,
      ts,
      requests,
      pageviews: 0,
      s2xx: requests,
      s3xx: 0,
      s4xx: 0,
      s5xx: 0,
      page_served: 0,
      bots,
      bytes: 0,
      latency: null,
      visitors,
    });
    const busyHour = hour(now - 2 * HOUR);
    await db
      .insertInto("traffic_samples")
      .values([
        traffic(HOUR, busyHour, 1200, 200),
        traffic(HOUR, hour(now - 9 * DAY), 1000, 0),
        traffic(HOUR, hour(now - 14 * DAY) + HOUR, 100, 0),
        traffic(DAY, day(busyHour), 1200, 200, 50),
      ])
      .execute();

    res = await owner.call("/api/notifications/weekly");
    const preview = res.body ?? {};
    const lines = String(preview.body ?? "").split("\n");
    r.check("the preview of the week answers", res.status === 200 && lines.length >= 6, `${res.status} ${JSON.stringify(preview).slice(0, 400)}`);
    r.check("deploys that ran, the failed one by its project", lines[0] === "<b>Deploy</b>: 2, 1 fallito (Negozio &lt;&amp;&gt;)", lines[0]);
    r.check(
      "a push waiting for its CI and one skipped are not deploys",
      preview.facts?.deploys?.ok === 1 && preview.facts.deploys.failed === 1 && preview.facts.deploys.waiting === 1 && preview.facts.deploys.skipped === 1,
      JSON.stringify(preview.facts?.deploys)
    );
    r.check("and the message does not count them", !/saltat|attesa/.test(preview.body ?? ""));
    r.check("uptime from the samples, with the outage", lines[1] === "<b>Disponibilità</b>: Negozio &lt;&amp;&gt; 80% (1 interruzione, 48 min)", lines[1]);
    r.check("backups of the week, the failed plan named", lines[2] === "<b>Backup</b>: 1 riuscito, 1 fallito (Notte) · 1 GB", lines[2]);
    // «liberi» is what df says is available now on this machine's disk, so only its shape is known here.
    r.check(
      "the disk from the first and the last reading of the week, and what is free on it now",
      /^<b>Disco<\/b>: 42 GB occupati \(\+2 GB\) · \d+(,\d)? (B|KB|MB|GB|TB) liberi( · a questo ritmo pieno in (circa \d+ settimane|circa una settimana|meno di una settimana))?$/.test(lines[3] ?? ""),
      lines[3]
    );
    r.check(
      "read as df's available, root's reserve left out",
      typeof preview.facts?.disk?.freeBytes === "number" && preview.facts.disk.freeBytes >= 0 && preview.facts.disk.usedBytes === 42 * GIB,
      JSON.stringify(preview.facts?.disk)
    );
    r.check("the week's alarms, with their repeats; an all-clear and last week's are not", lines[4] === "<b>Allarmi</b>: CPU alta 2 volte", lines[4]);
    r.check("the cron gone quiet", lines[5] === "<b>Cron</b>: «backup notte» giù 1 volta", lines[5]);
    r.check("the traffic, against a week before counted whole", lines[6] === "<b>Traffico</b>: 1.200 richieste (+9%), 50 visitatori", lines[6]);
    r.check("no security check yet, no section", !preview.body?.includes("Sicurezza"));
    r.check("red: a backup failed", preview.level === "danger" && preview.quiet === false, preview.level);

    // --- who may see it, and send it ---------------------------------------------------------------
    const viewer = await invite(owner, base, "viewer@runpanel.test", "viewer-password-1");
    await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
    res = await viewer.account.call("/api/notifications/weekly");
    r.check("without the Notifications permission, no preview", res.status === 403, String(res.status));
    res = await viewer.account.call(`/api/notifications/channels/${hook?.id}/weekly`, { method: "POST" });
    r.check("and nothing sent", res.status === 403, String(res.status));
    await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: ["notifications"], grants: [] } }));
    res = await viewer.account.call("/api/notifications/weekly");
    r.check("with it, the preview", res.status === 200 && typeof res.body?.body === "string", String(res.status));
  }

  // --- sending one now -------------------------------------------------------------------------------
  res = await owner.call("/api/notifications/channels/no-such-channel/weekly", { method: "POST" });
  r.check("to a channel that does not exist: 404", res.status === 404, String(res.status));

  res = await owner.call(`/api/notifications/channels/${hook?.id}/weekly`, { method: "POST" });
  r.check("to a webhook nobody answers: 200, not delivered", res.status === 200 && res.body?.ok === false, JSON.stringify(res.body));
  r.check("with the reason, in Italian", typeof res.body?.error === "string" && res.body.error.length > 5, res.body?.error);
  r.check("and no secret in it", !leaked(res.body), JSON.stringify(res.body));
  res = await owner.call("/api/notifications/channels");
  const row = (res.body?.channels ?? []).find((channel) => channel.id === hook?.id);
  r.check("the channel's row says it failed, without a secret", typeof row?.lastError === "string" && !leaked(row), JSON.stringify(row?.lastError));
  r.check("sending one now does not touch the scheduled one", row?.weekly?.nextAt === moved?.nextAt && row?.weekly?.lastAt === null, JSON.stringify(row?.weekly));

  res = await owner.call("/api/audit?action=notifications.channel.weekly");
  r.check("it is in the activity log, with the channel's name", (res.body?.entries ?? []).some((entry) => entry.detail === "Riepilogo del team"), JSON.stringify(res.body).slice(0, 300));

  res = await owner.call("/api/notifications/channels", json("POST", { name: "Email", kind: "email", events: [], config: { to: ["ops@runpanel.test"] } }));
  const email = res.body?.channel;
  res = await owner.call(`/api/notifications/channels/${email?.id}/weekly`, { method: "POST" });
  r.check("an email without a mail server says so", res.status === 200 && res.body?.ok === false && /posta/.test(res.body?.error ?? ""), JSON.stringify(res.body));
  for (let i = 0; i < 3; i++) await owner.call(`/api/notifications/channels/${email?.id}/weekly`, { method: "POST" });
  res = await owner.call(`/api/notifications/channels/${email?.id}/weekly`, { method: "POST" });
  r.check("past five a minute, a 429", res.status === 429 && typeof res.body?.error === "string", `${res.status} ${JSON.stringify(res.body)}`);

  await store?.db.destroy();
  return r.result();
}
