import { client, createReporter, sleep, SETUP_TOKEN } from "../harness.mjs";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import net from "node:net";
import zlib from "node:zlib";

/**
 * A request line written as it is, on a socket: `fetch` and `http.request`
 * would clean the path first (a backslash becomes a slash, a tab goes), and
 * what has to be proved is what the panel does with the bytes a client can
 * really send.
 */
function rawGet(base, target) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve) => {
    let data = "";
    const socket = net.connect(Number(port), hostname, () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("latin1");
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on("data", (chunk) => (data += chunk));
    const done = () => {
      const head = data.split("\r\n\r\n")[0];
      const status = Number(head.split("\r\n")[0]?.split(" ")[1] ?? 0);
      const location = /\r\nlocation:[ \t]*([^\r\n]*)/i.exec(head)?.[1] ?? null;
      resolve({ status, location });
    };
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", done);
  });
}

/**
 * The errors of the apps over HTTP: the address the SDKs of Sentry post to,
 * and the tab's API.
 *
 * The address needs a real server: the trailing slash every SDK sends must
 * get a 200 and never Next's 308 — while `/projects/`, an API path and
 * `/status/x/` still get theirs —, a wrong key or a collection switched off a
 * 403 that tells the SDK to stop, a body too big a 413, past the limits a
 * 429 with `Retry-After`, a browser's origin checked against the project's.
 * Then the envelopes the real SDKs recorded (tests/fixtures/sentry/), sent
 * with the project's own variables set: nothing secret or personal may reach
 * the store. Then the states, a regression in the bell, who may change what,
 * the activity log, a note, a new key. Run on Postgres too when it is
 * configured, for migration 065.
 */
export const meta = { name: "errors", needsDocker: false, drivers: ["sqlite", "postgres"] };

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

async function invite(owner, base, email, password) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  return { id, account };
}

const eventId = () => randomUUID().replace(/-/g, "");

function errorEvent(overrides = {}) {
  return {
    event_id: eventId(),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    environment: "production",
    release: "4d480c7aa1b2c3d4e5f60718293a4b5c6d7e8f90",
    exception: {
      values: [
        {
          type: "TypeError",
          value: "Cannot read properties of undefined (reading 'items')",
          stacktrace: { frames: [{ filename: "/app/src/cart.js", function: "checkout", lineno: 42, in_app: true }] },
        },
      ],
    },
    ...overrides,
  };
}

function envelope(event, { dsn, items = [] } = {}) {
  const payload = JSON.stringify(event);
  const lines = [JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString(), ...(dsn ? { dsn } : {}) })];
  lines.push(JSON.stringify({ type: "event", length: Buffer.byteLength(payload) }), payload);
  for (const item of items) lines.push(JSON.stringify({ type: item.type }), JSON.stringify(item.payload ?? {}));
  return lines.join("\n") + "\n";
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("errors");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "errors-suite-pw" }));
  const store = await storeHandle(dataDir);
  const count = async (table) => (store ? Number((await store.db.selectFrom(table).select((eb) => eb.fn.countAll().as("n")).executeTakeFirst())?.n ?? 0) : null);

  // --- migration 065, again, over the server's own store ---------------------------------------
  if (store) {
    const m065 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "065-app-errors.ts")).href);
    let again = true;
    try {
      await m065.up(store.db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 065 runs twice over the server's store", again);
  } else {
    r.note("no handle on the store: the checks that read its rows are skipped");
  }

  // --- the trailing slash, as before everywhere but /api/ingest/ -------------------------------
  const raw = (path, init = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });
  let res = await raw("/projects/?x=1");
  r.check("/projects/ still answers 308 to /projects, the query kept", res.status === 308 && res.headers.get("location") === "/projects?x=1", `${res.status} ${res.headers.get("location")}`);
  res = await raw("/api/projects/", { headers: { cookie: owner.cookie } });
  r.check("an API path with the slash too, before any check", res.status === 308 && res.headers.get("location") === "/api/projects", `${res.status} ${res.headers.get("location")}`);
  res = await raw("/api/webhooks/github/abc/", { method: "POST", body: "{}" });
  r.check("and a public one outside the API's matcher", res.status === 308 && res.headers.get("location") === "/api/webhooks/github/abc", `${res.status} ${res.headers.get("location")}`);
  res = await raw("/status/x/");
  r.check("/status/x/ still answers 308 to /status/x", res.status === 308 && res.headers.get("location") === "/status/x", `${res.status} ${res.headers.get("location")}`);
  res = await raw("/status/x");
  r.check("which is the ordinary 404 of a page that is off", res.status === 404, String(res.status));
  res = await raw("/");
  r.check("the root is no trailing slash", res.status !== 308, String(res.status));
  res = await raw("/api/projects", { headers: { cookie: owner.cookie } });
  r.check("without the slash, nothing changed", res.status === 200, String(res.status));

  // Never an open redirect: whatever a client sends, a redirect stays on this
  // panel — no `//host` and no backslash a browser would read as another host.
  for (const target of [
    "//evil.example/",
    "///evil.example/",
    "//evil.example//",
    "/%2F%2Fevil.example/",
    "/%2f/evil.example/",
    "/\\evil.example/",
    "/\\\\evil.example/",
    "/%5Cevil.example/",
    "/%5C%5Cevil.example/",
    "/\t/evil.example/",
    "/%09/evil.example/",
    "/api/%2F%2Fevil.example/",
    "/status/%2F%2Fevil.example/",
  ]) {
    const answer = await rawGet(base, target);
    const shown = JSON.stringify(target);
    r.note(`${shown} → ${answer.status} ${answer.location ?? ""}`);
    if (answer.status >= 300 && answer.status < 400) {
      const location = answer.location ?? "";
      const lands = (() => {
        try {
          return new URL(location, "http://panel.test").host;
        } catch {
          return "unparsable";
        }
      })();
      r.check(
        `${shown}: a redirect that stays on the panel`,
        lands === "panel.test" && location.startsWith("/") && !/^[\/\\]{2}|^\/\\/.test(location) && !location.includes("\\"),
        `${answer.status} ${location}`
      );
    } else {
      r.check(`${shown}: no redirect at all`, answer.status >= 400 || answer.status === 200, String(answer.status));
    }
  }

  // --- a project, collection off ------------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body?.id;
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project says its errors are off", res.body?.errors?.enabled === false && res.body?.errors?.open === 0, JSON.stringify(res.body?.errors));
  res = await owner.call(`/api/projects/${projectId}/errors`);
  r.check("the tab answers, off and with no DSN yet", res.status === 200 && res.body?.settings?.enabled === false && res.body?.dsn === null, JSON.stringify(res.body).slice(0, 300));

  const fakeKey = "0123456789abcdef0123456789abcdef";
  res = await raw(`/api/ingest/api/123456/envelope/?sentry_key=${fakeKey}`, { method: "POST", body: envelope(errorEvent()) });
  r.check("a key nobody holds: 403, and an hour of silence", res.status === 403 && res.headers.get("x-sentry-rate-limits") === "3600::key", `${res.status} ${res.headers.get("x-sentry-rate-limits")}`);
  r.check("never a cookie", !res.headers.get("set-cookie"));

  // --- on -------------------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { enabled: true }));
  const dsn = res.body?.dsn;
  r.check("switched on, with a DSN of its own", res.status === 200 && res.body?.settings?.enabled === true && /^\d{6}$/.test(String(dsn?.id)) && /^[0-9a-f]{32}$/.test(dsn?.key ?? ""), JSON.stringify(res.body?.dsn));
  r.check("the DSN names the panel's ingest address", /\/api\/ingest\/\d{6}$/.test(dsn?.app ?? ""), dsn?.app);
  const ingest = `/api/ingest/api/${dsn?.id}`;
  const auth = { "x-sentry-auth": `Sentry sentry_key=${dsn?.key}, sentry_version=7, sentry_client=test/1.0` };

  const first = errorEvent();
  res = await raw(`${ingest}/envelope/?sentry_key=${dsn?.key}&sentry_version=7`, {
    method: "POST",
    headers: { "content-encoding": "gzip", "content-type": "application/x-sentry-envelope" },
    body: zlib.gzipSync(envelope(first)),
  });
  let body = await res.json().catch(() => null);
  r.check("a gzip envelope at the address with the slash: 200, never 308", res.status === 200 && body?.id === first.event_id, `${res.status} ${JSON.stringify(body)}`);
  r.check("no cookie, never cached", !res.headers.get("set-cookie") && res.headers.get("cache-control") === "no-store");
  res = await raw(`${ingest}/envelope`, { method: "POST", headers: auth, body: envelope(errorEvent()) });
  r.check("without the slash too", res.status === 200, String(res.status));
  res = await raw(`${ingest}/store/`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(errorEvent()) });
  r.check("the older store address, one event as JSON", res.status === 200, String(res.status));
  res = await raw(`${ingest}/envelope/`, { method: "POST", body: envelope(errorEvent(), { dsn: `http://${dsn?.key}@127.0.0.1/api/ingest/${dsn?.id}` }) });
  r.check("signed only by the DSN in the envelope's header", res.status === 200, String(res.status));
  res = await raw(`${ingest}/envelope/?sentry_key=${fakeKey}`, { method: "POST", body: envelope(errorEvent()) });
  r.check("the wrong key: 403 with the header", res.status === 403 && res.headers.get("x-sentry-rate-limits") === "3600::key", String(res.status));

  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(errorEvent(), { items: [{ type: "session", payload: { status: "ok" } }, { type: "client_report" }] }) });
  r.check("sessions are dropped, and the SDK told to stop them for an hour", res.status === 200 && res.headers.get("x-sentry-rate-limits") === "3600:session:key", `${res.status} ${res.headers.get("x-sentry-rate-limits")}`);

  const eventsBefore = await count("error_events");
  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: "x".repeat(1_100_000) });
  r.check("a body over 1 MB: 413", res.status === 413, String(res.status));
  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: { ...auth, "content-encoding": "compress" }, body: "x" });
  r.check("an encoding the panel does not read: 415", res.status === 415, String(res.status));
  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: "not an envelope" });
  r.check("a body that is no envelope: 400", res.status === 400, String(res.status));
  if (store) r.check("and none of them wrote anything", (await count("error_events")) === eventsBefore);

  // --- a browser's origin --------------------------------------------------------------------------
  res = await raw(`${ingest}/envelope/`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" } });
  r.check("a preflight from an origin that is not the project's: 403", res.status === 403, String(res.status));
  res = await raw(`${ingest}/envelope/?sentry_key=${dsn?.key}`, { method: "POST", headers: { origin: "http://localhost:5173" }, body: envelope(errorEvent()) });
  r.check("so is the post", res.status === 403 && !res.headers.get("access-control-allow-origin"), String(res.status));
  res = await owner.call(`/api/projects/${projectId}/errors`);
  r.check("and the tab counts it, with where from", res.body?.warnings?.refusedOrigin >= 2 && res.body?.warnings?.lastRefusedOrigin === "http://localhost:5173", JSON.stringify(res.body?.warnings));
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { origins: ["http://localhost:5173/"] }));
  r.check("an origin added by hand, without its slash", res.status === 200 && JSON.stringify(res.body?.settings?.origins) === '["http://localhost:5173"]', JSON.stringify(res.body?.settings?.origins));
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { origins: ["javascript:alert(1)"] }));
  r.check("and one that is not an origin refused, in Italian", res.status === 400 && /Origine/.test(res.body?.error ?? ""), JSON.stringify(res.body));
  res = await raw(`${ingest}/envelope/`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" } });
  r.check(
    "now the preflight lets it send what an SDK sends",
    res.status === 204 && res.headers.get("access-control-allow-origin") === "http://localhost:5173" && /x-sentry-auth/.test(res.headers.get("access-control-allow-headers") ?? ""),
    `${res.status} ${res.headers.get("access-control-allow-origin")}`
  );
  res = await raw(`${ingest}/envelope/?sentry_key=${dsn?.key}`, { method: "POST", headers: { origin: "http://localhost:5173", "content-type": "text/plain;charset=UTF-8" }, body: envelope(errorEvent()) });
  r.check(
    "and the post, which the browser may read",
    res.status === 200 &&
      res.headers.get("access-control-allow-origin") === "http://localhost:5173" &&
      /\bOrigin\b/.test(res.headers.get("vary") ?? "") &&
      /X-Sentry-Rate-Limits/.test(res.headers.get("access-control-expose-headers") ?? ""),
    `${res.status} ${res.headers.get("access-control-allow-origin")} ${res.headers.get("vary")}`
  );

  // --- the tunnel, as nginx hands it over from an app's own name -----------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { tunnel: true }));
  r.check("the tunnel switched on", res.status === 200 && res.body?.settings?.tunnel === true, JSON.stringify(res.body?.settings));
  const tunnelDsn = `http://${dsn?.key}@127.0.0.1/api/ingest/${dsn?.id}`;
  res = await raw("/api/ingest/tunnel", { method: "POST", headers: { origin: "http://localhost:5173", "content-type": "text/plain;charset=UTF-8" }, body: envelope(errorEvent(), { dsn: tunnelDsn }) });
  r.check("an envelope through the tunnel, signed by its own DSN", res.status === 200, String(res.status));
  res = await raw("/api/ingest/tunnel", { method: "POST", body: envelope(errorEvent(), { dsn: `http://${fakeKey}@127.0.0.1/api/ingest/${dsn?.id}` }) });
  r.check("with another key: 403", res.status === 403, String(res.status));
  res = await raw("/api/ingest/tunnel", { method: "POST", body: envelope(errorEvent()) });
  r.check("with no DSN at all: 403", res.status === 403, String(res.status));
  res = await raw("/api/ingest/tunnel/", { method: "POST", body: envelope(errorEvent(), { dsn: tunnelDsn }) });
  r.check("its address with the slash is not redirected either", res.status !== 308, String(res.status));
  // Before its key matched, only the start of the body is decoded: a first line past 16 KB names none.
  const padded = () => `${JSON.stringify({ event_id: eventId(), dsn: tunnelDsn, pad: " ".repeat(20_000) })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(errorEvent())}\n`;
  res = await raw("/api/ingest/tunnel", { method: "POST", headers: { "content-encoding": "gzip" }, body: zlib.gzipSync(padded()) });
  r.check("an envelope whose first line runs past 16 KB names no key through the tunnel: 403", res.status === 403, String(res.status));
  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: { ...auth, "content-encoding": "gzip" }, body: zlib.gzipSync(padded()) });
  r.check("the same with its key in the headers is decoded whole: 200", res.status === 200, String(res.status));

  // --- grouping, over HTTP --------------------------------------------------------------------------
  const tenTimes = () => errorEvent({ exception: { values: [{ type: "RangeError", value: "Invalid array length", stacktrace: { frames: [{ filename: "/app/src/report.js", function: "build", lineno: 7, in_app: true }] } }] } });
  for (let i = 0; i < 10; i++) await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(tenTimes()) });
  const again = tenTimes();
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(again) });
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(again) });
  res = await owner.call(`/api/projects/${projectId}/errors?status=all`);
  const issues = res.body?.issues ?? [];
  const range = issues.find((i) => i.title === "RangeError: Invalid array length");
  r.check("eleven events of one error are one row, one sent twice counted once", range?.eventCount === 11, JSON.stringify(range).slice(0, 300));
  r.check("with «dove», the release and this hour's bar", range?.culprit === "build() · app/src/report.js" && range?.release?.short === "4d480c7" && range?.bars?.reduce((a, b) => a + b, 0) === 11 && range?.last24h === 11, JSON.stringify(range).slice(0, 400));
  const type = issues.find((i) => i.title.startsWith("TypeError: Cannot read"));
  r.check("the first error is there too, open", type?.status === "open" && type?.eventCount >= 5, JSON.stringify(type).slice(0, 200));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project counts what is to look at", res.body?.errors?.enabled === true && res.body?.errors?.open >= 2, JSON.stringify(res.body?.errors));
  res = await owner.call(`/api/projects/${projectId}/errors?q=array`);
  r.check("the search finds it by its words", res.body?.issues?.length === 1 && res.body.issues[0].id === range?.id, JSON.stringify(res.body?.issues?.map((i) => i.title)));

  // --- the recorded envelopes, with the project's own values --------------------------------------------
  res = await owner.call(
    `/api/projects/${projectId}/env`,
    json("PUT", { vars: [{ key: "STRIPE_SECRET", value: "FixtureProjectSecret-7c1e9" }, { key: "DB_PASSWORD", value: "FixtureDbPass-9f3k2" }] })
  );
  r.check("the project has variables", res.status === 200, JSON.stringify(res.body).slice(0, 200));
  // The values are read at most once a minute: a fresh environment name reads them now.
  const fixtureDir = join(repoRoot, "tests", "fixtures", "sentry");
  let sent = 0;
  for (const file of readdirSync(fixtureDir).filter((f) => f.endsWith(".json"))) {
    const info = JSON.parse(readFileSync(join(fixtureDir, file), "utf8"));
    const headers = { ...auth, "content-type": info.headers["content-type"] ?? "text/plain" };
    if (info.headers["content-encoding"]) headers["content-encoding"] = info.headers["content-encoding"];
    res = await raw(`${ingest}/envelope/`, { method: "POST", headers, body: readFileSync(join(fixtureDir, info.body)) });
    if (res.status === 200) sent++;
    else r.note(`${file}: ${res.status}`);
  }
  r.check("every recorded envelope is accepted", sent === readdirSync(fixtureDir).filter((f) => f.endsWith(".json")).length, String(sent));
  if (store) {
    const payloads = (await store.db.selectFrom("error_events").select("payload").execute()).map((row) => row.payload).join("\n");
    const titles = (await store.db.selectFrom("error_issues").select(["title", "culprit"]).execute()).map((row) => `${row.title} ${row.culprit}`).join("\n");
    const everything = `${payloads}\n${titles}`;
    const NEVER = [
      "mario.rossi@example.com",
      "203.0.113.7",
      "hunter2-fixture",
      "pa55w0rd-fixture",
      "abc123def456",
      "pagetoken123",
      "rpk_fixture",
      "eyJhbGciOiJIUzI1NiJ9",
      "s%3Aabcdef0123456789",
      "4242 4242 4242 4242",
      "4111 1111 1111 1111",
      "FixtureProjectSecret-7c1e9",
      "FixtureDbPass-9f3k2",
    ];
    const left = NEVER.filter((secret) => everything.includes(secret));
    r.check("in the stored rows: no cookie, no Authorization, no rpk_ token, no personal data, no variable's value", left.length === 0, left.join(", "));
    r.check("no header that authenticates or names an address", !/"(authorization|cookie|x-api-key|x-forwarded-for)":/i.test(payloads));
    r.check("no frame variables, modules or request bodies", !/"(vars|modules|cookies|debug_meta|ip_address|email)":/.test(payloads));
  }
  res = await owner.call(`/api/projects/${projectId}/errors?status=all&environment=staging`);
  const python = (res.body?.issues ?? []).find((i) => i.title === "ZeroDivisionError: division by zero");
  r.check("the Python error, in its environment", Boolean(python) && python.environment === "staging", JSON.stringify(res.body?.issues?.map((i) => `${i.environment}:${i.title}`)));

  // --- one error ------------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`);
  r.check("an error in detail, its newest event and the ones kept", res.status === 200 && res.body?.event?.payload?.exception?.values?.[0]?.type === "RangeError" && res.body?.events?.length === 11, `${res.status} ${res.body?.events?.length}`);
  const someEvent = res.body?.events?.[3];
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}?event=${someEvent?.id}`);
  r.check("another event of it on request", res.body?.event?.id === someEvent?.id);
  res = await raw(`/api/projects/${projectId}/errors/${range?.id}/events/${someEvent?.eventId}`, { headers: { cookie: owner.cookie } });
  const downloaded = await res.json().catch(() => null);
  r.check("an event as JSON, as stored", res.status === 200 && downloaded?.event_id === someEvent?.eventId, String(res.status));

  // --- states, and the bell ---------------------------------------------------------------------------
  let inbox = null;
  for (let i = 0; i < 20 && !inbox; i++) {
    const page = await owner.call("/api/notifications?limit=50");
    inbox = (page.body?.items ?? []).find((item) => item.event === "error.new") ?? null;
    if (!inbox) await sleep(150);
  }
  r.check("a new error is in the bell, linking to it", Boolean(inbox) && /Nuovo errore in Negozio/.test(inbox?.title ?? "") && /\?tab=errors&issue=/.test(inbox?.href ?? ""), JSON.stringify(inbox).slice(0, 300));
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "resolve" }));
  r.check("resolved", res.status === 200 && res.body?.issue?.status === "resolved" && res.body?.issue?.resolvedBy === "owner@runpanel.test", JSON.stringify(res.body?.issue).slice(0, 200));
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(tenTimes()) });
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`);
  r.check("and back: a regression", res.body?.issue?.status === "regressed", res.body?.issue?.status);
  let regressed = null;
  for (let i = 0; i < 20 && !regressed; i++) {
    const page = await owner.call("/api/notifications?limit=50");
    regressed = (page.body?.items ?? []).filter((item) => item.event === "error.regressed");
    if (regressed.length === 0) {
      regressed = null;
      await sleep(150);
    }
  }
  r.check("with one notification in the bell", regressed?.length === 1 && /Errore tornato in Negozio/.test(regressed[0].title), JSON.stringify(regressed).slice(0, 300));
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(tenTimes()) });
  await sleep(300);
  res = await owner.call("/api/notifications?limit=50");
  r.check("and only one", (res.body?.items ?? []).filter((item) => item.event === "error.regressed").length === 1);

  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "ignore" }));
  r.check("ignored", res.body?.issue?.status === "ignored");
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(tenTimes()) });
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`);
  r.check("an ignored error counts and stays ignored", res.body?.issue?.status === "ignored" && res.body?.issue?.eventCount === 14, `${res.body?.issue?.status} ${res.body?.issue?.eventCount}`);
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "resolve-next-deploy" }));
  await raw(`${ingest}/envelope/`, { method: "POST", headers: auth, body: envelope(tenTimes()) });
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`);
  r.check("resolved at the next deploy: no deploy yet, still resolved", res.body?.issue?.status === "resolved" && res.body?.issue?.resolveOnDeploy === true, JSON.stringify(res.body?.issue).slice(0, 200));
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "nope" }));
  r.check("an action that does not exist is refused", res.status === 400);

  // --- who may do what ------------------------------------------------------------------------------
  const viewer = await invite(owner, base, "viewer@runpanel.test", "viewer-password-1");
  await owner.call(`/api/users/${viewer.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await viewer.account.call(`/api/projects/${projectId}/errors`);
  r.check("a reader reads the errors, never the key", res.status === 200 && res.body?.dsn === null && (res.body?.issues?.length ?? 0) > 0, JSON.stringify(res.body?.dsn));
  res = await viewer.account.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "reopen" }));
  r.check("but does not change a state", res.status === 403, String(res.status));
  res = await viewer.account.call(`/api/projects/${projectId}/errors`, json("PUT", { enabled: false }));
  r.check("nor the settings", res.status === 403, String(res.status));
  const operator = await invite(owner, base, "operator@runpanel.test", "operator-password-1");
  await owner.call(`/api/users/${operator.id}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "operate", terminal: false }] } }));
  res = await operator.account.call(`/api/projects/${projectId}/errors/${range?.id}`, json("PATCH", { action: "reopen" }));
  r.check("whoever operates the project changes a state", res.status === 200 && res.body?.issue?.status === "open", String(res.status));
  res = await operator.account.call(`/api/projects/${projectId}/errors/key`, { method: "POST" });
  r.check("but makes no new key", res.status === 403, String(res.status));

  await owner.call("/api/api-tokens", json("PATCH", { enabled: true }));
  const token = await owner.call("/api/api-tokens", json("POST", { name: "lettore", access: "read", expiresInDays: null }));
  res = await fetch(`${base}/api/projects/${projectId}/errors/${range?.id}`, { method: "PATCH", headers: { authorization: `Bearer ${token.body?.token}`, "content-type": "application/json" }, body: JSON.stringify({ action: "resolve" }) });
  r.check("a read-only token does not either", res.status === 403, String(res.status));
  res = await fetch(`${base}/api/projects/${projectId}/errors`, { headers: { authorization: `Bearer ${token.body?.token}` } });
  r.check("it reads them", res.status === 200);

  // --- a note, a test error, a new key ------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}/note`, { method: "POST" });
  r.check("«Crea un appunto»: a fix note signed by whoever pressed it", res.status === 201 && res.body?.note?.kind === "fix" && res.body?.note?.createdBy === "owner@runpanel.test" && res.body?.note?.origin === "error", JSON.stringify(res.body).slice(0, 300));
  r.check("with the title, where and the link", /RangeError: Invalid array length/.test(res.body?.note?.body ?? "") && /build\(\) · app\/src\/report\.js/.test(res.body?.note?.body ?? "") && /tab=errors&issue=/.test(res.body?.note?.body ?? ""), res.body?.note?.body);
  res = await owner.call(`/api/projects/${projectId}/errors/${range?.id}/note`, { method: "POST" });
  r.check("asked again, the same note", res.status === 200 && res.body?.existing === true);

  res = await owner.call(`/api/projects/${projectId}/errors/test`, { method: "POST" });
  r.check("a test error goes the SDKs' way", res.status === 200 && res.body?.ok === true && Boolean(res.body?.issueId), JSON.stringify(res.body));

  const oldKey = dsn?.key;
  res = await owner.call(`/api/projects/${projectId}/errors/key`, { method: "POST" });
  const newKey = res.body?.dsn?.key;
  r.check("a new key", res.status === 200 && Boolean(newKey) && newKey !== oldKey);
  res = await raw(`${ingest}/envelope/?sentry_key=${oldKey}`, { method: "POST", body: envelope(errorEvent()) });
  r.check("and the old one stops at once", res.status === 403, String(res.status));
  const newAuth = { "x-sentry-auth": `Sentry sentry_key=${newKey}, sentry_version=7` };

  // --- what the app is handed ------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { injectEnv: true, browserKey: "VITE_SENTRY_DSN", tunnel: false }));
  r.check("«Passa SENTRY_DSN all'app» on", res.status === 200 && res.body?.settings?.injectEnv === true, JSON.stringify(res.body?.settings));
  res = await owner.call(`/api/projects/${projectId}/env/effective?reveal=true`);
  let vars = Object.fromEntries((res.body?.vars ?? []).map((v) => [v.key, v]));
  r.check(
    "the app receives SENTRY_DSN from the panel, with the new key",
    vars.SENTRY_DSN?.source?.kind === "panel" && vars.SENTRY_DSN?.value?.includes(`${newKey}@`) && /\/api\/ingest\/\d{6}$/.test(vars.SENTRY_DSN?.value ?? ""),
    JSON.stringify(vars.SENTRY_DSN)
  );
  r.check("and its environment", vars.SENTRY_ENVIRONMENT?.value === "production" && vars.SENTRY_ENVIRONMENT?.source?.kind === "panel", JSON.stringify(vars.SENTRY_ENVIRONMENT));
  r.check("no browser DSN without a public HTTPS address", !vars.VITE_SENTRY_DSN);
  res = await owner.call(`/api/projects/${projectId}/errors`);
  r.check("and the tab says why", res.body?.httpsAddress === false && res.body?.settings?.browserKey === "VITE_SENTRY_DSN");
  await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { tunnel: true }));
  res = await owner.call(`/api/projects/${projectId}/env/effective?reveal=true`);
  vars = Object.fromEntries((res.body?.vars ?? []).map((v) => [v.key, v]));
  r.check("with the tunnel the browser gets one: its address is only read for the key", vars.VITE_SENTRY_DSN?.source?.kind === "panel" && vars.VITE_SENTRY_DSN?.value?.includes(`${newKey}@`), JSON.stringify(vars.VITE_SENTRY_DSN));
  res = await owner.call(
    `/api/projects/${projectId}/env`,
    json("PUT", {
      vars: [
        { key: "STRIPE_SECRET", value: "FixtureProjectSecret-7c1e9" },
        { key: "DB_PASSWORD", value: "FixtureDbPass-9f3k2" },
        { key: "SENTRY_DSN", value: "https://abc@o1.ingest.sentry.io/1" },
      ],
    })
  );
  res = await owner.call(`/api/projects/${projectId}/env/effective?reveal=true`);
  vars = Object.fromEntries((res.body?.vars ?? []).map((v) => [v.key, v]));
  r.check("a SENTRY_DSN of the project's own always wins", vars.SENTRY_DSN?.source?.kind === "own" && vars.SENTRY_DSN?.value === "https://abc@o1.ingest.sentry.io/1", JSON.stringify(vars.SENTRY_DSN));
  res = await owner.call(`/api/projects/${projectId}/errors`);
  r.check("and the tab says the app keeps using it", res.body?.warnings?.ownDsn === true);

  // --- the activity log ---------------------------------------------------------------------------
  for (const action of ["project.errors.settings", "project.errors.issue", "project.errors.key", "project.errors.test", "project.note.create"]) {
    res = await owner.call(`/api/audit?action=${action}`);
    r.check(`the activity log has ${action}`, (res.body?.entries ?? res.body?.items ?? []).length > 0, JSON.stringify(res.body).slice(0, 200));
  }

  // --- the limits ---------------------------------------------------------------------------------
  let limited = null;
  for (let i = 0; i < 120 && !limited; i++) {
    const answer = await raw(`${ingest}/envelope/`, { method: "POST", headers: newAuth, body: envelope(errorEvent()) });
    if (answer.status === 429) limited = answer;
  }
  r.check(
    "past 100 a minute: 429 with Retry-After and X-Sentry-Rate-Limits",
    Boolean(limited) && Number(limited.headers.get("retry-after")) > 0 && /^\d+::key$/.test(limited.headers.get("x-sentry-rate-limits") ?? ""),
    limited ? `${limited.headers.get("retry-after")} ${limited.headers.get("x-sentry-rate-limits")}` : "never"
  );
  res = await owner.call(`/api/projects/${projectId}/errors`);
  r.check("and the tab says how many were dropped", res.body?.warnings?.dropped >= 1, JSON.stringify(res.body?.warnings));

  // --- off, and emptied -----------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/errors`, json("PUT", { enabled: false }));
  r.check("switched off", res.status === 200 && res.body?.settings?.enabled === false);
  res = await raw(`${ingest}/envelope/`, { method: "POST", headers: newAuth, body: envelope(errorEvent()) });
  r.check("off: 403 with the header", res.status === 403 && res.headers.get("x-sentry-rate-limits") === "3600::key", String(res.status));
  res = await owner.call(`/api/projects/${projectId}/errors`, { method: "DELETE" });
  r.check("«Svuota» removes every error", res.status === 200 && res.body?.removed >= 3, JSON.stringify(res.body));
  if (store) r.check("with their events", (await count("error_events")) === 0 && (await count("error_issue_hours")) === 0);

  // --- a project that never turned it on ---------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Altro" }));
  const otherId = res.body?.id;
  res = await owner.call(`/api/projects/${otherId}/env/effective`);
  const names = (res.body?.vars ?? []).map((v) => v.key);
  r.check("its app is handed no SENTRY_ variable", res.status !== 200 || !names.some((n) => n.startsWith("SENTRY_")), names.join(","));

  // --- a project in the trash collects nothing --------------------------------------------------------
  res = await owner.call(`/api/projects/${otherId}/errors`, json("PUT", { enabled: true }));
  const otherDsn = res.body?.dsn;
  const otherIngest = `/api/ingest/api/${otherDsn?.id}`;
  const otherAuth = { "x-sentry-auth": `Sentry sentry_key=${otherDsn?.key}, sentry_version=7, sentry_client=test/1.0` };
  res = await raw(`${otherIngest}/envelope/`, { method: "POST", headers: otherAuth, body: envelope(errorEvent()) });
  r.check("another project collects once switched on", res.status === 200, String(res.status));
  res = await owner.call(`/api/projects/${otherId}`, { method: "DELETE" });
  r.check("put in the trash", res.status === 200 && res.body?.trashed === true, JSON.stringify(res.body).slice(0, 200));
  res = await raw(`${otherIngest}/envelope/`, { method: "POST", headers: otherAuth, body: envelope(errorEvent()) });
  r.check("in the trash its SDK gets the switched-off answer at once", res.status === 403 && res.headers.get("x-sentry-rate-limits") === "3600::key", String(res.status));
  const trashId = (await owner.call("/api/trash")).body?.items?.find((item) => item.refId === otherId || item.ref_id === otherId)?.id;
  res = await owner.call(`/api/trash/${trashId}/restore`, { method: "POST" });
  let back = null;
  for (let i = 0; i < 40 && !back; i++) {
    const answer = await raw(`${otherIngest}/envelope/`, { method: "POST", headers: otherAuth, body: envelope(errorEvent()) });
    if (answer.status === 200) back = answer;
    else await new Promise((resolve) => setTimeout(resolve, 250));
  }
  r.check("restored, it collects again", Boolean(trashId) && Boolean(back), `${trashId} ${res.status}`);

  // --- a post that names no key in its headers, counted before its body is read ------------------------
  // Last: the callers with no key share one window here, with no trusted proxy to tell them apart.
  const otherTunnel = `http://${otherDsn?.key}@127.0.0.1/api/ingest/${otherDsn?.id}`;
  let through = 0;
  for (let i = 0; i < 35; i++) {
    const answer = await raw("/api/ingest/tunnel", { method: "POST", body: envelope(errorEvent(), { dsn: otherTunnel }) });
    if (answer.status === 200) through++;
  }
  r.check("through the tunnel, a key that matches gives back its turn: 35 in a row get in", through === 35, String(through));
  let gate = null;
  for (let i = 0; i < 40 && !gate; i++) {
    const answer = await raw("/api/ingest/tunnel", { method: "POST", body: envelope(errorEvent()) });
    if (answer.status === 429) gate = answer;
  }
  r.check(
    "posts that name no key are counted: past 30 a minute, 429",
    Boolean(gate) && Number(gate.headers.get("retry-after")) > 0 && /^\d+::key$/.test(gate.headers.get("x-sentry-rate-limits") ?? ""),
    gate ? `${gate.headers.get("retry-after")} ${gate.headers.get("x-sentry-rate-limits")}` : "never"
  );
  res = await raw("/api/ingest/tunnel", { method: "POST", body: envelope(errorEvent(), { dsn: otherTunnel }) });
  r.check("then even one whose envelope names a good key waits, its body unread", res.status === 429, String(res.status));
  res = await raw(`${otherIngest}/envelope/`, { method: "POST", headers: otherAuth, body: envelope(errorEvent()) });
  r.check("while a post signed in its headers still gets in", res.status === 200, String(res.status));

  if (store) await store.db.destroy();
  return r.result();
}
