import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The security check of the server over HTTP (Salute › Sicurezza): who may
 * read it, run it again, fix and accept; that on Windows and in CI it ends in
 * verdicts and never in an error — neutral off Linux, never green for what
 * needs root without it; that a fix is refused to anyone but the owner and,
 * for the ones that touch the system, without root or in a throwaway
 * instance; and that accepting a risk and taking it back land in the activity
 * log. The verdicts themselves are `host-security-unit`'s. Named so as not to
 * be `security.mjs`, which exists. Run on Postgres too when it is configured,
 * for migration 064.
 */
export const meta = { name: "security-audit", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });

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

async function invite(owner, base, email, password, permissions) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  await owner.call(`/api/users/${id}`, json("PATCH", { access: { permissions, grants: [] } }));
  return { id, account };
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("security-audit");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "security-audit-pw" }));
  const store = await storeHandle(dataDir);

  // --- migration 064, again, over the server's own store -------------------------------
  if (store) {
    const m064 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "064-security.ts")).href);
    let again = true;
    try {
      await m064.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 064 runs twice over the server's store", again);
    await store.db.destroy();
  }

  // --- who may read ----------------------------------------------------------------------------
  let res = await client(base).call("/api/security");
  r.check("no session, no report", res.status === 401, String(res.status));
  res = await client(base).call("/api/security/check", { method: "POST" });
  r.check("nor a check", res.status === 401, String(res.status));

  const reader = await invite(owner, base, "reader@runpanel.test", "reader-password-1", ["diagnostics"]);
  const nobody = await invite(owner, base, "nobody@runpanel.test", "nobody-password-1", ["monitor"]);
  res = await nobody.account.call("/api/security");
  r.check("without the Diagnostica's permission: refused", res.status === 403, String(res.status));
  res = await nobody.account.call("/api/security/check", { method: "POST" });
  r.check("and cannot run it either", res.status === 403, String(res.status));
  res = await nobody.account.call("/api/cluster/security");
  r.check("nor read every server's", res.status === 403, String(res.status));

  res = await owner.call("/api/security");
  r.check("before the first check: no verdict, nothing invented", res.status === 200 && res.body?.checkedAt === null && Array.isArray(res.body?.checks) && res.body.checks.length === 0, JSON.stringify(res.body).slice(0, 300));
  if (process.platform !== "linux") r.check("off Linux the page knows it before any check", res.body?.applicable === false, String(res.body?.applicable));
  const raw = await fetch(`${base}/api/security`, { headers: { cookie: owner.cookie } });
  r.check("and the answer is never cached", raw.status === 200 && raw.headers.get("cache-control") === "no-store", String(raw.headers.get("cache-control")));
  res = await owner.call("/api/diagnostics");
  r.check("the Diagnostica has no security row before a check", res.status === 200 && !(res.body?.checks ?? []).some((check) => check.id === "security"));

  // --- a check -----------------------------------------------------------------------------------
  res = await reader.account.call("/api/security/check", { method: "POST" });
  r.check("whoever holds the Diagnostica may run it: 202 at once", res.status === 202 && res.body?.running === true, `${res.status} ${JSON.stringify(res.body)}`);
  let report = null;
  for (let i = 0; i < 180 && !report; i++) {
    const page = await owner.call("/api/security");
    if (page.body?.checkedAt && !page.body.running) report = page.body;
    else await sleep(500);
  }
  r.check("the report arrives", Boolean(report), "no checkedAt after 90 s");
  const again = await fetch(`${base}/api/security/check`, { method: "POST", headers: { cookie: owner.cookie, "content-type": "application/json", origin: base } });
  const againBody = await again.json().catch(() => ({}));
  r.check(
    "at most one a minute: 429 with Retry-After",
    again.status === 429 && Number(again.headers.get("retry-after")) >= 1 && /riprova tra/.test(againBody.error ?? ""),
    `${again.status} ${again.headers.get("retry-after")} ${JSON.stringify(againBody)}`
  );

  if (report) {
    const checks = report.checks ?? [];
    const ids = new Set(checks.map((item) => item.check));
    r.check("every check is there", ["ssh-root", "ssh-password", "firewall", "ports", "updates", "reboot", "fail2ban", "auto-updates", "http", "docker", "data-perms"].every((id) => ids.has(id)), [...ids].join(","));
    r.check("only verdicts: no tone outside the four", checks.every((item) => ["ok", "warn", "danger", "neutral"].includes(item.tone)));
    r.check("«non verificabile» is neutral, never green", checks.filter((item) => item.state === "unverifiable").every((item) => item.tone === "neutral"));
    r.check("the owner is the owner", report.owner === true);
    if (process.platform !== "linux") {
      r.check("off Linux every verdict is neutral, none an error", report.applicable === false && checks.every((item) => item.tone === "neutral") && report.counts?.toFix === 0, JSON.stringify(checks.filter((item) => item.tone !== "neutral")).slice(0, 300));
      res = await owner.call("/api/diagnostics?fresh=1");
      r.check("and the Diagnostica adds no row for it", res.status === 200 && !(res.body?.checks ?? []).some((check) => check.id === "security"));
    } else {
      r.check("on Linux it applies, or says why not", typeof report.applicable === "boolean");
      if (report.root === false) {
        r.check("without root no fix but the data folder's is offered", checks.every((item) => !item.fix || item.fix.id === "data-perms"));
      }
      if (report.applicable) {
        res = await owner.call("/api/diagnostics?fresh=1");
        const row = (res.body?.checks ?? []).find((check) => check.id === "security");
        r.check("the Diagnostica gains «Sicurezza», pointing at the page", row?.title === "Sicurezza" && row?.href === "/security" && /da sistemare/.test(row?.detail ?? ""), JSON.stringify(row));
      }
    }
  }

  // --- what a reader sees -----------------------------------------------------------------------------
  res = await reader.account.call("/api/security");
  r.check("a reader sees the verdicts", res.status === 200 && res.body?.owner === false && Array.isArray(res.body?.checks));
  r.check("never the commands nor the buttons", (res.body?.checks ?? []).every((item) => item.commands === null && item.fix === null));
  // Without a cluster there are no other servers to ask: the page reads /api/security.
  res = await reader.account.call("/api/cluster/security");
  r.check("every server's answers too, a list of none without a cluster", res.status === 200 && Array.isArray(res.body?.servers), JSON.stringify(res.body).slice(0, 200));

  // --- fixes ---------------------------------------------------------------------------------------------
  res = await reader.account.call("/api/security/fix", json("POST", { fix: "data-perms" }));
  r.check("a fix is the owner's", res.status === 403, String(res.status));
  res = await owner.call("/api/security/fix", json("POST", { fix: "reboot" }));
  r.check("a reboot is not a fix", res.status === 400, `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call("/api/security/fix", json("POST", { fix: "fail2ban" }));
  r.check("fail2ban here: refused, never applied — no root, nothing to do, or a throwaway instance", res.status === 409 && typeof res.body?.error === "string", `${res.status} ${JSON.stringify(res.body)}`);
  res = await owner.call("/api/security/fix", json("POST", { fix: "auto-updates" }));
  r.check("the automatic updates too", res.status === 409, `${res.status} ${JSON.stringify(res.body)}`);

  if (process.platform === "linux" && report?.applicable) {
    chmodSync(dataDir, 0o755);
    res = await owner.call("/api/security/fix", json("POST", { fix: "data-perms" }));
    const mode = statSync(dataDir).mode & 0o777;
    r.check("Correggi brings the data folder back to 0700", res.status === 200 && mode === 0o700, `${res.status} ${JSON.stringify(res.body)} ${mode.toString(8)}`);
    const log = await owner.call("/api/audit?action=security.fix");
    r.check("and the activity log says so", (log.body?.entries ?? []).some((entry) => entry.detail === "data-perms"), JSON.stringify(log.body).slice(0, 200));
  } else {
    res = await owner.call("/api/security/fix", json("POST", { fix: "data-perms" }));
    r.check("the data folder's modes where there are none: refused", res.status === 409, String(res.status));
    r.note("data-perms applied only on a Linux server");
  }

  // --- accepting a risk ----------------------------------------------------------------------------------------
  res = await reader.account.call("/api/security/acks", json("PUT", { check: "ports", subject: "tcp/9999", note: "VPN" }));
  r.check("accepting a risk is the owner's", res.status === 403, String(res.status));
  res = await owner.call("/api/security/acks", json("PUT", { check: "nothing", subject: "" }));
  r.check("an unknown check is refused", res.status === 400, String(res.status));
  res = await owner.call("/api/security/acks", json("PUT", { check: "ports", subject: "tcp/9999; rm -rf /" }));
  r.check("a subject has a shape", res.status === 400, String(res.status));
  res = await owner.call("/api/security/acks", json("PUT", { check: "ports", subject: "tcp/9999", note: "La porta del mio MinIO, solo dalla VPN" }));
  const ack = res.body?.ack;
  r.check("accepted, with its note", res.status === 200 && ack?.check === "ports" && ack?.subject === "tcp/9999" && /MinIO/.test(ack?.note ?? ""), JSON.stringify(res.body));
  res = await owner.call("/api/security/acks", json("PUT", { check: "ports", subject: "tcp/9999", note: "Cambiata" }));
  r.check("the same pair again replaces the note, one row", res.status === 200 && res.body?.ack?.id === ack?.id && res.body?.ack?.note === "Cambiata", JSON.stringify(res.body));
  res = await owner.call("/api/security/acks", json("PUT", { check: "firewall" }));
  const whole = res.body?.ack;
  r.check("a whole check, without a subject", res.status === 200 && whole?.subject === "", JSON.stringify(res.body));
  let log = await owner.call("/api/audit?action=security.ack");
  r.check("accepting is in the activity log", (log.body?.entries ?? []).some((entry) => entry.detail === "ports tcp/9999") && (log.body?.entries ?? []).some((entry) => entry.detail === "firewall"), JSON.stringify(log.body).slice(0, 300));

  res = await reader.account.call(`/api/security/acks/${ack?.id}`, { method: "DELETE" });
  r.check("taking it back is the owner's", res.status === 403, String(res.status));
  res = await owner.call(`/api/security/acks/${ack?.id}`, { method: "DELETE" });
  r.check("taken back", res.status === 200, String(res.status));
  res = await owner.call(`/api/security/acks/${ack?.id}`, { method: "DELETE" });
  r.check("twice is not found", res.status === 404, String(res.status));
  log = await owner.call("/api/audit?action=security.unack");
  r.check("and the log says so", (log.body?.entries ?? []).some((entry) => entry.detail === "ports tcp/9999"), JSON.stringify(log.body).slice(0, 300));
  log = await owner.call("/api/audit?action=security.fix");
  r.check("a refused fix is not in the log", process.platform === "linux" || (log.body?.entries ?? []).length === 0, JSON.stringify(log.body).slice(0, 200));

  return r.result();
}
