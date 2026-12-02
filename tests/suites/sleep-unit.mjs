import { createReporter } from "../harness.mjs";
import { loadTs } from "../ts-modules.mjs";

/**
 * Apps that sleep, without a server: when the switch can go on, when an app
 * that is on goes to sleep, what a request does to one that sleeps, how long a
 * failed wake waits, the connections read from `/proc/net/tcp`, and whether a
 * request wants a page.
 *
 * The rule worth the most is the first refusal list of `sleepDecision`: an app
 * is never put to sleep while somebody may be using it — a fresh visit, an
 * open connection, an operation or a task under way — nor while the panel
 * does not know, because the traffic reader is behind. Every branch has its
 * check here. The wake itself, over HTTP, is the `sleep` suite.
 */
export const meta = { name: "sleep-unit", needsDocker: false, drivers: [], standalone: true };

const MIN = 60_000;

export async function run({ repoRoot }) {
  const r = createReporter("sleep-unit");
  const s = await loadTs(repoRoot, "lib", "sleep.ts");

  // --- the setting -----------------------------------------------------------------------------
  r.check("no row is off, after 30 minutes", JSON.stringify(s.parseSleepSettings(null)) === JSON.stringify({ enabled: false, idleMinutes: 30 }));
  r.check("a row on is on", s.parseSleepSettings({ enabled: 1, idle_minutes: 15 }).enabled === true && s.parseSleepSettings({ enabled: 1, idle_minutes: 15 }).idleMinutes === 15);
  r.check("minutes this version does not offer are the default", s.parseSleepSettings({ enabled: 1, idle_minutes: 7 }).idleMinutes === 30);
  r.check("the choices are the six of the settings", JSON.stringify(s.SLEEP_MINUTES) === JSON.stringify([5, 15, 30, 60, 120, 240]));
  r.check("anything but 1 is off", s.parseSleepSettings({ enabled: 2, idle_minutes: 5 }).enabled === false);
  const own = { enabled: true, idleMinutes: 60 };
  r.check("a project sleeps by its own row", s.effectiveSleepSettings(own, null) === own);
  r.check("a preview sleeps by its production's minutes", JSON.stringify(s.effectiveSleepSettings({ enabled: false, idleMinutes: 30 }, { sleepMinutes: 15 })) === JSON.stringify({ enabled: true, idleMinutes: 15 }));
  r.check("a preview whose production said never does not", s.effectiveSleepSettings(own, { sleepMinutes: null }).enabled === false);
  r.check("whatever its own row says", s.effectiveSleepSettings({ enabled: true, idleMinutes: 5 }, { sleepMinutes: 9 }).enabled === false);
  r.check("a wake token is 22 to 64 safe characters", s.isWakeToken("a".repeat(22)) && s.isWakeToken("A-_9".repeat(16)) && !s.isWakeToken("a".repeat(21)) && !s.isWakeToken("a".repeat(65)));
  r.check("nothing nginx would read as syntax", !s.isWakeToken(`${"a".repeat(22)}";`) && !s.isWakeToken(`${"a".repeat(22)} x`) && !s.isWakeToken(null));
  r.check("asleep is stopped with a time", s.isAsleep({ status: "stopped", asleep_since: "2026-12-02T10:00:00.000Z" }));
  r.check("stopped by hand is not asleep", !s.isAsleep({ status: "stopped", asleep_since: null }));
  r.check("running is not asleep, whatever the column says", !s.isAsleep({ status: "running", asleep_since: "2026-12-02T10:00:00.000Z" }));
  r.check("the API's spelling is read too", s.isAsleep({ status: "stopped", asleepSince: "2026-12-02T10:00:00.000Z" }));

  // --- whether it can go on ----------------------------------------------------------------------
  const facts = { runtime: "node", hasPort: true, servedNames: 1, preview: false, trafficSupported: true, trafficReason: null, trafficEnabled: true };
  const codes = (patch) => s.sleepBlockers({ ...facts, ...patch }).map((b) => b.code).join(",");
  r.check("a node app with a name and the statistics can", codes({}) === "");
  r.check("docker and compose can too", codes({ runtime: "docker" }) === "" && codes({ runtime: "compose" }) === "");
  r.check("a static site cannot: it costs nothing", codes({ runtime: "static" }) === "static");
  r.check("the static reason says why", s.sleepBlockers({ ...facts, runtime: "static" })[0].message.includes("statico"));
  r.check("a preview cannot be set on its own", codes({ preview: true }) === "preview");
  r.check("an app without a port cannot", codes({ hasPort: false }) === "no-port");
  r.check("an app without a name cannot", codes({ servedNames: 0 }) === "no-names");
  r.check("statistics off on the server stop it", codes({ trafficEnabled: false }) === "traffic-off");
  r.check("no nginx stops it, with the probe's reason", codes({ trafficSupported: false, trafficReason: "nginx non è installato" }) === "traffic-unsupported" && s.sleepBlockers({ ...facts, trafficSupported: false, trafficReason: "nginx non è installato" })[0].message.includes("nginx non è installato"));
  r.check("without nginx the switch of the statistics is not the reason", !codes({ trafficSupported: false, trafficEnabled: false }).includes("traffic-off"));
  r.check("several reasons are all said", codes({ servedNames: 0, trafficEnabled: false }) === "no-names,traffic-off");

  // --- whether it sleeps now ---------------------------------------------------------------------
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const idle = {
    now,
    settings: { enabled: true, idleMinutes: 30 },
    status: "running",
    lockHolder: null,
    taskRunning: false,
    plannedMaintenance: false,
    servedNames: 1,
    wakeApplied: true,
    trafficEnabled: true,
    lastRequestAt: now - 45 * MIN,
    lastReadAt: now - 10_000,
    pendingBytes: 0,
    logFiles: 1,
    connections: 0,
    activity: [now - 50 * MIN, null, undefined],
  };
  const decide = (patch) => s.sleepDecision({ ...idle, ...patch });
  const reason = (patch) => {
    const verdict = decide(patch);
    return verdict.sleep ? "sleep" : verdict.reason;
  };
  r.check("45 minutes without visits, after 30: it sleeps", decide({}).sleep === true && decide({}).idleSince === now - 45 * MIN);
  r.check("off, never", reason({ settings: { enabled: false, idleMinutes: 30 } }) === "off");
  r.check("not running, never", reason({ status: "stopped" }) === "not-running" && reason({ status: "deploying" }) === "not-running" && reason({ status: "error" }) === "not-running");
  r.check("not while the lock is taken", reason({ lockHolder: "deploy" }) === "busy" && reason({ lockHolder: "wake" }) === "busy");
  r.check("not while a task runs", reason({ taskRunning: true }) === "task");
  r.check("not during a planned maintenance", reason({ plannedMaintenance: true }) === "maintenance");
  r.check("not without a name", reason({ servedNames: 0 }) === "no-names");
  r.check("not until nginx has the wake", reason({ wakeApplied: false }) === "not-applied");
  r.check("not with the statistics off", reason({ trafficEnabled: false }) === "traffic-off");
  r.check("not with no log read yet", reason({ logFiles: 0 }) === "traffic-stale" && reason({ lastReadAt: null }) === "traffic-stale");
  r.check("not with the reader 90 seconds behind", reason({ lastReadAt: now - 91_000 }) === "traffic-stale");
  r.check("but a look 90 seconds old is still fresh", reason({ lastReadAt: now - 90_000 }) === "sleep");
  r.check("not with bytes still to read", reason({ pendingBytes: 1 }) === "traffic-stale");
  r.check("not 29 minutes after a visit", reason({ lastRequestAt: now - 29 * MIN, activity: [] }) === "recent");
  r.check("and it says when it would", decide({ lastRequestAt: now - 29 * MIN, activity: [] }).sleepAt === now + MIN);
  r.check("exactly 30 minutes is enough", reason({ lastRequestAt: now - 30 * MIN, activity: [] }) === "sleep");
  r.check("a recent wake keeps it up", reason({ activity: [now - 5 * MIN] }) === "recent");
  r.check("a recent deploy or start keeps it up", reason({ lastRequestAt: null, activity: [null, now - 2 * MIN] }) === "recent");
  r.check("the freshest use counts, whatever its kind", decide({ lastRequestAt: now - 60 * MIN, activity: [now - 10 * MIN, now - 40 * MIN] }).sleepAt === now + 20 * MIN);
  r.check("nothing known about its use: not yet", reason({ lastRequestAt: null, activity: [] }) === "recent");
  r.check("not with a connection open", reason({ connections: 1 }) === "connections");
  r.check("not when connections cannot be counted", reason({ connections: null }) === "connections-unknown");
  r.check("a short setting sleeps sooner", reason({ settings: { enabled: true, idleMinutes: 5 }, lastRequestAt: now - 6 * MIN, activity: [] }) === "sleep");
  r.check("every reason has words", Object.keys(s.SLEEP_WAIT_TEXT).length === 12 && Object.values(s.SLEEP_WAIT_TEXT).every((text) => typeof text === "string" && text.length > 5));
  r.check("the freshest use, alone", s.lastActivity({ lastRequestAt: 5, activity: [3, null, 9, Number.NaN] }) === 9 && s.lastActivity({ lastRequestAt: null, activity: [] }) === null);

  // --- a request to an app that sleeps -------------------------------------------------------------
  const wake = (patch) => s.wakeDecision({ asleep: true, waking: false, nextWakeAt: null, now, ...patch });
  r.check("asleep: wake it", wake({}) === "start");
  r.check("a wake under way: wait for it", wake({ waking: true }) === "waiting");
  r.check("even when the row already says running", wake({ waking: true, asleep: false }) === "waiting");
  r.check("not asleep — by hand, crashed, deploying: the maintenance page", wake({ asleep: false }) === "not-asleep");
  r.check("after a failure, not before the backoff", wake({ nextWakeAt: now + 1 }) === "backoff");
  r.check("after the backoff, again", wake({ nextWakeAt: now }) === "start" && wake({ nextWakeAt: now - 1 }) === "start");
  r.check("backoff: 1, 5, 15, then 30 minutes", [1, 2, 3, 4, 5, 40].map((n) => s.wakeBackoffMs(n) / MIN).join(",") === "1,5,15,30,30,30");
  r.check("no failures, no wait", s.wakeBackoffMs(0) === 0 && s.wakeBackoffMs(-1) === 0 && s.wakeBackoffMs(Number.NaN) === 0);
  r.check("a dozen wakes an hour from requests", s.WAKES_PER_HOUR === 12);
  r.check("an API waits 25 seconds at most", s.WAKE_WAIT_MS === 25_000);
  r.check("a wake waits as long as the health check allows", s.wakeReadyMs({ startPeriodSec: 3, timeoutSec: 30 }) === 33_000);
  r.check("never more than two minutes", s.wakeReadyMs({ startPeriodSec: 600, timeoutSec: 900 }) === 120_000);
  r.check("never less than ten seconds", s.wakeReadyMs({ startPeriodSec: 0, timeoutSec: 5 }) === 10_000);
  r.check("the contract's defaults without one", s.wakeReadyMs(null) === 33_000);

  // --- a page or an answer ----------------------------------------------------------------------------
  r.check("a browser wants a page", s.wantsPage("GET", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"));
  r.check("the page's own check is HEAD", s.wantsPage("HEAD", "*/*") && s.wantsPage("head", null));
  r.check("an API does not", !s.wantsPage("GET", "application/json") && !s.wantsPage("GET", "*/*") && !s.wantsPage("GET", null));
  r.check("a POST turned into GET by nginx follows its Accept", !s.wantsPage("GET", "application/json, text/plain, */*"));
  r.check("back to the same path and query", s.wakeRedirectTarget("/api/orders?id=12&x=%20") === "/api/orders?id=12&x=%20");
  r.check("only a path of this site", s.wakeRedirectTarget("//evil.example/x") === null && s.wakeRedirectTarget("/\\evil.example") === null && s.wakeRedirectTarget("https://evil.example/") === null);
  r.check("nothing that breaks the header", s.wakeRedirectTarget("/a\r\nSet-Cookie: x=1") === null && s.wakeRedirectTarget("/a\u0000") === null);
  r.check("nothing at all is nothing", s.wakeRedirectTarget("") === null && s.wakeRedirectTarget(null) === null && s.wakeRedirectTarget(`/${"a".repeat(9000)}`) === null);
  r.check("bytes past ASCII are percent-encoded", s.wakeRedirectTarget("/caffè x") === "/caff%E8%20x");

  // --- /proc/net/tcp --------------------------------------------------------------------------------------
  const tcp = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 00000000:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 21345 1 0000000000000000 100 0 0 10 0",
    "   1: 0100007F:0BB9 0100007F:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 21346 1 0000000000000000 20 4 30 10 -1",
    "   2: 0100007F:D2F0 0100007F:0BB9 01 00000000:00000000 00:00000000 00000000    33        0 21347 1 0000000000000000 20 4 30 10 -1",
    "   3: 0100007F:0BB9 0100007F:D2F2 06 00000000:00000000 03:00000F43 00000000     0        0 0 3 0000000000000000",
    "   4: 0100007F:0BB8 0100007F:D300 01 00000000:00000000 00:00000000 00000000  1000        0 21350 1 0000000000000000 20 4 30 10 -1",
    "   5: 0A00000F:D9A2 5DB8D822:01BB 01 00000000:00000000 02:000AF2B6 00000000  1000        0 21351 2 0000000000000000 22 4 30 10 -1",
  ].join("\n");
  const tcp6 = [
    "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 30001 1 0000000000000000 100 0 0 10 0",
    "   1: 0000000000000000FFFF00000100007F:0BB9 0000000000000000FFFF00000100007F:D400 01 00000000:00000000 00:00000000 00000000     0        0 30002 1 0000000000000000 20 4 30 10 -1",
  ].join("\n");
  r.check("one connection on loopback is counted once, not twice", s.countUpstreamConnections(tcp, 3001) === 1);
  r.check("listening and TIME_WAIT are not connections", s.countUpstreamConnections(tcp.split("\n").filter((l) => !l.includes(" 01 ")).join("\n"), 3001) === 0);
  r.check("another port is another app", s.countUpstreamConnections(tcp, 3000) === 1 && s.countUpstreamConnections(tcp, 3002) === 0);
  r.check("tcp6 and IPv4 in it are read too", s.countUpstreamConnections(`${tcp}\n${tcp6}`, 3001) === 2);
  const elsewhere = tcp.split("\n").filter((l) => l.includes("5DB8D822")).join("\n");
  r.check("a connection to elsewhere is not one to the app", s.countUpstreamConnections(elsewhere, 3001) === 0 && s.countUpstreamConnections(elsewhere, 443) === 1);
  r.check("nothing to read, nothing open", s.countUpstreamConnections("", 3001) === 0 && s.countUpstreamConnections("garbage\n1 2 3", 3001) === 0);
  r.check("a port that is not one counts nothing", s.countUpstreamConnections(tcp, 0) === 0 && s.countUpstreamConnections(tcp, 70000) === 0);

  // --- counting the wakes -------------------------------------------------------------------------------------
  r.check("a day key in the panel's zone", s.dayKey(Date.parse("2026-12-02T23:30:00.000Z"), 60) === "2026-12-03" && s.dayKey(Date.parse("2026-12-02T23:30:00.000Z")) === "2026-12-02");
  r.check("today's count is today's", s.wakesToday({ day: "2026-12-02", count: 6 }, "2026-12-02") === 6);
  r.check("yesterday's is none today", s.wakesToday({ day: "2026-12-01", count: 6 }, "2026-12-02") === 0 && s.wakesToday({ day: null, count: null }, "2026-12-02") === 0);
  r.check("a wake adds one, a new day starts at one", s.bumpWakes({ day: "2026-12-02", count: 6 }, "2026-12-02").count === 7 && s.bumpWakes({ day: "2026-12-01", count: 6 }, "2026-12-02").count === 1);
  r.check("the time of a wake, the Italian way", s.formatWakeTime(2400) === "2,4 s" && s.formatWakeTime(12_600) === "13 s" && s.formatWakeTime(null) === null);

  return r.result();
}
