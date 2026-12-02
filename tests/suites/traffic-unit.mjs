import { createReporter } from "../harness.mjs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { loadTs } from "../ts-modules.mjs";

/**
 * Traffic from nginx's logs without nginx: what a line says and counts as,
 * the response times, the buckets across a change of the clocks, the unique
 * visitors, the reader's way through rotated and truncated files, and the
 * store — migration 058 twice, a tick written once, the days closed, the
 * purge on a clock of the suite's own.
 *
 * The part worth the most is the reader: whatever logrotate or the panel did
 * between two looks, every line is counted once. A simulation writes, rotates
 * by rename and by copytruncate, and reads, and the lines read must be the
 * lines written. The traffic over HTTP is the `traffic` suite.
 */
export const meta = { name: "traffic-unit", needsDocker: false, drivers: [], standalone: true };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function line(fields = {}) {
  return JSON.stringify({
    t: 1764681234.123,
    m: "GET",
    u: "/",
    s: 200,
    b: 512,
    ut: "0.012",
    ct: "text/html; charset=utf-8",
    mt: "",
    r: "",
    a: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
    ip: "203.0.113.7",
    ...fields,
  });
}

export async function run({ repoRoot }) {
  const r = createReporter("traffic-unit");
  const t = await loadTs(repoRoot, "lib", "traffic.ts");
  const f = await loadTs(repoRoot, "lib", "traffic-files.ts");
  const status = await loadTs(repoRoot, "lib", "status-page.ts");

  // --- one line ---------------------------------------------------------------------
  {
    const parsed = t.parseLine(line({ u: "/shop?page=2", ut: "0.010, 0.004", mt: "1", r: "https://www.google.com/search?q=scarpe" }));
    r.check("a line is read", parsed !== null && parsed.at === 1764681234123 && parsed.status === 200 && parsed.bytes === 512, JSON.stringify(parsed));
    r.check("the app's time is every upstream tried, added", parsed?.upstreamMs === 14, String(parsed?.upstreamMs));
    r.check("the maintenance header marks the panel's own page", parsed?.pageServed === true);
    r.check("an answer nginx gave by itself has no app time", t.parseLine(line({ ut: "" }))?.upstreamMs === null && t.parseLine(line({ ut: "-" }))?.upstreamMs === null);
    r.check("no maintenance header, the app's answer", t.parseLine(line())?.pageServed === false);
    const quoted = t.parseLine(String.raw`{"t":1764681234.5,"m":"GET","u":"/","s":200,"b":1,"ut":"","ct":"","mt":"","r":"","a":"evil\"agent\u0001\\x","ip":"::1"}`);
    r.check("nginx's JSON escapes are read back", quoted?.agent === 'evil"agent\u0001\\x', JSON.stringify(quoted?.agent));
    r.check("a line cut short is not one", t.parseLine(line().slice(0, 40)) === null);
    r.check("nor one without a status", t.parseLine(line({ s: undefined })) === null && t.parseLine(line({ s: "200" })) === null);
    r.check("nor one without a time", t.parseLine(line({ t: undefined })) === null);
    r.check("nor JSON that is not an object", t.parseLine("[1,2,3]") === null && t.parseLine("null") === null);
    r.check("nor a line past 32 KB", t.parseLine(line({ a: "x".repeat(33 * 1024) })) === null);
    r.check("nor an empty one", t.parseLine("") === null);

    // Invalid UTF-8 in a user agent, as nginx passes such bytes through.
    const bytes = Buffer.concat([Buffer.from(line({ a: "AB" }).replace("AB", "A")), Buffer.from("\n")]);
    const withBad = Buffer.concat([bytes.subarray(0, bytes.indexOf("A") + 1), Buffer.from([0xff, 0xfe]), bytes.subarray(bytes.indexOf("A") + 1)]);
    const { lines, consumed } = t.splitLines(new Uint8Array(withBad));
    const bad = t.parseLine(lines[0]);
    r.check("invalid UTF-8 spoils a value, not the line", lines.length === 1 && consumed === withBad.length && bad !== null && bad.agent.includes("\uFFFD"), JSON.stringify(bad?.agent));

    const chunk = new TextEncoder().encode(`${line()}\r\n${line({ u: "/a" })}\n\n${line({ u: "/half" }).slice(0, 30)}`);
    const split = t.splitLines(chunk);
    r.check("whole lines only, the half one waits", split.lines.length === 2 && split.consumed === chunk.length - 30, `${split.lines.length} ${split.consumed}/${chunk.length}`);
    r.check("a carriage return is not part of the line", t.parseLine(split.lines[0]) !== null);
  }

  // --- what a line counts as ------------------------------------------------------------
  {
    const own = new Set(["negozio.esempio.it", "www.negozio.esempio.it"]);
    for (const path of ["/.well-known/acme-challenge/abc", "/.well-known/runpanel-check", "/.well-known/runpanel-maintenance/AbCdEfGhIjKlMnOpQrStUv", "/.well-known/runpanel-wake", "/_runpanel/errors", "/_runpanel"]) {
      r.check(`${path} is not traffic`, t.classify(t.parseLine(line({ u: `${path}?x=1` })), own) === null);
    }
    r.check("the exclusions are one list later features add to", Array.isArray(t.EXCLUDED_PATHS) && t.EXCLUDED_PATHS.includes("/_runpanel/"));
    r.check("other .well-known paths are traffic", t.classify(t.parseLine(line({ u: "/.well-known/security.txt" })), own) !== null);
    r.check("a lookalike of the tunnel is traffic", t.classify(t.parseLine(line({ u: "/_runpanelx/a" })), own) !== null);

    const page = t.classify(t.parseLine(line({ u: "/ordini/1234?token=segreto", r: "https://www.google.it/url?q=x" })), own);
    r.check("a person's HTML answer is a page view", page?.pageView === true && page.bot === false);
    r.check("its page, without query and with the id hidden", page?.page === "/ordini/:id", String(page?.page));
    r.check("where it came from, by site name only", page?.from === "google.it", String(page?.from));
    r.check("moving inside the project is not arriving", t.classify(t.parseLine(line({ r: "https://www.negozio.esempio.it/x" })), own)?.from === null);
    r.check("nor is the same name", t.classify(t.parseLine(line({ r: "http://negozio.esempio.it/" })), own)?.from === null);

    const notPages = [
      ["a POST", { m: "POST" }],
      ["a 404", { s: 404 }],
      ["JSON", { ct: "application/json" }],
      ["a stylesheet served as HTML", { u: "/app.css" }],
      ["the maintenance page", { mt: "1", s: 503 }],
    ];
    for (const [label, fields] of notPages) {
      r.check(`${label} is not a page view`, t.classify(t.parseLine(line(fields)), own)?.pageView === false);
    }
    const crawler = t.classify(t.parseLine(line({ a: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })), own);
    r.check("a crawler is a bot, and views no page", crawler?.bot === true && crawler.pageView === false && crawler.page === null);

    const agents = {
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)": "bot",
      "Mozilla/5.0 zgrab/0.x": "bot",
      "Mozilla/5.0 (compatible; AhrefsBot/7.0)": "bot",
      "facebookexternalhit/1.1": "bot",
      "GPTBot/1.2": "bot",
      "": "bot",
      "-": "bot",
      "curl/8.5.0": "person",
      "python-requests/2.32.3": "person",
      "axios/1.7.2": "person",
      "Go-http-client/2.0": "person",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1": "person",
    };
    for (const [agent, kind] of Object.entries(agents)) {
      r.check(`${JSON.stringify(agent.slice(0, 40))} is a ${kind}`, t.classifyAgent(agent) === kind);
    }

    const visit = t.parseLine(line());
    r.check("a person reaching the app is a visit", t.countsAsVisit(visit, t.classify(visit, own)));
    const served = t.parseLine(line({ mt: "1" }));
    r.check("the panel's page is not a visit", !t.countsAsVisit(served, t.classify(served, own)));
    r.check("a bot is not a visit", !t.countsAsVisit(crawler && t.parseLine(line({ a: "Googlebot/2.1" })), crawler));
  }

  // --- paths -----------------------------------------------------------------------------------
  {
    const cases = {
      "/": "/",
      "": "/",
      "/blog/come-installare-node-22-su-ubuntu": "/blog/come-installare-node-22-su-ubuntu",
      "/orders/42?x=1#top": "/orders/:id",
      "/u/3f2504e0-4f89-11d3-9a0c-0305e82c3301/edit": "/u/:id/edit",
      "/obj/507f1f77bcf86cd799439011": "/obj/:id",
      "/reset/Xy7kP2mQ9vR4tZ8wL1nB5cD3": "/reset/:token",
      "/verify/a1b2c3d4e5f6g7h8": "/verify/:token",
      "/jwt/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U": "/jwt/:token",
      "/users/mario.rossi@esempio.it/profile": "/users/:email/profile",
      "/users/mario.rossi%40esempio.it": "/users/:email",
      "//wp-login.php": "/wp-login.php",
      "http://altro.example/a/b?c": "/a/b",
      "*": "/",
      "/@mario": "/@mario",
      "/ubuntu22": "/ubuntu22",
    };
    for (const [input, expected] of Object.entries(cases)) {
      r.check(`${JSON.stringify(input)} reads ${expected}`, t.normalizePath(input) === expected, t.normalizePath(input));
    }
    r.check("a path is cut at 128 characters", t.normalizePath(`/${"w".repeat(40)}/${"x".repeat(40)}/${"y".repeat(40)}/${"z".repeat(40)}`).length === 128);
    r.check("a segment past 64 characters is a token", t.normalizePath(`/x/${"z".repeat(65)}`) === "/x/:token");
    r.check("letters a to f only, 16 or more, are an id", t.normalizePath(`/x/${"a".repeat(16)}`) === "/x/:id");

    r.check("an app's link is not a referrer", t.referrerHost("android-app://com.google.android.gm/", new Set()) === null);
    r.check("nor a dash, nor nonsense", t.referrerHost("-", new Set()) === null && t.referrerHost("not a url", new Set()) === null);
    r.check("a referrer keeps no path, query or port", t.referrerHost("https://news.ycombinator.com:443/item?id=1", new Set()) === "news.ycombinator.com");
  }

  // --- counts and response times ---------------------------------------------------------------
  {
    const own = new Set();
    const counts = t.emptyCounts();
    const add = (fields) => {
      const parsed = t.parseLine(line(fields));
      t.addLine(counts, parsed, t.classify(parsed, own));
    };
    add({});
    add({ s: 301, ct: "" });
    add({ s: 404, ct: "text/html" });
    add({ s: 500, ut: "1.200" });
    add({ s: 503, mt: "1", ut: "" });
    add({ a: "Googlebot/2.1" });
    r.check("every request is counted", counts.requests === 6 && counts.bytes === 6 * 512, JSON.stringify(counts));
    r.check("each answer in its class, the panel's page in none", counts.s2xx === 2 && counts.s3xx === 1 && counts.s4xx === 1 && counts.s5xx === 1 && counts.pageServed === 1);
    r.check("page views: people's HTML only", counts.pageviews === 1);
    r.check("bots are counted apart", counts.bots === 1);
    r.check("the app's times only, the page's none", counts.latency.reduce((a, b) => a + b, 0) === 5);
    r.check("errors are server errors among the app's answers", Math.abs(t.errorRate(counts) - 1 / 5) < 1e-9);
    r.check("no answers, no error rate", t.errorRate(t.emptyCounts()) === null);
    const merged = t.mergeCounts(t.emptyCounts(), counts);
    t.mergeCounts(merged, counts);
    r.check("counts add up", merged.requests === 12 && merged.latency.reduce((a, b) => a + b, 0) === 10);

    const hist = t.emptyHistogram();
    hist[t.latencyBin(8)] += 50; // the 5–10 ms bin
    hist[t.latencyBin(400)] += 45; // 300–500
    hist[t.latencyBin(2500)] += 5; // 2000–3000
    r.check("a bin holds its upper bound", t.latencyBin(10) === 1 && t.latencyBin(10.5) === 2 && t.latencyBin(1e9) === t.LATENCY_BINS.length - 1);
    r.check("p50 falls in the fast half", t.percentile(hist, 0.5) === 10, String(t.percentile(hist, 0.5)));
    r.check("p95 is the slow tail's start", t.percentile(hist, 0.95) === 500, String(t.percentile(hist, 0.95)));
    r.check("p99 is in the slowest bin", t.percentile(hist, 0.99) > 2000 && t.percentile(hist, 0.99) <= 3000, String(t.percentile(hist, 0.99)));
    r.check("nothing measured, no percentile", t.percentile(t.emptyHistogram(), 0.5) === null);
    const open = t.emptyHistogram();
    open[open.length - 1] = 3;
    r.check("past 30 s it says 30 s", t.percentile(open, 0.5) === 30000);
    r.check("a stored histogram is read forgivingly", t.parseHistogram("nope").every((n) => n === 0) && t.parseHistogram(JSON.stringify([1, 2]))[1] === 2);
  }

  // --- buckets, and the day across the clocks changing ----------------------------------------------
  {
    r.check("five minutes and hours sit on the epoch", t.bucketStart(Date.UTC(2026, 0, 1, 10, 7, 30), t.TIER_5M) === Date.UTC(2026, 0, 1, 10, 5) && t.bucketStart(Date.UTC(2026, 0, 1, 10, 59), t.TIER_HOUR) === Date.UTC(2026, 0, 1, 10));
    r.check("a UTC day starts at midnight UTC", t.dayStart(Date.UTC(2026, 0, 1, 23, 59), 0) === Date.UTC(2026, 0, 1));
    r.check("a fixed offset moves midnight", t.dayStart(Date.UTC(2026, 0, 1, 23, 30), 60) === Date.UTC(2026, 0, 1, 23));
    const rome = (at) => status.zoneOffsetMinutes("Europe/Rome", at);
    const spring = Date.UTC(2026, 2, 28, 23); // 29 March 2026, 00:00 in Rome (CET)
    const springNext = Date.UTC(2026, 2, 29, 22); // 30 March, 00:00 (CEST): a day of 23 hours
    const springDay = [0, 0.5, 1, 1.5, 2, 6, 12, 22.9].map((h) => t.bucketStart(spring + h * HOUR, t.TIER_DAY, rome));
    r.check("the day the clocks go forward is one bucket", springDay.every((start) => start === spring), JSON.stringify(springDay.map((s) => new Date(s).toISOString())));
    r.check("and is 23 hours long", t.dayStart(springNext, rome) === springNext && springNext - spring === 23 * HOUR);
    const autumn = Date.UTC(2026, 9, 24, 22); // 25 October 2026, 00:00 in Rome (CEST)
    const autumnNext = Date.UTC(2026, 9, 25, 23); // 26 October, 00:00 (CET): 25 hours
    const autumnDay = [0, 1, 2, 2.5, 3, 12, 24.9].map((h) => t.bucketStart(autumn + h * HOUR, t.TIER_DAY, rome));
    r.check("the day the clocks go back is one bucket", autumnDay.every((start) => start === autumn), JSON.stringify(autumnDay.map((s) => new Date(s).toISOString())));
    r.check("and is 25 hours long", t.dayStart(autumnNext, rome) === autumnNext && autumnNext - autumn === 25 * HOUR);
    // A zone whose clocks jump at midnight: 00:00 never happens, the day starts at 01:00.
    const jump = Date.UTC(2026, 3, 5, 3); // the jump instant
    const jumping = (at) => (at < jump ? -180 : -120);
    const after = t.dayStart(jump + 5 * HOUR, jumping);
    r.check("where midnight never happens, the day starts at the jump", after === jump, new Date(after).toISOString());
    r.check("and the hour before belongs to the day before", t.dayStart(jump - 30 * MIN, jumping) === jump - DAY);

    const now = Date.UTC(2026, 5, 1, 12);
    const cut = t.purgeCutoffs(now);
    r.check("five minutes for 48 hours, hours for 35 days, days for 400", cut.tiers[t.TIER_5M] === now - 48 * HOUR && cut.tiers[t.TIER_HOUR] === now - 35 * DAY && cut.tiers[t.TIER_DAY] === now - 400 * DAY && cut.top === now - 35 * DAY);
  }

  // --- series and visitors in a window ------------------------------------------------------------
  {
    const at = (ts, requests, extra = {}) => ({ ts, counts: { ...t.emptyCounts(), requests, ...extra } });
    const start = Date.UTC(2026, 5, 1, 10);
    const points = t.seriesPoints([at(start + 5 * MIN, 3), at(start + 15 * MIN, 4)], { from: start, to: start + 20 * MIN, step: t.TIER_5M, since: start + 5 * MIN });
    r.check("one point a step, from the window's start", points.t.length === 5 && points.t[0] === start, JSON.stringify(points.t));
    r.check("before anything was counted, a gap", points.points[0] === null);
    r.check("after it, an empty step is a zero", points.points[2]?.requests === 0 && points.points[1]?.requests === 3 && points.points[3]?.requests === 4);
    // 23:30 and 00:30 in Rome in summer: two days for the reader, one in UTC.
    const month = t.seriesPoints([at(Date.UTC(2026, 5, 1, 21, 30), 2), at(Date.UTC(2026, 5, 1, 22, 30), 5)], { from: Date.UTC(2026, 5, 1), to: Date.UTC(2026, 5, 3), step: t.TIER_DAY, since: 0, offsetMinutes: -120 });
    const split = month.points.map((p) => p?.requests ?? 0);
    r.check("the month's days are the reader's", split.includes(2) && split.includes(5), JSON.stringify(split));

    const today = Date.UTC(2026, 5, 2);
    const yesterday = today - DAY;
    const days = [
      { day: yesterday, visitors: 100, humans: 1000 },
      { day: today, visitors: 40, humans: 400 },
    ];
    r.check("a window's visitors: the whole days, and the share of the edge day", t.visitorsInWindow(days, new Map([[yesterday, 250], [today, 400]])) === 65);
    r.check("a day with nobody adds nobody", t.visitorsInWindow([{ day: today, visitors: 0, humans: 0 }], new Map([[today, 0]])) === 0);
    r.check("a day outside the window adds nobody", t.visitorsInWindow(days, new Map([[today, 400]])) === 40);
  }

  // --- unique visitors ------------------------------------------------------------------------------
  {
    const hashOf = (i) => {
      const digest = createHash("sha256").update(`visitor-${i}`).digest();
      return [digest.readUInt32BE(0), digest.readUInt32BE(4)];
    };
    for (const n of [10_000, 100_000]) {
      const sketch = t.hllNew();
      for (let i = 0; i < n; i++) t.hllAdd(sketch, ...hashOf(i));
      const estimate = t.hllCount(sketch);
      const error = Math.abs(estimate - n) / n;
      r.check(`${n} visitors are estimated within 5%`, error < 0.05, `${estimate} (${(error * 100).toFixed(2)}%)`);
    }
    const a = t.hllNew();
    const b = t.hllNew();
    for (let i = 0; i < 5000; i++) t.hllAdd(i % 2 ? a : b, ...hashOf(i));
    for (let i = 0; i < 5000; i++) t.hllAdd(a, ...hashOf(i)); // the same people again
    const union = t.hllMerge(t.hllNew(), a);
    t.hllMerge(union, b);
    r.check("the same people again are no new visitors", Math.abs(t.hllCount(a) - 5000) / 5000 < 0.05, String(t.hllCount(a)));
    r.check("two sketches merge into their union", Math.abs(t.hllCount(union) - 5000) / 5000 < 0.05, String(t.hllCount(union)));
    r.check("an empty sketch counts nobody", t.hllCount(t.hllNew()) === 0);
    const one = t.hllNew();
    t.hllAdd(one, ...hashOf(1));
    r.check("one visitor is one", t.hllCount(one) === 1);
    const encoded = t.hllEncode(union);
    r.check("a sketch survives the store", t.hllDecode(encoded).every((value, i) => value === union[i]) && encoded.length < 6000);
    r.check("a broken one reads as empty", t.hllCount(t.hllDecode("####")) === 0 && t.hllCount(t.hllDecode(null)) === 0 && t.hllDecode("AAAA").length === t.HLL_M);
    r.check("a hash of all zeros is the longest run", (() => { const s = t.hllNew(); t.hllAdd(s, 0, 0); return s[0] === 53; })());
  }

  // --- settings, lists, the suite's stand-in ----------------------------------------------------------
  {
    r.check("no setting is off", t.parseTrafficSettings(null).enabled === false && t.parseTrafficSettings("{nope").enabled === false);
    const on = t.parseTrafficSettings(JSON.stringify({ enabled: true, copyToNginxLog: true, problem: "x" }));
    r.check("a stored setting is read", on.enabled && on.copyToNginxLog && on.problem === "x");
    r.check("only true is on", t.parseTrafficSettings(JSON.stringify({ enabled: "yes" })).enabled === false);
    r.check("a salt is read, a malformed one is none", t.parseTrafficSalt(JSON.stringify({ day: 1, salt: "a".repeat(32) }))?.day === 1 && t.parseTrafficSalt(JSON.stringify({ day: 1, salt: "short" })) === null);

    const prod = { NODE_ENV: "production", [t.TEST_TRAFFIC_DIR_ENV]: "/tmp/logs" };
    r.check("a production build ignores the stand-in", t.testTrafficDir(prod) === null);
    r.check("unless test overrides are allowed, with exactly 1", t.testTrafficDir({ ...prod, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" }) === "/tmp/logs" && t.testTrafficDir({ ...prod, RUNPANEL_ALLOW_TEST_OVERRIDES: "true" }) === null);
    r.check("a relative directory is refused", t.testTrafficDir({ [t.TEST_TRAFFIC_DIR_ENV]: "logs" }) === null);
    r.check("a Windows path is absolute too", t.testTrafficDir({ [t.TEST_TRAFFIC_DIR_ENV]: "C:\\tmp\\logs" }) === "C:\\tmp\\logs");

    const counts = new Map();
    for (let i = 0; i < 20; i++) t.bumpTop(counts, "/popolare");
    for (let i = 0; i < 1500; i++) t.bumpTop(counts, `/scan/${i}`);
    r.check("the list in memory stays bounded", counts.size <= t.TOP_MEMORY, String(counts.size));
    r.check("and keeps what is frequent", counts.get("/popolare") === 20);
    const top = t.topEntries(new Map([["/b", 2], ["/a", 2], ["/c", 5]]), 2);
    r.check("the list: most first, ties by name, cut", JSON.stringify(top) === JSON.stringify([{ value: "/c", hits: 5 }, { value: "/a", hits: 2 }]));
  }

  checkReader(r, f);
  simulateRotations(r, f, t);
  await checkStore(r, repoRoot, t);
  return r.result();
}

/** `planRead` case by case. */
function checkReader(r, f) {
  const limits = { maxRead: 100, maxBehind: 1000, keepTail: 200 };
  const st = (ino, head, offset, prevIno = null, prevOffset = 0, prevHead = null) => ({ ino, head, offset, prevIno, prevHead, prevOffset });
  const reads = (plan) => JSON.stringify(plan.reads.map((read) => [read.file, read.slot, read.from, read.to]));

  let plan = f.planRead(null, { ino: 1, size: 50, head: 1000 }, null, limits);
  r.check("the first look reads the whole file", reads(plan) === '[["current","main",0,50]]' && plan.state.ino === 1 && plan.state.head === 1000);
  plan = f.planRead(null, { ino: 1, size: 5000, head: 1000 }, null, limits);
  r.check("a file far behind is read from its tail, and the skip said", plan.reads[0].from === 4800 && plan.skipped === 4800, `${reads(plan)} ${plan.skipped}`);
  plan = f.planRead(null, null, null, limits);
  r.check("no file, nothing to read", plan.reads.length === 0 && plan.state.ino === null);

  plan = f.planRead(st(1, 1000, 30), { ino: 1, size: 80, head: 1000 }, null, limits);
  r.check("growth: the new bytes", reads(plan) === '[["current","main",30,80]]');
  plan = f.planRead(st(1, 1000, 30), { ino: 1, size: 500, head: 1000 }, null, limits);
  r.check("at most maxRead a look", reads(plan) === '[["current","main",30,130]]');
  r.check("and the lag says the rest", f.lagBytes(f.advance(plan.state, plan.reads[0], 100), { ino: 1, size: 500, head: 1000 }, null) === 370);

  plan = f.planRead(st(1, 1000, 80), { ino: 2, size: 20, head: 2000 }, { ino: 1, size: 95, head: 1000 }, limits);
  r.check("renamed: the rest of .1, then the new log", reads(plan) === '[["rotated","prev",80,95],["current","main",0,20]]' && plan.state.ino === 2 && plan.state.prevIno === 1, reads(plan));

  plan = f.planRead(st(1, 1000, 80), null, { ino: 1, size: 95, head: 1000 }, limits);
  r.check("renamed before nginx reopened: the rest of .1, and wait", reads(plan) === '[["rotated","prev",80,95]]' && plan.state.ino === null && plan.state.prevIno === 1);
  plan = f.planRead(f.advance(plan.state, plan.reads[0], 15), { ino: 2, size: 10, head: 2000 }, { ino: 1, size: 99, head: 1000 }, limits);
  r.check("then the new one from the start, .1 still followed", reads(plan) === '[["rotated","prev",95,99],["current","main",0,10]]', reads(plan));

  plan = f.planRead(st(2, 2000, 10, 1, 95), { ino: 2, size: 30, head: 2000 }, { ino: 1, size: 120, head: 1000 }, limits);
  r.check("an old worker still writing .1 is followed", reads(plan) === '[["rotated","prev",95,120],["current","main",10,30]]', reads(plan));
  r.check("and the previous file is known by its first line from then on", plan.state.prevHead === 1000);
  plan = f.planRead(st(2, 2000, 10, 1, 95, 1000), { ino: 2, size: 30, head: 2000 }, { ino: 1, size: 500, head: 3000 }, limits);
  r.check("a .1 rewritten in place with other lines is not read from the old offset", reads(plan) === '[["current","main",10,30]]', reads(plan));
  plan = f.planRead(st(2, 2000, 30, 1, 95, 1000), { ino: 2, size: 30, head: 2000 }, { ino: 8, size: 30, head: 2000 }, limits);
  r.check("nor is a copy of the followed log, before it is truncated", plan.reads.length === 0, reads(plan));

  const prev = st(2, 2000, 30, 1, 95, 1000);
  r.check("no .1: nothing to wait for", f.previousRead(prev, null));
  r.check("the previous log read to its end may go", f.previousRead(prev, { ino: 1, size: 95, head: 1000 }));
  r.check("not before", !f.previousRead(prev, { ino: 1, size: 120, head: 1000 }));
  r.check("nor the followed log renamed and not finished", !f.previousRead(prev, { ino: 2, size: 80, head: 2000 }));
  r.check("a file the reader does not follow may go", f.previousRead(prev, { ino: 5, size: 999, head: 4000 }));

  plan = f.planRead(st(1, 1000, 80), { ino: 1, size: 25, head: 3000 }, { ino: 7, size: 90, head: 1000 }, limits);
  r.check("copytruncate: the copy from where the reader was, the log from the start", reads(plan) === '[["rotated","prev",80,90],["current","main",0,25]]' && plan.state.ino === 1 && plan.state.head === 3000, reads(plan));
  plan = f.planRead(st(1, 1000, 80), { ino: 1, size: 0, head: null }, { ino: 7, size: 90, head: 1000 }, limits);
  r.check("copytruncate before the next line: the copy's rest", reads(plan) === '[["rotated","prev",80,90]]', reads(plan));
  plan = f.planRead(f.advance(plan.state, plan.reads[0], 10), { ino: 1, size: 12, head: 3000 }, { ino: 7, size: 90, head: 1000 }, limits);
  r.check("and then the log from the start", reads(plan) === '[["current","main",0,12]]', reads(plan));

  plan = f.planRead(st(1, 1000, 80), { ino: 1, size: 40, head: 1000 }, null, limits);
  r.check("shrunk in place with no copy: the log from the start", reads(plan) === '[["current","main",0,40]]');
  plan = f.planRead(st(1, 1000, 30), { ino: 1, size: 90, head: 5000 }, null, limits);
  r.check("a new file on a reused inode is read from its start, not from the old offset", reads(plan) === '[["current","main",0,90]]' && plan.state.head === 5000, reads(plan));
  plan = f.planRead(st(1, 1000, 30), { ino: 3, size: 15, head: 6000 }, null, limits);
  r.check("the file gone: the new one from the start, the loss said", reads(plan) === '[["current","main",0,15]]' && plan.lost === true);
  plan = f.planRead(st(1, 1000, 30), null, null, limits);
  r.check("both gone: nothing, and the loss said", plan.reads.length === 0 && plan.lost === true && plan.state.ino === null);
  plan = f.planRead(st(1, null, 0), { ino: 1, size: 40, head: 1234 }, null, limits);
  r.check("a file followed while empty is known by inode, and gets its head", reads(plan) === '[["current","main",0,40]]' && plan.state.head === 1234);

  r.check("a half line waits", f.consumedBytes(100, 60, limits) === 60 && f.consumedBytes(50, 0, limits) === 0);
  r.check("a full chunk with no newline is passed over", f.consumedBytes(100, 0, limits) === 100);
  r.check("the first line's time is the file's identity", f.headOf('{"t":1764681234.123,"m":"GET"') === 1764681234123 && f.headOf("garbage") === null && f.headOf('{"t":"x"}') === null);

  const now = Date.UTC(2026, 5, 1);
  r.check("rotated past 64 MB", f.shouldRotate({ ino: 1, size: f.ROTATE_BYTES, head: now }, now, true));
  r.check("or a day after its first line", f.shouldRotate({ ino: 1, size: 10, head: now - f.ROTATE_AGE_MS }, now, true) && !f.shouldRotate({ ino: 1, size: 10, head: now - 1000 }, now, true));
  r.check("never over a .1 not read to its end", !f.shouldRotate({ ino: 1, size: f.ROTATE_BYTES, head: now }, now, false));
  r.check("never an empty or missing log", !f.shouldRotate({ ino: 1, size: 0, head: null }, now, true) && !f.shouldRotate(null, now, true));
}

/**
 * A writer, a logrotate and a reader on files in memory. The writer holds
 * the inode it opened, as nginx's workers do: after a rename it keeps writing
 * to `.1` until it reopens. Every line must be read once, whatever happened.
 *
 * A rotation comes after the reader has finished the previous `.1`, as it
 * does in a panel — one look every fifteen seconds, a rotation at most every
 * hour — and as the panel's own rotation waits for. Reads are capped small,
 * so a look often stops halfway through.
 */
function simulateRotations(r, f, t) {
  const limits = { maxRead: 2000, maxBehind: 1_000_000, keepTail: 1000 };
  for (const mode of ["rename", "copytruncate", "mixed"]) {
    let nextIno = 1;
    const inodes = new Map();
    const names = { current: null, rotated: null };
    const create = () => {
      const ino = nextIno++;
      inodes.set(ino, []);
      return ino;
    };
    names.current = create();
    let writing = names.current;
    let written = 0;
    const seen = new Map();
    let state = null;
    let clock = 1_764_000_000_000;
    let rng = 7;
    const random = () => ((rng = (rng * 1103515245 + 12345) % 2147483648) / 2147483648);

    const statOf = (ino) => {
      if (ino === null) return null;
      const bytes = Buffer.from(inodes.get(ino).join(""));
      return { ino, size: bytes.length, head: f.headOf(bytes.subarray(0, 32).toString()) };
    };
    const write = () => {
      clock += 1000;
      inodes.get(writing).push(`${line({ t: clock / 1000, u: `/n/${written}` })}\n`);
      written++;
    };
    const read = () => {
      const plan = f.planRead(state, statOf(names.current), statOf(names.rotated), limits);
      let next = plan.state;
      for (const step of plan.reads) {
        const ino = step.file === "current" ? names.current : names.rotated;
        const chunk = new Uint8Array(Buffer.from(inodes.get(ino).join("")).subarray(step.from, step.to));
        const { lines, consumed } = t.splitLines(chunk);
        for (const text of lines) {
          const parsed = t.parseLine(text);
          if (parsed) seen.set(parsed.uri, (seen.get(parsed.uri) ?? 0) + 1);
        }
        next = f.advance(next, step, f.consumedBytes(chunk.length, consumed, limits));
      }
      state = next;
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) {
        const before = JSON.stringify(state);
        read();
        if (JSON.stringify(state) === before) return;
      }
    };

    for (let round = 0; round < 400; round++) {
      const writes = Math.floor(random() * 12);
      for (let i = 0; i < writes; i++) write();
      // A line written in two pieces: the reader may look in between.
      if (random() < 0.2) {
        clock += 1000;
        const whole = `${line({ t: clock / 1000, u: `/n/${written}` })}\n`;
        inodes.get(writing).push(whole.slice(0, 25));
        read();
        inodes.get(writing).push(whole.slice(25));
        written++;
      }
      const rotate = random() < 0.08 ? (mode === "mixed" ? (random() < 0.5 ? "rename" : "copytruncate") : mode) : null;
      if (rotate) drain();
      if (rotate === "rename") {
        // Renamed; the writer keeps the old inode until it reopens, a while later.
        names.rotated = names.current;
        names.current = null;
        for (let i = 0; i < 3; i++) write();
        read();
        for (let i = 0; i < 2; i++) write();
        names.current = create();
        writing = names.current;
      } else if (rotate === "copytruncate") {
        // logrotate copies into a new file; a copy written over the old `.1` keeps its inode.
        const copy = names.rotated !== null && random() < 0.5 ? names.rotated : create();
        inodes.set(copy, [...inodes.get(names.current)]);
        names.rotated = copy;
        // The reader may look between the copy and the truncate.
        if (random() < 0.3) read();
        inodes.set(names.current, []);
      }
      if (random() < 0.7) read();
    }
    for (let i = 0; i < 20; i++) read();

    const twice = [...seen.values()].filter((n) => n > 1).length;
    r.check(`${mode}: every line written is read`, seen.size === written, `${seen.size} of ${written}`);
    r.check(`${mode}: none is read twice`, twice === 0, `${twice} twice`);
  }
}

/** The store, on an in-memory SQLite with the migrations: what a tick writes, closes and purges. */
async function checkStore(r, repoRoot, t) {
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
  const m001 = await loadTs(repoRoot, "lib", "db", "migrations", "001-initial.ts");
  const m058 = await loadTs(repoRoot, "lib", "db", "migrations", "058-traffic.ts");
  // The store skips the projects in the trash (migration 072).
  const m072 = await loadTs(repoRoot, "lib", "db", "migrations", "072-trash.ts");
  const store = await loadTs(repoRoot, "services", "traffic", "store.ts");
  try {
    await m001.up(db);
    await m058.up(db);
    await m072.up(db);
    let again = true;
    try {
      await m058.up(db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 058 runs twice over the same store", again);

    const now = Date.UTC(2026, 5, 10, 12);
    const iso = new Date(now).toISOString();
    const project = (id) =>
      db
        .insertInto("projects")
        .values({ id, name: id, slug: id, source_type: "github", source_branch: "main", runtime_type: "docker", builder_config: "{}", status: "running", auto_deploy: 0, webhook_secret: "s", created_at: iso, updated_at: iso })
        .execute();
    await project("p1");
    await project("p2");

    const counts = (requests, extra = {}) => ({ ...t.emptyCounts(), requests, ...extra });
    const hour = t.bucketStart(now, t.TIER_HOUR);
    const tick = (overrides = {}) => ({
      now,
      samples: [{ projectId: "p1", hostname: "", tier: t.TIER_HOUR, ts: hour, counts: counts(3, { s2xx: 3, latency: (() => { const h = t.emptyHistogram(); h[2] = 3; return h; })() }) }],
      tops: [{ projectId: "p1", day: t.dayStart(now), kind: "path", entries: [{ value: "/", hits: 3 }] }],
      sketches: [],
      lastRequests: new Map([["p1", now - 5000]]),
      files: [{ hostname: "a.esempio.it", projectId: "p1", state: { ino: 9, head: now - DAY, offset: 120, prevIno: 4, prevHead: now - 2 * DAY, prevOffset: 77 }, readAt: now, lagBytes: 0, lastError: null }],
      ...overrides,
    });
    await store.writeTick(db, tick());
    await store.writeTick(db, tick({ lastRequests: new Map([["p1", now - 60_000]]) }));
    const rows = await store.loadSamples(db, "p1", t.TIER_HOUR, 0);
    r.check("two ticks add up in one bucket", rows.length === 1 && rows[0].counts.requests === 6 && rows[0].counts.s2xx === 6 && rows[0].counts.latency[2] === 6, JSON.stringify(rows.map((row) => row.counts)));
    r.check("the last visit only moves forward", (await store.lastRequestAt(db, "p1")) === now - 5000);
    const files = await store.loadFiles(db);
    r.check(
      "where the reader is, kept",
      files.length === 1 && files[0].state.offset === 120 && files[0].state.ino === 9 && files[0].state.head === now - DAY && files[0].state.prevIno === 4 && files[0].state.prevHead === now - 2 * DAY && files[0].state.prevOffset === 77,
      JSON.stringify(files[0]?.state)
    );
    const tops = await store.loadTops(db, "p1", 0, "path", 10);
    r.check("a day's list is replaced, not added to", tops.length === 1 && tops[0].hits === 3, JSON.stringify(tops));

    await db.deleteFrom("projects").where("id", "=", "p2").execute();
    let survived = true;
    try {
      await store.writeTick(db, tick({ samples: [{ projectId: "p2", hostname: "", tier: t.TIER_HOUR, ts: hour, counts: counts(1) }], tops: [], lastRequests: new Map(), files: [] }));
    } catch {
      survived = false;
    }
    r.check("a project deleted meanwhile is left out, the tick still written", survived);

    // Visitors: an open day's sketch becomes the day's number when it closes.
    const today = t.dayStart(now);
    const yesterday = today - DAY;
    const sketch = t.hllNew();
    for (let i = 0; i < 300; i++) {
      const digest = createHash("sha256").update(`v${i}`).digest();
      t.hllAdd(sketch, digest.readUInt32BE(0), digest.readUInt32BE(4));
    }
    await store.writeTick(db, tick({
      samples: [{ projectId: "p1", hostname: "", tier: t.TIER_DAY, ts: yesterday, counts: counts(900) }],
      tops: [],
      sketches: [{ projectId: "p1", hostname: "", day: yesterday, registers: sketch }, { projectId: "p1", hostname: "", day: today, registers: sketch }],
      lastRequests: new Map(),
      files: [],
    }));
    const closed = await store.closeDays(db, today);
    const dayRow = (await store.loadSamples(db, "p1", t.TIER_DAY, 0)).find((row) => row.ts === yesterday);
    r.check("a day over becomes its number of visitors", closed.length === 1 && Math.abs(dayRow.visitors - 300) <= 15, `${closed.length} ${dayRow?.visitors}`);
    r.check("its sketch goes, today's stays", (await store.loadSketches(db, "p1", 0)).map((s) => s.day).join() === String(today));
    const few = t.hllNew();
    t.hllAdd(few, 1, 1);
    await store.writeTick(db, tick({ samples: [], tops: [], sketches: [{ projectId: "p1", hostname: "", day: yesterday, registers: few }], lastRequests: new Map(), files: [] }));
    await store.closeDays(db, today);
    const kept = (await store.loadSamples(db, "p1", t.TIER_DAY, 0)).find((row) => row.ts === yesterday);
    r.check("a few late lines do not replace the day's count", kept.visitors === dayRow.visitors, String(kept.visitors));

    // The purge, on the suite's clock.
    const old = [
      { tier: t.TIER_5M, ts: now - 49 * HOUR, keep: false },
      { tier: t.TIER_5M, ts: now - 47 * HOUR, keep: true },
      { tier: t.TIER_HOUR, ts: now - 36 * DAY, keep: false },
      { tier: t.TIER_HOUR, ts: now - 34 * DAY, keep: true },
      { tier: t.TIER_DAY, ts: now - 401 * DAY, keep: false },
      { tier: t.TIER_DAY, ts: now - 399 * DAY, keep: true },
    ];
    await store.writeTick(db, tick({ samples: old.map((o) => ({ projectId: "p1", hostname: "x.esempio.it", tier: o.tier, ts: o.ts, counts: counts(1) })), tops: [{ projectId: "p1", day: now - 36 * DAY, kind: "referrer", entries: [{ value: "old.it", hits: 1 }] }], lastRequests: new Map(), files: [] }));
    await store.purgeTraffic(db, now);
    const left = await db.selectFrom("traffic_samples").select(["tier", "ts"]).where("hostname", "=", "x.esempio.it").execute();
    const leftKeys = new Set(left.map((row) => `${row.tier}:${Number(row.ts)}`));
    r.check("the purge keeps each tier within its time", old.every((o) => leftKeys.has(`${o.tier}:${o.ts}`) === o.keep), JSON.stringify([...leftKeys]));
    r.check("and the old lists go", (await store.loadTops(db, "p1", 0, "referrer", 10)).length === 0);
    r.check("the Domains page reads a name's day", (await store.requestsByHost(db, now - DAY)).size === 0 && (await store.requestsByHost(db, now - 40 * DAY)).get("x.esempio.it") === 1);

    await db.deleteFrom("projects").where("id", "=", "p1").execute();
    const leftovers = await Promise.all(["traffic_samples", "traffic_top", "traffic_files", "traffic_sketches", "project_traffic"].map((table) => db.selectFrom(table).selectAll().execute()));
    r.check("a deleted project takes its traffic with it", leftovers.every((rowsLeft) => rowsLeft.length === 0), leftovers.map((x) => x.length).join());
  } finally {
    await db.destroy();
  }
}
