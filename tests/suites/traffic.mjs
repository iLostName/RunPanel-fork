import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTs } from "../ts-modules.mjs";

/**
 * The traffic statistics on a real server, with a directory standing in for
 * nginx: the suite writes a name's log the way nginx would, and the reader —
 * started by the server, looking every second for this suite only — counts it.
 *
 * What must hold: migration 058 runs twice over the server's own store; a
 * line is counted once, however many looks pass over it, a half line waits,
 * and a log renamed or copied and truncated loses nothing; the sums the API
 * gives back are the lines written; no address, query string or whole
 * referrer reaches the store or an answer; a project the account cannot see
 * is a 404. On Postgres too when it is configured.
 *
 * What nginx itself writes, and its rotation by a reload, is for the real
 * server (§12 of the plan): here nothing reloads anything.
 */
let logsDir = null;

export const meta = {
  name: "traffic",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  env: () => {
    logsDir = mkdtempSync(join(tmpdir(), "runpanel-traffic-"));
    return { RUNPANEL_TEST_TRAFFIC_DIR: logsDir, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;

const BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
const SECRET_IP = "198.51.100.23";
const SECRET_QUERY = "supersegreto123";
const SECRET_SEARCH = "ricerca-privata";
const SECRET_TOKEN = "Xy7kP2mQ9vR4tZ8wL1nB5cD3";

/** One line as nginx writes it with the panel's format. */
function line(at, fields = {}) {
  return `${JSON.stringify({
    t: Number((at / 1000).toFixed(3)),
    m: "GET",
    u: "/",
    s: 200,
    b: 1000,
    ut: "0.020",
    ct: "text/html; charset=utf-8",
    mt: "",
    r: "",
    a: BROWSER,
    ip: "203.0.113.10",
    ...fields,
  })}\n`;
}

/** A statement on the server's store, whichever driver it runs. */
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

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("traffic");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "traffic-suite-pw" }));
  r.check("the stand-in directory is there", Boolean(logsDir) && existsSync(logsDir), String(logsDir));

  // --- migration 058, again, over the server's own store ---------------------------------------
  const store = await storeHandle(dataDir);
  if (!store) {
    r.note("no handle on the store: the checks that read it are skipped");
  } else {
    const m058 = await loadTs(repoRoot, "lib", "db", "migrations", "058-traffic.ts");
    let again = true;
    try {
      await m058.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 058 runs twice over the server's store", again);
  }

  // --- a project with two names ---------------------------------------------------------------
  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body.id;
  await owner.call(`/api/projects/${projectId}`, json("PATCH", { port: 3456 }));
  res = await owner.call("/api/domains", json("POST", { name: "esempio.it" }));
  const domainId = res.body.id;
  res = await owner.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId, subdomain: "negozio" }));
  r.check("a name to visit", res.status === 201, show(res));
  res = await owner.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId, subdomain: "shop" }));
  r.check("and a second one", res.status === 201, show(res));
  const traffic = (range = "24h") => owner.call(`/api/projects/${projectId}/traffic?range=${range}&tz=-60`);

  res = await traffic();
  r.check("off until turned on", res.status === 200 && res.body.state === "off" && res.body.totals?.requests === 0, show(res));
  res = await owner.call("/api/domains/traffic", json("PUT", { enabled: true }));
  r.check("turned on from Domains", res.status === 200 && res.body.settings?.enabled === true && res.body.supported === true, show(res));
  res = await traffic();
  r.check("now counting", res.body.state === "on", show(res));

  // --- lines, counted once ---------------------------------------------------------------------
  const log = join(logsDir, "negozio.esempio.it.access.log");
  const now = Date.now();
  const firstVisit = now - 9000;
  writeFileSync(
    log,
    [
      line(now - 12000, { u: `/?q=${SECRET_QUERY}`, ip: SECRET_IP, r: `https://www.google.com/search?q=${SECRET_SEARCH}` }),
      line(now - 11000, { u: `/reset/${SECRET_TOKEN}`, ip: "203.0.113.11", a: "curl/8.5.0", ct: "application/json" }),
      line(now - 10000, { u: "/app.js", ct: "application/javascript", ip: "203.0.113.12" }),
      line(firstVisit, { u: "/ordini/1234", s: 500, ut: "1.500", ct: "text/html" }),
      line(now - 8000, { a: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", ip: "66.249.66.1" }),
      // Never traffic: certbot's challenge, and the panel's own pages.
      line(now - 7000, { u: "/.well-known/acme-challenge/abc", a: "Let's Encrypt validation server" }),
      line(now - 6000, { u: `/.well-known/runpanel-maintenance/${SECRET_TOKEN}` }),
      // The maintenance page: a request, in no class, and no visit.
      line(now - 5000, { s: 503, mt: "1", ut: "" }),
    ].join("")
  );

  const settle = async (want) => {
    const deadline = Date.now() + 20_000;
    let last = null;
    while (Date.now() < deadline) {
      last = await traffic();
      if (last.body?.totals?.requests === want) return last;
      await sleep(400);
    }
    return last;
  };
  res = await settle(6);
  const totals = res.body?.totals ?? {};
  r.check("the reader counts the lines within seconds", totals.requests === 6, show(res));
  r.check("in their classes, the panel's page apart", totals.s2xx === 4 && totals.s5xx === 1 && totals.pageServed === 1 && totals.bots === 1, JSON.stringify(totals));
  r.check("page views: people's HTML", totals.pageviews === 1, JSON.stringify(totals));
  r.check("four people, one bot", totals.visitors === 4, JSON.stringify(totals));
  r.check("the last visit is a person's the app answered: not a bot's, nor the panel's page", res.body.lastRequestAt === firstVisit, `${res.body.lastRequestAt} ${firstVisit}`);
  r.check("errors are among the app's answers", Math.abs(totals.errorRate - 1 / 5) < 1e-9, String(totals.errorRate));
  r.check("the app's time is measured", totals.p95 !== null && totals.p95 > 1000, String(totals.p95));
  r.check("pages are listed normalised", res.body.topPaths?.length === 1 && res.body.topPaths[0].value === "/", JSON.stringify(res.body.topPaths));
  r.check("and referrers by site name", res.body.topReferrers?.length === 1 && res.body.topReferrers[0].value === "google.com", JSON.stringify(res.body.topReferrers));
  r.check("each name its own row", res.body.hosts?.find((host) => host.hostname === "negozio.esempio.it")?.requests === 6 && res.body.hosts.find((host) => host.hostname === "shop.esempio.it")?.requests === 0, JSON.stringify(res.body.hosts));
  r.check("a chart's worth of points", res.body.series?.t?.length >= 288 && res.body.series.requests.some((n) => n > 0), String(res.body.series?.t?.length));

  await sleep(3000);
  res = await traffic();
  r.check("three more looks count nothing twice", res.body.totals?.requests === 6, show(res));

  // A line nginx is still writing waits for its end.
  const half = line(now - 4000, { u: "/meta" });
  appendFileSync(log, line(now - 4500, { u: "/prima" }) + half.slice(0, 40));
  res = await settle(7);
  r.check("a whole new line is counted", res.body?.totals?.requests === 7, show(res));
  await sleep(2500);
  res = await traffic();
  r.check("half a line is not", res.body.totals?.requests === 7, show(res));
  appendFileSync(log, half.slice(40));
  res = await settle(8);
  r.check("and is once it ends", res.body?.totals?.requests === 8, show(res));

  // --- rotations: by rename, with an old worker still writing, and by copytruncate -----------------
  renameSync(log, `${log}.1`);
  appendFileSync(`${log}.1`, line(Date.now() - 3000, { u: "/vecchio-worker" }));
  writeFileSync(log, line(Date.now() - 2000, { u: "/nuovo" }));
  res = await settle(10);
  r.check("renamed: the old file's last line and the new file's, once each", res.body?.totals?.requests === 10, show(res));
  appendFileSync(`${log}.1`, line(Date.now() - 1000, { u: "/ancora-vecchio" }));
  appendFileSync(log, line(Date.now() - 1000, { u: "/ancora-nuovo" }));
  res = await settle(12);
  r.check("both followed while both are written", res.body?.totals?.requests === 12, show(res));
  await sleep(2000);
  appendFileSync(log, line(Date.now() - 500, { u: "/prima-della-copia" }));
  copyFileSync(log, `${log}.1`);
  writeFileSync(log, line(Date.now(), { u: "/dopo-la-copia" }));
  res = await settle(14);
  r.check("copied and truncated: the copy's unread line and the new one, once each", res.body?.totals?.requests === 14, show(res));
  await sleep(2500);
  res = await traffic();
  r.check("and nothing twice after", res.body.totals?.requests === 14, show(res));

  // --- the other periods ----------------------------------------------------------------------------
  for (const range of ["7d", "30d"]) {
    res = await traffic(range);
    r.check(`${range} counts the same lines`, res.status === 200 && res.body.totals?.requests === 14 && res.body.range === range, show(res));
  }
  res = await owner.call(`/api/projects/${projectId}/traffic?range=1y`);
  r.check("an unknown period is a 400", res.status === 400, show(res));
  res = await owner.call("/api/domains");
  r.check("Domains shows each name's requests of the day", res.body.hosts?.find((host) => host.hostname === "negozio.esempio.it")?.requests24h === 14, show(res));
  res = await owner.call("/api/domains/traffic");
  const file = res.body.files?.find((entry) => entry.hostname === "negozio.esempio.it");
  r.check("and where the reader is, caught up", file && file.lagBytes === 0 && typeof file.readAt === "number", show(res));

  // --- nothing private kept ----------------------------------------------------------------------------
  const secrets = [SECRET_IP, SECRET_QUERY, SECRET_SEARCH, SECRET_TOKEN, "203.0.113.10", "Googlebot"];
  const answers = JSON.stringify([await traffic(), await traffic("30d"), await owner.call("/api/domains/traffic"), await owner.call("/api/domains")]);
  r.check("no address, query, search or token in any answer", secrets.every((secret) => !answers.includes(secret)), secrets.filter((secret) => answers.includes(secret)).join());
  if (store) {
    const tables = ["traffic_samples", "traffic_top", "traffic_files", "traffic_sketches", "project_traffic", "settings"];
    const rows = await Promise.all(tables.map((table) => store.db.selectFrom(table).selectAll().execute()));
    const dump = JSON.stringify(rows);
    r.check("nor anywhere in the store", secrets.every((secret) => !dump.includes(secret)), secrets.filter((secret) => dump.includes(secret)).join());
    r.check("the store has the counts", rows[0].length > 0 && rows[4].length === 1, rows.map((table) => table.length).join());
    await store.db.destroy();
  }

  // --- who may read it ------------------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "viewer@runpanel.test", hours: 1 }));
  const invite = res.body?.invitePath?.split("/").pop();
  const viewerId = res.body?.user?.id;
  const viewer = client(base);
  await viewer.call("/api/auth/invite", json("POST", { token: invite, password: "viewer-pw-1" }));
  res = await viewer.call(`/api/projects/${projectId}/traffic`);
  r.check("a project the account cannot see is a 404", res.status === 404, show(res));
  await owner.call(`/api/users/${viewerId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await viewer.call(`/api/projects/${projectId}/traffic`);
  r.check("whoever sees it reads its traffic, and may not turn the statistics on", res.status === 200 && res.body.totals?.requests === 14 && res.body.canEnable === false, show(res));
  res = await client(base).call(`/api/projects/${projectId}/traffic`);
  r.check("no session, nothing", res.status === 401, show(res));

  // --- turned off: the store keeps the numbers, the raw log goes once read -------------------------------
  res = await owner.call("/api/domains/traffic", json("PUT", { enabled: false }));
  r.check("turned off", res.status === 200 && res.body.settings?.enabled === false, show(res));
  res = await traffic();
  r.check("the numbers stay, and the page says why they stopped", res.body.state === "off" && res.body.totals?.requests === 14, show(res));
  rmSync(logsDir, { recursive: true, force: true });
  return r.result();
}
