import { createReporter } from "../harness.mjs";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

/**
 * The errors of the apps, without a server: what an SDK of Sentry sends
 * (lib/error-envelope.ts), what is kept of it (lib/error-scrub.ts), which
 * events are one error (lib/error-grouping.ts) and the rules around them
 * (lib/error-rules.ts) — then migration 065, twice over one store.
 *
 * The cleaning is held against envelopes the official SDKs really sent
 * (tests/fixtures/sentry/, each with the SDK's version): Node 11 with an
 * HTTP request, Python 3 with the frames' variables, the browser with its
 * session. Nothing secret or personal they carry may survive.
 */
export const meta = { name: "errors-unit", needsDocker: false, drivers: [], standalone: true };

const MIN = 60_000;
const HOUR = 60 * MIN;
const enc = (text) => new TextEncoder().encode(text);

export async function run({ repoRoot }) {
  const r = createReporter("errors-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const e = await load("lib", "error-envelope.ts");
  const s = await load("lib", "error-scrub.ts");
  const g = await load("lib", "error-grouping.ts");
  const rules = await load("lib", "error-rules.ts");
  const { redactValues } = await load("lib", "redact.ts");
  const { MemoryRateLimit } = await load("lib", "memory-rate-limit.ts");
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // --- the envelope ------------------------------------------------------------------------
  {
    const header = '{"event_id":"9ec79c33ec9942ab8353589fcb2e04dc","dsn":"https://e12d836b15bb49d7bbf99e64295d995b@panel.example.com/api/ingest/123456"}';
    const event = '{"message":"ciao è","level":"error"}';
    const bytes = enc(event).length;
    const withLength = e.parseEnvelope(enc(`${header}\n{"type":"event","length":${bytes}}\n${event}\n`));
    r.check("an item with a length, in bytes not characters", withLength.items?.length === 1 && new TextDecoder().decode(withLength.items[0].payload) === event, JSON.stringify(withLength).slice(0, 200));
    const noLength = e.parseEnvelope(enc(`${header}\n{"type":"event"}\n${event}\n{"type":"attachment","length":5}\nhello\n`));
    r.check("an item without one runs to the end of its line", noLength.items?.length === 2 && e.itemJson(noLength.items[0])?.level === "error" && noLength.items[1].type === "attachment");
    const crlf = e.parseEnvelope(enc(`${header}\r\n{"type":"event"}\r\n${event}\r\n`));
    r.check("lines that end in \\r\\n", crlf.items?.length === 1 && e.itemJson(crlf.items[0])?.message === "ciao è", JSON.stringify(crlf).slice(0, 160));
    const last = e.parseEnvelope(enc(`${header}\n{"type":"event","length":${bytes}}\n${event}`));
    r.check("the last line needs no newline", last.items?.length === 1);
    r.check("a broken header is refused", "error" in e.parseEnvelope(enc(`not json\n{"type":"event"}\n{}`)));
    r.check("so is an item header that is not one", "error" in e.parseEnvelope(enc(`${header}\n{"length":2}\n{}`)));
    r.check("and a length past the end", "error" in e.parseEnvelope(enc(`${header}\n{"type":"event","length":999}\n{}`)));
    r.check("and an empty body", "error" in e.parseEnvelope(new Uint8Array(0)));
    r.check("the header alone, to find the key before the items", e.envelopeHeader(enc(`${header}\n{"type":"event"}\n{}`))?.event_id === "9ec79c33ec9942ab8353589fcb2e04dc");
    const many = `${header}\n` + Array.from({ length: e.ENVELOPE_MAX_ITEMS + 1 }, () => '{"type":"client_report"}\n{}').join("\n");
    r.check("an envelope of hundreds of items is refused", "error" in e.parseEnvelope(enc(many)));
  }

  // --- the key, three ways -----------------------------------------------------------------------
  {
    const key = "0123456789abcdef0123456789abcdef";
    r.check("from X-Sentry-Auth", e.keyFromAuthHeader(`Sentry sentry_key=${key}, sentry_version=7, sentry_client=sentry.python/3.0.2`) === key);
    r.check("from the older Authorization: Sentry", e.keyFromAuthHeader(`Sentry sentry_version=7,sentry_key=${key}`) === key);
    r.check("not from a Bearer", e.keyFromAuthHeader(`Bearer ${key}`) === null && e.keyFromAuthHeader(null) === null);
    r.check("the client too, for the expert view", e.clientFromAuthHeader(`Sentry sentry_key=${key}, sentry_client=sentry.python/3.0.2`) === "sentry.python/3.0.2");
    const named = e.keyFromEnvelopeHeader({ dsn: `https://${key}@panel.example.com/api/ingest/123456` });
    r.check("from the DSN in the envelope's header", named?.key === key && named?.projectId === "123456", JSON.stringify(named));
    r.check("a header without a DSN names nothing", e.keyFromEnvelopeHeader({}) === null && e.keyFromEnvelopeHeader(null) === null);
    r.check("a key has the shape of one", e.isPublicKey(key) && !e.isPublicKey(key.toUpperCase()) && !e.isPublicKey("abc"));
    r.check("a DSN's number is six digits", e.isDsnId("123456") && !e.isDsnId("012345") && !e.isDsnId("1234567") && !e.isDsnId("12a456"));
  }

  // --- the DSN -------------------------------------------------------------------------------
  {
    const dsn = e.buildDsn("https://panel.example.com", "abc", "123456");
    r.check("a DSN names the key, the host and /api/ingest/<number>", dsn === "https://abc@panel.example.com/api/ingest/123456", dsn);
    r.check("with a port", e.buildDsn("http://127.0.0.1:3000/", "abc", "123456") === "http://abc@127.0.0.1:3000/api/ingest/123456");
    const parsed = e.parseDsn(dsn);
    r.check("read back the way the SDKs read it: what comes before /api/<id>/", parsed?.path === "/api/ingest" && parsed?.projectId === "123456" && parsed?.host === "panel.example.com");
    r.check("so the SDK posts to /api/ingest/api/<id>/envelope/", `${parsed.path}/api/${parsed.projectId}/envelope/` === "/api/ingest/api/123456/envelope/");
    r.check("a DSN without a number at the end is no DSN", e.parseDsn("https://abc@panel.example.com/api/ingest/abc") === null && e.parseDsn("https://panel.example.com/1") === null);
  }

  // --- what is kept, what the SDK is told -------------------------------------------------------
  {
    r.check("events are kept", e.itemFate("event") === "keep");
    r.check("client reports and feedback are dropped quietly", e.itemFate("client_report") === "ignore" && e.itemFate("user_report") === "ignore");
    r.check("the rest is refused", ["transaction", "session", "sessions", "attachment", "replay_event", "profile", "check_in", "log"].every((t) => e.itemFate(t) === "refuse"));
    const categories = e.refusedCategories([{ type: "event" }, { type: "session" }, { type: "sessions" }, { type: "transaction" }, { type: "client_report" }]);
    r.check("refused types become their categories, once each", same(categories, ["session", "transaction"]), JSON.stringify(categories));
    r.check("an hour for those categories, for this key", e.rateLimitQuota(3600, categories) === "3600:session;transaction:key");
    r.check("no categories is all of them: what a 403 or a 429 says", e.rateLimitQuota(3600) === "3600::key" && e.rateLimitQuota(0.2) === "1::key");
    r.check("encodings the panel decodes", ["", "gzip", "deflate", "br", "zstd", "identity"].every((x) => e.bodyEncoding(x) !== null) && e.bodyEncoding("compress") === null);
  }

  // --- the browser's origin --------------------------------------------------------------------
  {
    r.check("an origin is scheme and host", e.normalizeOrigin("https://Shop.Example.com") === "https://shop.example.com" && e.normalizeOrigin("http://localhost:5173/") === "http://localhost:5173");
    r.check("with a path or credentials it is none", e.normalizeOrigin("https://shop.example.com/x") === null && e.normalizeOrigin("https://u:p@shop.example.com") === null && e.normalizeOrigin("ftp://x") === null);
    r.check("one of the project's names, any scheme", e.originAllowed("https://shop.example.com", ["shop.example.com"], []) && e.originAllowed("http://shop.example.com", ["shop.example.com"], []));
    r.check("an origin added by hand, exactly", e.originAllowed("http://localhost:5173", [], ["http://localhost:5173"]) && !e.originAllowed("http://localhost:5174", [], ["http://localhost:5173"]));
    r.check("anything else is refused", !e.originAllowed("https://evil.example", ["shop.example.com"], []) && !e.originAllowed("null", ["shop.example.com"], []));
  }

  // --- one event's fields -------------------------------------------------------------------------
  {
    r.check("levels the panel knows, error otherwise", e.eventLevel("warn") === "warning" && e.eventLevel("critical") === "fatal" && e.eventLevel("nope") === "error" && e.eventLevel(undefined) === "error");
    r.check("no environment is production, as the SDKs say", e.eventEnvironment(undefined) === "production" && e.eventEnvironment(" staging ") === "staging" && e.eventEnvironment("a/b\n") === "ab");
    r.check("an event id loses a UUID's dashes", e.eventId("9EC79C33-EC99-42AB-8353-589FCB2E04DC") === "9ec79c33ec9942ab8353589fcb2e04dc" && e.eventId("x") === null);
    const now = Date.UTC(2026, 11, 2, 10);
    r.check("seconds, or an ISO date", e.eventTime(now / 1000, now + 5000) === now && e.eventTime(new Date(now).toISOString(), now + 5000) === now);
    r.check("a time far off is when it arrived", e.eventTime(now / 1000 + 2 * 86_400, now) === now && e.eventTime("yesterday", now) === now);
  }

  // --- cleaning ------------------------------------------------------------------------------------
  {
    r.check("keys that name a secret, by their words", ["password", "api_key", "x-api-key", "sessionId", "PHPSESSID", "connect.sid", "authToken", "creditCard", "card_number", "csrf"].every(s.isSensitiveKey));
    r.check("and the words that only look like one", !["author", "authorName", "discard", "cardinality", "passed", "spinner", "max_tokens", "inside"].some(s.isSensitiveKey));
    const text = s.scrubText(
      "GET https://shop:pa55w0rd@api.example.com/x?token=abc123&page=2 password=hunter2 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.c2ln mail mario.rossi@example.com card 4242 4242 4242 4242 rpk_" +
        "abcdefghijklmnopqrstuvwxyz012345"
    );
    for (const secret of ["pa55w0rd", "abc123", "hunter2", "eyJhbGci", "mario.rossi@example.com", "4242 4242", "rpk_abcdef"]) {
      r.check(`text: ${secret} goes`, !text.includes(secret), text);
    }
    r.check("text: what says where stays", text.includes("api.example.com/x?") && text.includes("page=2"), text);
    const gh = "gh" + "p_" + "A".repeat(36);
    const aws = "AKIA" + "B".repeat(16);
    r.check("GitHub tokens and AWS key ids", !s.scrubText(`${gh} ${aws}`).includes("AAAA") && !s.scrubText(aws).includes("BBBB"));
    r.check("a private key block, even cut off", s.scrubText("x -----BEGIN RSA PRIVATE KEY-----\nMIIabc") === `x ${s.FILTERED}`);
    r.check("a card must pass Luhn and start like one", s.isCardNumber("4111 1111 1111 1111") && !s.isCardNumber("4111 1111 1111 1112") && !s.isCardNumber("1733150000000"));
    r.check("a timestamp in ms is not a card", s.scrubText("at 1733150000000") === "at 1733150000000");
    r.check("prose is not a credential", s.scrubText("Basic information missing") === "Basic information missing" && s.scrubText("Unexpected token u in JSON") === "Unexpected token u in JSON");
    const big = "a".repeat(4000);
    const started = Date.now();
    for (let i = 0; i < 200; i++) s.scrubText(`${big}${i} ${"Z9".repeat(1000)}`);
    r.check("long strings stay fast", Date.now() - started < 2000, `${Date.now() - started} ms`);
  }

  // --- the recorded envelopes ---------------------------------------------------------------------
  const fixtureDir = join(repoRoot, "tests", "fixtures", "sentry");
  const fixtures = readdirSync(fixtureDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const info = JSON.parse(readFileSync(join(fixtureDir, f), "utf8"));
      let body = readFileSync(join(fixtureDir, info.body));
      if (info.headers["content-encoding"] === "gzip") body = zlib.gunzipSync(body);
      return { name: f.replace(/\.json$/, ""), info, envelope: e.parseEnvelope(new Uint8Array(body)) };
    });
  r.check("fixtures of the three SDKs, each with its version", ["sentry.javascript.node", "sentry.python", "sentry.javascript.browser"].every((sdk) => fixtures.some((f) => f.info.sdk === sdk && /^\d+\.\d+\.\d+$/.test(f.info.version))));
  r.check("every one parses", fixtures.every((f) => !("error" in f.envelope)), fixtures.filter((f) => "error" in f.envelope).map((f) => f.name).join(", "));
  r.check("a gzip one among them", fixtures.some((f) => f.info.headers["content-encoding"] === "gzip"));
  r.check("signed in the query (JavaScript) and in X-Sentry-Auth (Python)", fixtures.some((f) => /sentry_key=/.test(f.info.query)) && fixtures.some((f) => e.keyFromAuthHeader(f.info.headers["x-sentry-auth"])));
  const sessions = fixtures.filter((f) => f.envelope.items?.some((i) => i.type === "session" || i.type === "sessions"));
  r.check("sessions are refused with their category", sessions.length > 0 && sessions.every((f) => e.refusedCategories(f.envelope.items).includes("session")));

  // The values a project's variables hold, as the panel would pass them.
  const projectValues = ["FixtureProjectSecret-7c1e9", "FixtureDbPass-9f3k2"];
  const NEVER = [
    "mario.rossi@example.com",
    "203.0.113.7",
    "hunter2-fixture",
    "pa55w0rd-fixture",
    "abcdef123456",
    "abc123def456",
    "abc123secret-fixture",
    "pagetoken123",
    "rpk_fixture",
    "eyJhbGciOiJIUzI1NiJ9",
    "s%3Aabcdef0123456789",
    "4242 4242 4242 4242",
    "4111 1111 1111 1111",
    "local-secret-value-xyz",
    ...projectValues,
  ];
  const events = [];
  for (const fixture of fixtures) {
    for (const item of fixture.envelope.items ?? []) {
      if (e.itemFate(item.type) !== "keep") continue;
      const raw = e.itemJson(item);
      const cleaned = s.scrubEvent(raw, { filterText: (t) => redactValues(t, projectValues) });
      events.push({ name: fixture.name, raw, cleaned, sdk: fixture.info.sdk });
      const json = JSON.stringify(cleaned);
      const left = NEVER.filter((secret) => json.includes(secret));
      r.check(`${fixture.name}: nothing secret or personal survives`, left.length === 0, left.join(", "));
      const keys = /"(cookies|vars|modules|debug_meta|ip_address|email|env)":/.exec(json);
      r.check(`${fixture.name}: no cookies, request body, frame variables, modules or debug files`, !keys && !/"request":\{[^}]*"data":/.test(json), keys?.[0] ?? "");
      r.check(`${fixture.name}: no Authorization, Cookie, X-Api-Key or X-Forwarded-For header`, !/"(authorization|cookie|x-api-key|x-forwarded-for)"/i.test(json));
      r.check(`${fixture.name}: within what is stored`, s.storedSize(cleaned) <= s.STORED_EVENT_MAX_BYTES);
      r.check(`${fixture.name}: each filtered value filtered once`, !json.includes(`${s.FILTERED}]`), json.slice(json.indexOf(`${s.FILTERED}]`) - 40, json.indexOf(`${s.FILTERED}]`) + 20));
    }
  }
  r.check("events of the three SDKs were cleaned", ["sentry.javascript.node", "sentry.python", "sentry.javascript.browser"].every((sdk) => events.some((x) => x.sdk === sdk)));
  const nodeEvent = events.find((x) => x.sdk === "sentry.javascript.node" && x.cleaned.exception && x.cleaned.request);
  r.check("what helps stays: the exception, the frames, the request's method and URL", Boolean(nodeEvent?.cleaned.exception?.values?.[0]?.stacktrace?.frames?.length && nodeEvent?.cleaned.request?.method && nodeEvent?.cleaned.request?.url));
  r.check("and the user's id and name", nodeEvent?.cleaned.user?.id === "42" && nodeEvent?.cleaned.user?.username === "mario", JSON.stringify(nodeEvent?.cleaned.user));
  r.check("a harmless tag stays, a secret one is filtered", nodeEvent?.cleaned.tags?.plan === "pro" && nodeEvent?.cleaned.tags?.api_key === s.FILTERED, JSON.stringify(nodeEvent?.cleaned.tags));
  r.check("the query string keeps what is not secret", /coupon=SPRING/.test(nodeEvent?.cleaned.request?.query_string ?? "") && !/abc123def456/.test(nodeEvent?.cleaned.request?.query_string ?? ""), nodeEvent?.cleaned.request?.query_string);
  const pyEvent = events.find((x) => x.sdk === "sentry.python");
  r.check("Python: the frames lose their variables, keep their code", pyEvent?.cleaned.exception?.values?.[0]?.stacktrace?.frames?.every((f) => !("vars" in f) && typeof f.context_line === "string"));

  // --- grouping ----------------------------------------------------------------------------------
  {
    const nodeGroup = g.groupEvent(nodeEvent.cleaned);
    r.check("the title is the type and the message", nodeGroup.title === "TypeError: Cannot read properties of undefined (reading 'items')", nodeGroup.title);
    r.check("«dove» is the app's frame nearest the error", /^checkout\(\) · /.test(nodeGroup.culprit ?? ""), nodeGroup.culprit);
    const pyGroup = g.groupEvent(pyEvent.cleaned);
    r.check("Python too", pyGroup.title === "ZeroDivisionError: division by zero" && /^checkout\(\) · /.test(pyGroup.culprit ?? ""), `${pyGroup.title} | ${pyGroup.culprit}`);
    const browserEvent = events.find((x) => x.sdk === "sentry.javascript.browser");
    const browserGroup = g.groupEvent(browserEvent.cleaned);
    r.check("the browser too", /^TypeError/.test(browserGroup.title) && /renderCart/.test(browserGroup.culprit ?? ""), `${browserGroup.title} | ${browserGroup.culprit}`);
    // The Node SDK attaches the stack of the call to a message, as a synthetic
    // exception with no type: grouped by where it was sent, titled by what it says.
    const message = events.find((x) => x.raw.level === "warning");
    const messageGroup = message ? g.groupEvent(message.cleaned) : null;
    r.check("a message is titled by what it says", messageGroup?.title === "Pagamento rifiutato per l'ordine 1234", messageGroup?.title);

    const frame = (file, fn, line, inApp) => ({ filename: file, function: fn, lineno: line, ...(inApp === undefined ? {} : { in_app: inApp }) });
    const ev = (frames, type = "TypeError", value = "x is undefined") => ({ exception: { values: [{ type, value, stacktrace: { frames } }] } });
    const a = g.groupEvent(ev([frame("/app/node_modules/express/router.js", "handle", 10), frame("/app/src/cart.js", "checkout", 42)]));
    const moved = g.groupEvent(ev([frame("/app/node_modules/express/router.js", "handle", 99), frame("/app/src/cart.js", "checkout", 45)]));
    r.check("a line that moved is the same error", a.key === moved.key);
    const otherType = g.groupEvent(ev([frame("/app/src/cart.js", "checkout", 42)], "RangeError"));
    r.check("another type is another error", otherType.key !== a.key);
    const bundleA = g.groupEvent(ev([frame("https://shop.example.com/_next/static/chunks/app/page-3f2a1b9c8d7e6f5a.js", "renderCart", 1)]));
    const bundleB = g.groupEvent(ev([frame("https://shop.example.com/_next/static/chunks/app/page-9a8b7c6d5e4f3a2b.js?v=2", "renderCart", 1)]));
    r.check("the hash of a bundle does not matter", bundleA.key === bundleB.key, `${bundleA.key} | ${bundleB.key}`);
    r.check("nor does the folder of a deploy", g.normalizeFile("/srv/data/releases/shop/V1StGXR8Z5jdHi6B9myT/src/cart.js") === "src/cart.js" && g.normalizeFile("app:///dist/index-DiwrgTda.js") === "dist/index.js");
    r.check("library frames do not group when the app has some", g.groupEvent(ev([frame("/app/node_modules/x/a.js", "f", 1), frame("/app/src/cart.js", "checkout", 42)])).key === g.groupEvent(ev([frame("/app/node_modules/y/b.js", "g", 1), frame("/app/src/cart.js", "checkout", 42)])).key);
    r.check("an SDK that says in_app is believed", g.isAppFrame({ filename: "/app/node_modules/x.js", in_app: true }) && !g.isAppFrame({ filename: "/app/src/x.js", in_app: false }));
    r.check("an anonymous function has no name in «dove»", g.groupEvent(ev([frame("/app/src/server.js", "Server.?", 3)])).culprit === "app/src/server.js");
    r.check("and without it, the path decides", g.isAppFrame({ filename: "/app/src/x.js" }) && !g.isAppFrame({ filename: "/usr/lib/python3/site-packages/x.py" }) && !g.isAppFrame({ filename: "node:internal/x" }));
    const noStack = (value) => g.groupEvent({ exception: { values: [{ type: "NotFound", value }] } });
    r.check("no stack: type and message, numbers and ids aside", noStack("Order 1234 not found").key === noStack("Order 99 not found").key && noStack("user 9ec79c33-ec99-42ab-8353-589fcb2e04dc").key === noStack("user 00000000-0000-4000-8000-000000000000").key);
    const fp = g.groupEvent({ ...ev([frame("/app/src/cart.js", "checkout", 42)]), fingerprint: ["payments", "stripe"] });
    r.check("the SDK's fingerprint wins", fp.key === "fingerprint:payments\u0000stripe");
    const fpDefault = g.groupEvent({ ...ev([frame("/app/src/cart.js", "checkout", 42)]), fingerprint: ["{{ default }}"] });
    r.check("{{ default }} alone is the default rule", fpDefault.key === g.groupEvent(ev([frame("/app/src/cart.js", "checkout", 42)])).key);
    const fpMixed = g.groupEvent({ ...ev([frame("/app/src/cart.js", "checkout", 42)]), fingerprint: ["{{default}}", "tenant-a"] });
    r.check("{{ default }} with more splits the default", fpMixed.key.startsWith("fingerprint:exception:") && fpMixed.key.endsWith("\u0000tenant-a"));
    r.check("a message template groups its messages", g.groupEvent({ logentry: { message: "User %s failed", formatted: "User 4 failed" } }).key === g.groupEvent({ logentry: { message: "User %s failed", formatted: "User 9 failed" } }).key);
  }

  // --- states and notifications --------------------------------------------------------------------
  {
    const ctx = { level: "error", environment: "production", notifyAllEnvs: false, deployedSinceResolved: false };
    r.check("a new error opens and notifies", same(rules.onEvent(null, ctx), { status: "open", notify: "new", reopened: false }));
    r.check("a warning opens and says nothing", rules.onEvent(null, { ...ctx, level: "warning" }).notify === null);
    r.check("staging says nothing by default", rules.onEvent(null, { ...ctx, environment: "staging" }).notify === null && rules.onEvent(null, { ...ctx, environment: "preview-12" }).notify === null);
    r.check("unless every environment is asked for", rules.onEvent(null, { ...ctx, environment: "staging", notifyAllEnvs: true }).notify === "new");
    const open = { status: "open", resolvedAt: null, resolveOnDeploy: false };
    r.check("an open error counts quietly", same(rules.onEvent(open, ctx), { status: "open", notify: null, reopened: false }));
    r.check("an ignored one counts and says nothing", same(rules.onEvent({ ...open, status: "ignored" }, ctx), { status: "ignored", notify: null, reopened: false }));
    const resolved = { status: "resolved", resolvedAt: 1000, resolveOnDeploy: false };
    r.check("a resolved one comes back as a regression, once", same(rules.onEvent(resolved, ctx), { status: "regressed", notify: "regressed", reopened: true }) && rules.onEvent({ ...open, status: "regressed" }, ctx).notify === null);
    r.check("resolved at the next deploy: not before that deploy", rules.onEvent({ ...resolved, resolveOnDeploy: true }, ctx).status === "resolved");
    r.check("after it, a regression", rules.onEvent({ ...resolved, resolveOnDeploy: true }, { ...ctx, deployedSinceResolved: true }).status === "regressed");
    r.check("the buttons", rules.applyTriage("resolve", "a@b.c", 5).status === "resolved" && rules.applyTriage("resolve-next-deploy", null, 5).resolveOnDeploy && rules.applyTriage("ignore", null, 5).status === "ignored" && rules.applyTriage("reopen", null, 5).resolvedAt === null);
    r.check("production, and not what the panel calls the others", rules.isProductionEnvironment("production") && rules.isProductionEnvironment("prod") && !rules.isProductionEnvironment("staging") && !rules.isProductionEnvironment("development"));
  }

  // --- limits, with a clock of its own ----------------------------------------------------------------
  {
    const T = Date.UTC(2026, 11, 2, 10);
    const perProject = new MemoryRateLimit({ ...rules.INGEST_RATE.project });
    let allowed = 0;
    for (let i = 0; i < 150; i++) if (perProject.hit("p1", T + i).allowed) allowed++;
    r.check("100 events a minute per project", allowed === 100, String(allowed));
    const refused = perProject.hit("p1", T + 30_000);
    r.check("past them, when to come back", !refused.allowed && refused.retryAfterMs === 30_000);
    r.check("a minute later, room again", perProject.hit("p1", T + MIN).allowed);
    r.check("the plan's numbers", rules.INGEST_RATE.address.max === 30 && rules.INGEST_RATE.panel.max === 600 && rules.INGEST_IN_FLIGHT_MAX === 20);
  }

  // --- a post that names no key in its headers --------------------------------------------------------
  // Counted with the keys nobody holds before its body is read; only the first
  // line decoded until the key it names has matched.
  {
    const T = Date.UTC(2026, 11, 2, 10);
    const unknown = new MemoryRateLimit({ ...rules.INGEST_RATE.unknown });
    let allowed = 0;
    for (let i = 0; i < 40; i++) {
      if (!unknown.hit("?", T + i).allowed) continue;
      allowed++;
      // Every other one named a key that matched: its turn goes back.
      if (i % 2 === 0) unknown.refund("?", T + i);
    }
    r.check("posts with no key count before their body, and those whose key matched give their turn back", allowed === 40 && unknown.wouldAllow("?", T + 40), String(allowed));
    for (let i = 0; i < 40; i++) unknown.hit("?", T + 100 + i);
    r.check("past 30 a minute of strangers, the next is refused before it is read", !unknown.hit("?", T + 200).allowed);

    const { decodeBody, decodeHead } = await load("lib", "error-body.ts");
    const dsn = "https://0123456789abcdef0123456789abcdef@panel.example.com/api/ingest/123456";
    const header = JSON.stringify({ event_id: "9ec79c33ec9942ab8353589fcb2e04dc", dsn });
    const envelope = Buffer.from(`${header}\n{"type":"event"}\n${JSON.stringify({ message: "x".repeat(200_000) })}\n`);
    const keyOf = (head) => (typeof head === "string" ? null : e.keyFromEnvelopeHeader(e.envelopeHeader(head))?.projectId ?? null);
    const MAX = e.ENVELOPE_HEAD_MAX_BYTES;
    r.check("16 KB of a body before its key is known", MAX === 16 * 1024);

    for (const [encoding, compress] of [
      ["gzip", zlib.gzipSync],
      ["deflate", zlib.deflateSync],
      ["deflate", zlib.deflateRawSync],
      ["br", zlib.brotliCompressSync],
      ["identity", (b) => b],
    ]) {
      const head = await decodeHead(compress(envelope), encoding, MAX);
      r.check(`${encoding}${compress === zlib.deflateRawSync ? " (raw)" : ""}: the start names the key`, keyOf(head) === "123456" && head.length <= MAX, typeof head === "string" ? head : String(head.length));
    }
    const whole = await decodeBody(zlib.gzipSync(envelope), "gzip", e.DECODED_MAX_BYTES);
    r.check("decoded whole once the key matched, every byte", Buffer.isBuffer(whole) && whole.equals(envelope));

    // The tail broken: decoding all of it fails, its start still reads — so
    // nothing past the first line was decoded.
    const broken = zlib.gzipSync(Buffer.concat([Buffer.from(`${header}\n`), randomBytes(300_000)]));
    broken.fill(0xff, broken.length - 400);
    r.check("a body broken past its first line: decoding all of it fails", (await decodeBody(broken, "gzip", e.DECODED_MAX_BYTES)) === "corrupt");
    r.check("but its start is read, the rest never decoded", keyOf(await decodeHead(broken, "gzip", MAX)) === "123456");

    // A first line that runs on: the decoder stops at 16 KB, however far it goes.
    const long = zlib.gzipSync(Buffer.from(`{"dsn":"${dsn}","pad":"${" ".repeat(5 * 1024 * 1024)}"}\n`));
    r.check("a bomb is too big to decode whole", (await decodeBody(long, "gzip", e.DECODED_MAX_BYTES)) === "too-big");
    const started = Date.now();
    const cut = await decodeHead(long, "gzip", MAX);
    r.check("its start stops at 16 KB, and names no key", Buffer.isBuffer(cut) && cut.length === MAX && keyOf(cut) === null, typeof cut === "string" ? cut : String(cut.length));
    r.check("quickly", Date.now() - started < 1000, `${Date.now() - started} ms`);
    r.check("what is not compressed as it says is refused", (await decodeHead(Buffer.from("not gzip at all"), "gzip", MAX)) === "corrupt");
    if (typeof zlib.zstdCompressSync === "function") {
      r.check("zstd, where this Node has it", keyOf(await decodeHead(zlib.zstdCompressSync(envelope), "zstd", MAX)) === "123456");
    }

    const ingest = readFileSync(join(repoRoot, "services", "errors", "ingest.ts"), "utf8");
    const keyless = ingest.indexOf("if (!key || !dsnId) {");
    const counted = ingest.indexOf("limits().unknown.hit(", keyless);
    const read = ingest.indexOf("readBodyCapped(", keyless);
    r.check("the ingest counts a post with no key before it reads the body", keyless > 0 && counted > keyless && counted < read);
    r.check(
      "decodes only its start until the key matched, then all of it",
      ingest.indexOf("decodeHead(", read) > read &&
        ingest.indexOf("decodeHead(", read) < ingest.indexOf("keyMatches(", read) &&
        ingest.indexOf("decodeBody(") > ingest.indexOf("keyMatches(", read)
    );
  }

  // --- what gives way ------------------------------------------------------------------------------------
  {
    const issues = [
      { id: "a", status: "open", lastSeen: 1 },
      { id: "b", status: "resolved", lastSeen: 5 },
      { id: "c", status: "ignored", lastSeen: 2 },
      { id: "d", status: "regressed", lastSeen: 0 },
    ];
    r.check("the resolved and ignored least recently seen go first", same(rules.issuesToEvict(issues, 1), ["c"]) && same(rules.issuesToEvict(issues, 5), ["c", "b"]));
    r.check("never one still to watch", !rules.issuesToEvict(issues, 10).includes("a") && !rules.issuesToEvict(issues, 10).includes("d"));
    const events = Array.from({ length: 60 }, (_, i) => ({ id: `e${String(i).padStart(2, "0")}`, receivedAt: i }));
    const trimmed = rules.eventsToTrim(events);
    r.check("an error keeps its first event and its newest 50", trimmed.length === 9 && !trimmed.includes("e00") && trimmed.includes("e01") && !trimmed.includes("e59"));
    r.check("51 is not over", rules.eventsToTrim(events.slice(0, 51)).length === 0);
    r.check("conservation is 7, 30 or 90 days", rules.retentionCutoff(100 * 86_400_000, 7) === 93 * 86_400_000 && rules.retentionCutoff(100 * 86_400_000, 12) === 70 * 86_400_000);
    const now = Date.UTC(2026, 11, 2, 10, 30);
    const bars = rules.hourBars([{ hour: rules.hourOf(now), count: 3 }, { hour: rules.hourOf(now) - 23 * HOUR, count: 2 }, { hour: rules.hourOf(now) - 24 * HOUR, count: 9 }], now);
    r.check("24 bars, oldest first, this hour last", bars.length === 24 && bars[23] === 3 && bars[0] === 2 && bars.reduce((a, b) => a + b, 0) === 5, JSON.stringify(bars));
    r.check("the plan's caps", rules.EVENTS_PER_ISSUE === 50 && rules.PROJECT_EVENT_BYTES === 50 * 1024 * 1024 && rules.ISSUES_PER_ENVIRONMENT === 500);
  }

  // --- the address the app is given ----------------------------------------------------------------------
  {
    const https = { public: "https://panel.example.com", port: 3000 };
    const http = { public: "http://192.168.1.5:3000", port: 3000 };
    r.check("auto: the public address when it is HTTPS", rules.appOrigin("auto", https, "container") === "https://panel.example.com");
    r.check("auto: otherwise the panel's own port, from the host", rules.appOrigin("auto", http, "host") === "http://127.0.0.1:3000");
    r.check("auto: and from a container, through the host's gateway", rules.appOrigin("auto", { public: null, port: 3000 }, "container") === "http://host.docker.internal:3000");
    r.check("internal and public when asked", rules.appOrigin("internal", https, "host") === "http://127.0.0.1:3000" && rules.appOrigin("public", http, "host") === "http://192.168.1.5:3000" && rules.appOrigin("public", { public: null, port: 1 }, "host") === null);
    r.check("the browser needs HTTPS, or the tunnel", rules.browserOrigin(https, false) === "https://panel.example.com" && rules.browserOrigin(http, false) === null && rules.browserOrigin(http, true) === "http://192.168.1.5:3000");
    r.check("the browser's variable by framework", rules.browserKeyFor({ next: "16" }) === "NEXT_PUBLIC_SENTRY_DSN" && rules.browserKeyFor({ vite: "7" }) === "VITE_SENTRY_DSN" && rules.browserKeyFor({ astro: "5" }) === "PUBLIC_SENTRY_DSN" && rules.browserKeyFor({ express: "5" }) === null);
    r.check("environments as the panel names them", rules.environmentName("preview", 12) === "preview-12" && rules.environmentName("staging", null) === "staging" && rules.environmentFilterOf("production", null) === null);
    const injected = rules.snippet("node", { dsn: null, injected: true, browserKey: null, tunnel: false });
    r.check("handed over, the SDK needs only init()", injected.includes("Sentry.init();") && !injected.includes("dsn:"));
    const vite = rules.snippet("browser", { dsn: "https://k@p/api/ingest/123456", injected: true, browserKey: "VITE_SENTRY_DSN", tunnel: true });
    r.check("a Vite page reads import.meta.env, with the tunnel", vite.includes("import.meta.env.VITE_SENTRY_DSN") && vite.includes('tunnel: "/_runpanel/errors"'), vite);
    const restored = rules.readErrorSettings({ ...rules.DEFAULT_ERROR_SETTINGS, enabled: true, origins: ["https://A.example", "bad"] }, e.normalizeOrigin);
    r.check("a backup's settings read back, origins cleaned", restored?.enabled === true && same(restored?.origins, ["https://a.example"]));
    r.check("and anything else is none", rules.readErrorSettings({ enabled: "yes" }, e.normalizeOrigin) === null && rules.readErrorSettings(null, e.normalizeOrigin) === null);
  }

  // --- migration 065, twice ------------------------------------------------------------------------------
  {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, SqliteDialect } = require("kysely");
    const SQLite = require("better-sqlite3");
    const sqlite = new SQLite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    await db.schema.createTable("projects").addColumn("id", "text", (c) => c.primaryKey()).execute();
    const m065 = await load("lib", "db", "migrations", "065-app-errors.ts");
    let twice = true;
    try {
      await m065.up(db);
      await m065.up(db);
    } catch (err) {
      twice = false;
      r.note(String(err));
    }
    r.check("migration 065 runs twice", twice);
    await db.insertInto("projects").values({ id: "p1" }).execute();
    await db
      .insertInto("error_sources")
      .values({ project_id: "p1", dsn_id: 123456, public_key: "k".repeat(32), created_at: "x", updated_at: "x" })
      .execute();
    const source = await db.selectFrom("error_sources").selectAll().executeTakeFirst();
    r.check("a source starts off, kept 30 days, from wherever suits", source.enabled === 0 && source.inject_env === 0 && source.retention_days === 30 && source.dsn_address === "auto" && source.origins === "[]");
    await db
      .insertInto("error_issues")
      .values({ id: "i1", project_id: "p1", environment: "production", fingerprint: "f", status: "open", level: "error", title: "t", first_seen: 1, last_seen: 1, event_count: 1 })
      .execute();
    let unique = false;
    try {
      await db
        .insertInto("error_issues")
        .values({ id: "i2", project_id: "p1", environment: "production", fingerprint: "f", status: "open", level: "error", title: "t", first_seen: 1, last_seen: 1, event_count: 1 })
        .execute();
    } catch {
      unique = true;
    }
    r.check("one row per fingerprint and environment", unique);
    await db.insertInto("error_events").values({ id: "e1", event_id: "x", issue_id: "i1", project_id: "p1", received_at: 1, occurred_at: 1, environment: "production", level: "error", payload: "{}", bytes: 2 }).execute();
    await db.insertInto("error_issue_hours").values({ issue_id: "i1", hour: 0, count: 1 }).execute();
    await db.deleteFrom("projects").where("id", "=", "p1").execute();
    const left = await Promise.all(["error_sources", "error_issues", "error_events", "error_issue_hours"].map(async (t) => Number((await db.selectFrom(t).select((eb) => eb.fn.countAll().as("n")).executeTakeFirst()).n)));
    r.check("everything goes with its project", left.every((n) => n === 0), JSON.stringify(left));
    await db.destroy();
  }

  return r.result();
}
