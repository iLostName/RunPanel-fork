import { createReporter } from "../harness.mjs";
import { loadTs } from "../ts-modules.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The weekly summary without a server (`lib/weekly-summary.ts`): when one is
 * due in the panel's zone, what a panel that was off does to it — sent within
 * 12 hours, skipped beyond — and that a week never gets two; the week's
 * numbers from the rows each source keeps; the message itself, written with
 * the catalogue's own escaping: sections that are absent without data, a
 * quiet week in one line, the worst first, the cut under 2,500 characters,
 * its colour, names with `<` and `&`, a disk projection only while it grows.
 * Then migration 063, twice over one store, and the claims of the timer on
 * that store (`services/notify/weekly-claim.ts`): two ticks at once send one,
 * a week of ticks sends one a week, a panel off for two hours still sends and
 * one off for two days does not.
 */
export const meta = { name: "weekly-summary-unit", needsDocker: false, drivers: [], standalone: true };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;

export async function run({ repoRoot }) {
  const r = createReporter("weekly-summary-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const w = await load("lib", "weekly-summary.ts");
  const cron = await load("lib", "cron.ts");
  const messages = await load("services", "notify", "messages.ts");
  const format = await load("lib", "notify-format.ts");
  const uptime = await load("lib", "uptime-math.ts");

  // --- the schedule ---------------------------------------------------------------------------
  r.check("Monday at nine is a cron line", w.weeklyCron({ weekday: 1, hour: 9, minute: 0 }) === "0 9 * * 1");
  r.check("and reads back", JSON.stringify(w.parseWeeklyCron("0 9 * * 1")) === JSON.stringify({ weekday: 1, hour: 9, minute: 0 }));
  r.check("Sunday at 23:45 too", JSON.stringify(w.parseWeeklyCron(w.weeklyCron({ weekday: 0, hour: 23, minute: 45 }))) === '{"weekday":0,"hour":23,"minute":45}');
  r.check(
    "anything that is not one day a week is no schedule",
    ["0 9 * * 7", "0 9 1 * 1", "0 9 * * 1-5", "61 9 * * 1", "0 24 * * 1", "", "@weekly"].every((line) => w.parseWeeklyCron(line) === null) &&
      w.parseWeeklyCron(null) === null
  );
  r.check(
    "a schedule is three whole numbers in range",
    w.isWeeklySchedule({ weekday: 6, hour: 23, minute: 59 }) &&
      !w.isWeeklySchedule({ weekday: 7, hour: 9, minute: 0 }) &&
      !w.isWeeklySchedule({ weekday: 1, hour: 9.5, minute: 0 }) &&
      !w.isWeeklySchedule({ weekday: "1", hour: 9, minute: 0 }) &&
      !w.isWeeklySchedule(null)
  );
  r.check("off by default it proposes Monday at nine", JSON.stringify(w.WEEKLY_DEFAULT) === '{"weekday":1,"hour":9,"minute":0}');

  // --- when it is due, in the panel's zone --------------------------------------------------------
  const ROME = "Europe/Rome";
  const nextIn = (schedule, zone) => {
    const parsed = cron.parseCron(w.weeklyCron(schedule));
    return (from) => cron.nextAfter(parsed.spec, new Date(from), zone)?.getTime() ?? null;
  };
  const monday9 = nextIn({ weekday: 1, hour: 9, minute: 0 }, ROME);
  const WED = Date.UTC(2026, 11, 2, 12, 0); // Wednesday 2 December 2026
  const MON = Date.UTC(2026, 11, 7, 8, 0); // Monday 7 December, 09:00 in Rome
  r.check("Monday at nine in Rome is 08:00 UTC in winter", w.nextWeeklyAt(WED, null, monday9) === MON, new Date(w.nextWeeklyAt(WED, null, monday9)).toISOString());
  const SUMMER = w.nextWeeklyAt(Date.UTC(2026, 6, 15, 12, 0), null, monday9);
  r.check("and 07:00 UTC in summer", SUMMER === Date.UTC(2026, 6, 20, 7, 0), new Date(SUMMER).toISOString());

  // Moving the hour right after Monday's summary waits for next week.
  const later = nextIn({ weekday: 1, hour: 11, minute: 0 }, ROME);
  r.check(
    "a later hour the same Monday, after the summary went, is next week's",
    w.nextWeeklyAt(MON + HOUR, MON, later) === MON + 7 * DAY + 2 * HOUR,
    new Date(w.nextWeeklyAt(MON + HOUR, MON, later)).toISOString()
  );
  r.check("without a summary sent, it is the same day's", w.nextWeeklyAt(MON + HOUR, null, later) === MON + 2 * HOUR);
  const friday = nextIn({ weekday: 5, hour: 9, minute: 0 }, ROME);
  r.check(
    "nor a Friday four days after it",
    w.nextWeeklyAt(MON + HOUR, MON, friday) === MON + 11 * DAY,
    new Date(w.nextWeeklyAt(MON + HOUR, MON, friday)).toISOString()
  );

  // --- what a tick does --------------------------------------------------------------------------
  const step = (dueAt, lastSentAt, now, next = monday9) => w.planWeeklyTick({ dueAt, lastSentAt }, now, next);
  r.check("never planned: planned, not sent", step(null, null, WED).kind === "plan" && step(null, null, WED).next === MON);
  r.check("not due: it waits", step(MON, null, MON - MIN).kind === "wait");
  {
    const due = step(MON, null, MON + 30_000);
    r.check("due: sent, and the next one is a week later", due.kind === "send" && due.next === MON + 7 * DAY, JSON.stringify(due));
  }
  {
    const back = step(MON, null, MON + 2 * HOUR);
    r.check("a panel off for 2 hours at the time sends it when it is back", back.kind === "send" && back.lateMs === 2 * HOUR && back.next === MON + 7 * DAY);
  }
  r.check("12 hours late is still sent", step(MON, null, MON + 12 * HOUR).kind === "send");
  {
    const gone = step(MON, null, MON + 2 * DAY);
    r.check("2 days late is skipped, to next week's", gone.kind === "skip" && gone.next === MON + 7 * DAY, JSON.stringify(gone));
  }
  {
    // Planned for Monday at nine UTC, read now on Rome's clock: re-planned, not sent at the old zone's nine.
    const utcNine = nextIn({ weekday: 1, hour: 9, minute: 0 }, "UTC")(WED);
    const moved = step(utcNine, null, utcNine + MIN);
    r.check("a summary planned on another zone is planned again, not sent", moved.kind === "plan" && moved.next === MON + 7 * DAY, JSON.stringify(moved));
  }
  {
    // 02:30 on the night the clocks go forward does not exist in Rome: the plan is the jump, and it round-trips.
    const spring = nextIn({ weekday: 0, hour: 2, minute: 30 }, ROME);
    const due = spring(Date.UTC(2027, 2, 27, 12, 0));
    r.check("the night the clocks go forward, 02:30 is the jump", due === Date.UTC(2027, 2, 28, 1, 0), new Date(due).toISOString());
    r.check("and is still due, not planned again", step(due, null, due + MIN, spring).kind === "send");
    const autumn = spring(Date.UTC(2026, 9, 24, 12, 0));
    r.check("the night they go back, the first 02:30", autumn === Date.UTC(2026, 9, 25, 0, 30), new Date(autumn).toISOString());
    r.check("sent once that night", step(autumn, null, autumn + MIN, spring).kind === "send");
  }
  {
    // A tick every five minutes for three weeks: one summary a week, never two.
    let dueAt = null;
    let lastSentAt = null;
    const sent = [];
    for (let now = WED; now < WED + 21 * DAY; now += 5 * MIN) {
      const s = step(dueAt, lastSentAt, now);
      if (s.kind === "plan" || s.kind === "skip") dueAt = s.next;
      if (s.kind === "send") {
        sent.push(now);
        lastSentAt = now;
        dueAt = s.next;
      }
    }
    r.check(
      "a tick every five minutes for three weeks sends three, a week apart",
      sent.length === 3 && sent[0] === MON && sent[1] - sent[0] === 7 * DAY && sent[2] - sent[1] === 7 * DAY,
      sent.map((at) => new Date(at).toISOString()).join(", ")
    );
  }

  // --- the week's numbers ---------------------------------------------------------------------------
  {
    const t = w.tallyDeploys([
      { status: "running", project: "web" },
      { status: "superseded", project: "web" },
      { status: "failed", project: "shop" },
      { status: "failed", project: "api" },
      { status: "failed", project: "api" },
      { status: "waiting", project: "web" },
      { status: "skipped", project: "web" },
      { status: "skipped", project: "api" },
      { status: "building", project: "shop" },
      { status: "something-new", project: "x" },
    ]);
    r.check("deploys that ran: running and superseded worked, failed did not", t.ok === 2 && t.failed === 3);
    r.check("waiting and skipped rows are not deploys, only counted", t.waiting === 1 && t.skipped === 2);
    r.check("one still building is neither", t.running === 1);
    r.check("the failed projects, the most failures first", JSON.stringify(t.failedProjects) === '["api","shop"]', JSON.stringify(t.failedProjects));
  }
  {
    const b = w.tallyBackups([
      { status: "success", policy: "Notte", bytes: 2 * GIB },
      { status: "success", policy: "Notte", bytes: GIB },
      { status: "partial", policy: "Volumi", bytes: GIB / 2 },
      { status: "failed", policy: "Remoto", bytes: 5 * GIB },
      { status: "failed", policy: null, bytes: null },
      { status: "running", policy: "Notte", bytes: null },
    ]);
    r.check("backups by outcome", b.ok === 2 && b.partial === 1 && b.failed === 2);
    r.check("the bytes of the archives that exist", b.bytes === 3.5 * GIB, String(b.bytes));
    r.check("the plans that failed, «manuale» for one by hand", JSON.stringify(b.failedPolicies) === '["manuale","Remoto"]', JSON.stringify(b.failedPolicies));
  }
  {
    const from = MON;
    const to = MON + 7 * DAY;
    const o = w.outagesIn(
      [
        { startedAt: from - HOUR, endedAt: from + 30 * MIN },
        { startedAt: from + DAY, endedAt: from + DAY + 48 * MIN },
        { startedAt: to - 10 * MIN, endedAt: null },
        { startedAt: from - 2 * DAY, endedAt: from - DAY },
      ],
      from,
      to
    );
    r.check("outages cut to the week, an open one up to now", o.outages === 3 && o.downMs === (30 + 48 + 10) * MIN, JSON.stringify(o));
  }
  {
    const row = (event, level, title, repeats = 0) => ({ event, level, title, repeats });
    r.check("the server's CPU", w.alarmKind(row("metrics.high", "warn", "CPU del server al 95%")) === "cpu");
    r.check("a project's memory", w.alarmKind(row("metrics.high", "warn", "shop: memoria al 93%")) === "memory");
    r.check("a project named like the other is read by the end", w.alarmKind(row("metrics.high", "warn", "cpu-burner: memoria al 91%")) === "memory");
    r.check("an all-clear is no alarm", w.alarmKind(row("metrics.high", "ok", "CPU del server tornata normale")) === null);
    r.check("an app that does not answer is Disponibilità's, not an alarm", w.alarmKind(row("uptime.down", "danger", "L'app non risponde — shop")) === null);
    r.check("a scheduled restart that worked is no alarm, one that failed is", w.alarmKind(row("restart.scheduled", "info", "x")) === null && w.alarmKind(row("restart.scheduled", "danger", "x")) === "restart");
    const counted = w.countAlarms([
      row("metrics.high", "warn", "CPU del server al 95%"),
      row("metrics.high", "warn", "web: CPU al 91%", 1),
      row("project.crashed", "danger", "Progetto fermo"),
      row("disk.low", "ok", "Spazio su disco rientrato"),
    ]);
    r.check("alarms by kind, repeats included, the most first", JSON.stringify(counted) === '[{"kind":"cpu","count":3},{"kind":"crash","count":1}]', JSON.stringify(counted));
    const crons = w.countCronOutages([
      row("heartbeat.down", "danger", "Cron fermo — backup notte"),
      row("heartbeat.down", "danger", "Cron fermo — backup notte"),
      row("heartbeat.down", "danger", "Attività non partita — pulizia"),
      row("heartbeat.down", "ok", "Di nuovo regolare — backup notte"),
      row("metrics.high", "danger", "Cron fermo — non un cron"),
    ]);
    r.check("crons gone quiet, by name, the most first", JSON.stringify(crons) === '[{"name":"backup notte","count":2},{"name":"pulizia","count":1}]', JSON.stringify(crons));
    r.check("a name with a dash of its own keeps it", w.cronOutageName("Cron fermo — sync — eu") === "sync — eu");
  }
  {
    const avg = uptime.weightedAverage(
      [
        { n: 15, up: 1, latency: 20 },
        { n: 1, up: 0, latency: null },
        { n: 4, up: null, latency: null },
      ],
      "up"
    );
    r.check("uptime is weighted by the checks each row stands for", avg.n === 16 && Math.abs(avg.value - 15 / 16) < 1e-12, JSON.stringify(avg));
    r.check("no checks, no share", uptime.weightedAverage([], "up").value === null);
  }

  // --- numbers and dates, the Italian way --------------------------------------------------------------
  r.check("thousands are grouped, four digits too", w.itInteger(120000) === "120.000" && w.itInteger(1234) === "1.234" && w.itInteger(999) === "999");
  r.check(
    "bytes in steps of 1024 with a comma",
    w.itBytes(3.2 * GIB) === "3,2 GB" && w.itBytes(41 * GIB) === "41 GB" && w.itBytes(512 * 1024 ** 2) === "512 MB" && w.itBytes(0) === "0 B" && w.itBytes(9.97 * GIB) === "10 GB",
    [w.itBytes(3.2 * GIB), w.itBytes(9.97 * GIB)].join(" ")
  );
  r.check(
    "percentages truncated, never rounded up to 100",
    w.itPercent(0.992) === "99,2%" && w.itPercent(0.9998) === "99,98%" && w.itPercent(1 - 1 / 10080) === "99,99%" && w.itPercent(1) === "100%" && w.itPercent(0.5) === "50%",
    [w.itPercent(0.992), w.itPercent(1 - 1 / 10080)].join(" ")
  );
  r.check("a change against the week before", w.itChange(108, 100) === "+8%" && w.itChange(88, 100) === "-12%" && w.itChange(100, 100) === null && w.itChange(5, 0) === null && w.itChange(5, null) === null);
  r.check("durations in two units", w.itDuration(48 * MIN) === "48 min" && w.itDuration(72 * MIN) === "1 h 12 min" && w.itDuration(51 * HOUR) === "2 g 3 h");
  r.check("the week across two months", w.weekRange(Date.UTC(2026, 10, 24, 8), Date.UTC(2026, 11, 1, 8), ROME) === "24 nov – 1 dic", w.weekRange(Date.UTC(2026, 10, 24, 8), Date.UTC(2026, 11, 1, 8), ROME));
  r.check("and inside one", w.weekRange(Date.UTC(2026, 11, 1, 8), Date.UTC(2026, 11, 8, 8), ROME) === "1 – 8 dic");
  r.check("the next one in words, on the panel's clock", w.sendWords(Date.UTC(2026, 11, 8, 8, 0), ROME) === "martedì 8 dicembre alle 09:00", w.sendWords(Date.UTC(2026, 11, 8, 8, 0), ROME));
  r.check("a zone that does not exist reads as UTC", w.sendWords(Date.UTC(2026, 11, 8, 8, 0), "Mars/Base") === "martedì 8 dicembre alle 08:00");

  // --- the message ---------------------------------------------------------------------------------------
  const MARKUP = {
    text: messages.escapeHtml,
    bold: messages.bold,
    concat: (pieces) => pieces.reduce((all, piece) => messages.html`${all}${piece}`, messages.html``),
  };
  const FROM = Date.UTC(2026, 10, 24, 8);
  const TO = Date.UTC(2026, 11, 1, 8);
  const empty = () => ({
    from: new Date(FROM).toISOString(),
    to: new Date(TO).toISOString(),
    deploys: { ok: 0, failed: 0, failedProjects: [], running: 0, waiting: 0, skipped: 0 },
    uptime: [],
    backups: { ok: 0, partial: 0, failed: 0, bytes: 0, failedPolicies: [] },
    disk: null,
    alarms: [],
    cron: [],
    traffic: null,
    security: null,
  });
  const say = (facts, options = {}) => w.weeklyMessage(facts, MARKUP, { timeZone: ROME, ...options });

  {
    const m = say(empty());
    r.check("the title says which week", m.title === "Riepilogo della settimana · 24 nov – 1 dic", m.title);
    r.check("a week with nothing in it is one quiet line", m.quiet && m.level === "ok" && m.body === "<b>Settimana tranquilla</b>: niente da segnalare.", m.body);
  }
  {
    const facts = empty();
    facts.deploys.ok = 14;
    facts.uptime = [{ name: "shop", ratio: 1, checks: 10080, outages: 0, downMs: 0 }];
    facts.backups = { ok: 7, partial: 0, failed: 0, bytes: 3.2 * GIB, failedPolicies: [] };
    facts.traffic = { requests: 120000, previousRequests: 111000, visitors: 3400, top: null };
    facts.disk = { usedBytes: 41 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: -GIB, spanMs: 7 * DAY };
    facts.deploys.skipped = 4;
    const m = say(facts);
    r.check(
      "a quiet week is one line, and the traffic's under it",
      m.quiet &&
        m.body === "<b>Settimana tranquilla</b>: nessun deploy fallito, nessuna interruzione, backup tutti riusciti.\n<b>Traffico</b>: 120.000 richieste (+8%), 3.400 visitatori",
      m.body
    );
    r.check("and green", m.level === "ok");
    facts.traffic = null;
    r.check("without traffic, the one line alone", say(facts).body === "<b>Settimana tranquilla</b>: nessun deploy fallito, nessuna interruzione, backup tutti riusciti.", say(facts).body);
  }

  const busy = () => {
    const facts = empty();
    facts.deploys = { ok: 12, failed: 2, failedProjects: ["api", "shop"], running: 0, waiting: 1, skipped: 3 };
    facts.uptime = [
      { name: "web", ratio: 1, checks: 10080, outages: 0, downMs: 0 },
      { name: "shop", ratio: 0.992, checks: 10080, outages: 1, downMs: 48 * MIN },
      { name: "api", ratio: 0.9995, checks: 10080, outages: 1, downMs: 5 * MIN },
    ];
    facts.backups = { ok: 7, partial: 1, failed: 0, bytes: 3.2 * GIB, failedPolicies: [] };
    facts.disk = { usedBytes: 41 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: 2.3 * GIB, spanMs: 7 * DAY };
    facts.alarms = [{ kind: "cpu", count: 2 }, { kind: "crash", count: 1 }];
    facts.cron = [{ name: "backup notte", count: 1 }];
    facts.traffic = { requests: 120000, previousRequests: 111111, visitors: 3400, top: "shop" };
    facts.security = { toFix: 2 };
    return facts;
  };
  {
    const m = say(busy());
    const lines = m.body.split("\n");
    r.check("one line per section, in order", lines.map((line) => /^<b>([^<]+)<\/b>/.exec(line)?.[1]).join(",") === "Deploy,Disponibilità,Backup,Disco,Allarmi,Cron,Traffico,Sicurezza", m.body);
    r.check("deploys, with the failed ones by project", lines[0] === "<b>Deploy</b>: 14, 2 falliti (api, shop)", lines[0]);
    r.check("skipped pushes are not deploys and are not said", !m.body.includes("saltat") && !m.body.includes("17"));
    r.check(
      "uptime: the worst first, with its outage",
      lines[1] === "<b>Disponibilità</b>: tutte al 100% tranne shop 99,2% (1 interruzione, 48 min), api 99,95% (1 interruzione, 5 min)",
      lines[1]
    );
    r.check("backups, with what they weigh", lines[2] === "<b>Backup</b>: 7 riusciti, 1 parziale · 3,2 GB", lines[2]);
    r.check(
      "the disk, its growth and when it fills at this pace",
      lines[3] === "<b>Disco</b>: 41 GB occupati (+2,3 GB) · 59 GB liberi · a questo ritmo pieno in circa 26 settimane",
      lines[3]
    );
    const read = busy();
    read.disk.freeBytes = 54 * GIB;
    const withDf = say(read).body.split("\n")[3];
    r.check(
      "with what df says is available, «liberi» and the pace are that, root's reserve left out",
      withDf === "<b>Disco</b>: 41 GB occupati (+2,3 GB) · 54 GB liberi · a questo ritmo pieno in circa 23 settimane",
      withDf
    );
    r.check("alarms, by kind and times", lines[4] === "<b>Allarmi</b>: CPU alta 2 volte, app ferma da sola 1 volta", lines[4]);
    r.check("crons gone quiet", lines[5] === "<b>Cron</b>: «backup notte» giù 1 volta", lines[5]);
    r.check("traffic against the week before, and where most of it went", lines[6] === "<b>Traffico</b>: 120.000 richieste (+8%), 3.400 visitatori, di più su shop", lines[6]);
    r.check("security", lines[7] === "<b>Sicurezza</b>: 2 punti da sistemare", lines[7]);
    r.check("a failed deploy, an alarm or an outage make it amber", m.level === "warn" && !m.quiet);
  }
  {
    const facts = busy();
    facts.traffic = null;
    facts.security = null;
    facts.cron = [];
    facts.disk = null;
    const m = say(facts);
    r.check("without traffic, security, crons or the Monitor, their sections are not there", !/Traffico|Sicurezza|Cron|Disco/.test(m.body), m.body);
  }
  {
    const red = busy();
    red.backups.failed = 1;
    red.backups.failedPolicies = ["Remoto"];
    r.check("a failed backup makes it red, and names its plan", say(red).level === "danger" && say(red).body.includes("1 fallito (Remoto)"), say(red).body);
    const long = busy();
    long.uptime[1].downMs = 61 * MIN;
    r.check("an app down more than an hour makes it red", say(long).level === "danger");
    const hour = busy();
    hour.uptime[1].downMs = 60 * MIN;
    r.check("an hour exactly is still amber", say(hour).level === "warn");
    const partial = empty();
    partial.backups = { ok: 1, partial: 1, failed: 0, bytes: 0, failedPolicies: [] };
    r.check("a partial backup alone is amber, not quiet", say(partial).level === "warn" && !say(partial).quiet);
    const secure = empty();
    secure.security = { toFix: 1 };
    r.check("points to fix make it amber, and are said", !say(secure).quiet && say(secure).level === "warn" && say(secure).body === "<b>Sicurezza</b>: 1 punto da sistemare", say(secure).body);
    secure.security = { toFix: 0 };
    r.check("none to fix (accepted ones are not counted) leaves it green", say(secure).level === "ok" && say(secure).quiet);
  }
  {
    const growing = empty();
    growing.deploys.ok = 1;
    growing.disk = { usedBytes: 90 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: 4 * GIB, spanMs: 7 * DAY };
    const m = say(growing);
    r.check("a disk full in a few weeks at this pace breaks a quiet week", !m.quiet && m.body.includes("pieno in circa 3 settimane"), m.body);
    const shrinking = empty();
    shrinking.deploys.ok = 1;
    shrinking.security = { toFix: 1 };
    shrinking.disk = { usedBytes: 40 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: -2 * GIB, spanMs: 7 * DAY };
    const s = say(shrinking);
    r.check("a disk that shrinks has no projection", s.body.includes("40 GB occupati (-2 GB) · 60 GB liberi") && !s.body.includes("pieno"), s.body);
    const flat = { ...shrinking, disk: { usedBytes: 40 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: 0, spanMs: 7 * DAY } };
    r.check("nor one that stays put, which shows no change", say(flat).body.includes("Disco</b>: 40 GB occupati · 60 GB liberi") && !say(flat).body.includes("pieno"), say(flat).body);
    const young = { ...shrinking, disk: { usedBytes: 40 * GIB, totalBytes: 100 * GIB, freeBytes: null, growthBytes: GIB, spanMs: 2 * HOUR } };
    r.check("nor readings a couple of hours apart", !say(young).body.includes("pieno"), say(young).body);
    r.check("a disk filling in two years is not worth a projection", w.weeksToFull({ usedBytes: 10 * GIB, totalBytes: 1000 * GIB, freeBytes: null, growthBytes: GIB / 10, spanMs: 7 * DAY }) > 104);
  }
  {
    const many = busy();
    many.deploys.failedProjects = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    many.deploys.failed = 7;
    many.uptime = Array.from({ length: 8 }, (_, i) => ({ name: `app${i}`, ratio: 0.99 + i / 1000, checks: 100, outages: 1, downMs: MIN }));
    const m = say(many);
    r.check("a list holds five, then counts the rest", m.body.includes("(a1, a2, a3, a4, a5 e altri 2)"), m.body.split("\n")[0]);
    r.check("in the feminine for apps", m.body.includes("app4 99,4% (1 interruzione, 1 min) e altre 3"), m.body.split("\n")[1]);
    r.check("all of them down: no «tutte al 100%»", !m.body.includes("tutte al 100%"));
  }
  {
    // A hostile name in every list, long and full of what must be escaped.
    const hostile = (i) => `<b class="x">&${"&<>".repeat(30)}${i}`;
    const huge = busy();
    huge.deploys.failedProjects = Array.from({ length: 40 }, (_, i) => hostile(i));
    huge.deploys.failed = 40;
    huge.uptime = Array.from({ length: 40 }, (_, i) => ({ name: hostile(i), ratio: 0.5, checks: 10, outages: 3, downMs: 3 * HOUR }));
    huge.backups = { ok: 1, partial: 0, failed: 40, bytes: GIB, failedPolicies: Array.from({ length: 40 }, (_, i) => hostile(i)) };
    huge.cron = Array.from({ length: 40 }, (_, i) => ({ name: hostile(i), count: 2 }));
    huge.traffic = { requests: 5, previousRequests: null, visitors: 1, top: hostile(1) };
    const m = say(huge);
    r.check("a summary of a terrible week stays under 2,500 characters", m.body.length <= w.WEEKLY_MAX_CHARS, String(m.body.length));
    r.check("still saying every section", ["Deploy", "Disponibilità", "Backup", "Cron", "Traffico"].every((label) => m.body.includes(`<b>${label}</b>`)));
    r.check("names are text: no markup of theirs gets through", !m.body.includes('<b class="x">') && m.body.includes("&lt;b class=\"x\"&gt;&amp;"));
    const plain = format.toPlainText(m.body);
    r.check("and read back as the names they were", plain.includes('<b class="x">&'), plain.slice(0, 120));
    const out = { id: "x", event: w.WEEKLY_EVENT, level: m.level, title: m.title, body: m.body, link: "https://panel.example.test/", server: "eu-1", at: new Date(TO).toISOString(), data: huge };
    const slack = format.slackPayload(out).blocks[0].text.text;
    r.check("on Slack it arrives whole", slack.length < 2900 && !slack.endsWith("…"), String(slack.length));
    const discord = format.discordPayload(out).embeds[0].description;
    r.check("on Discord too", discord.length < 4000 && !discord.endsWith("…"), String(discord.length));
    r.check("and on ntfy", !format.ntfyPayload(out, "t").message.endsWith("…"));
    const telegram = messages.render({ level: m.level, title: m.title, body: m.body }, messages.link("https://panel.example.test/", "Apri in RunPanel"));
    r.check("and on Telegram, under 4096 and not cut", telegram.length < messages.MAX_MESSAGE_LENGTH && !telegram.endsWith("…"), String(telegram.length));
    r.check("the email carries all of it", format.emailContent(out).text.includes("Sicurezza: 2 punti da sistemare"));
    r.check("the webhook carries the numbers in data", JSON.parse(format.webhookBody(out)).data.deploys.failed === 40 && JSON.parse(format.webhookBody(out)).event === "weekly.summary");
  }
  {
    const m = say(busy(), { maxChars: 200 });
    r.check("past five a list goes to three, then to one, to fit", m.body.includes("(api e altri 1)"), m.body.split("\n")[0]);
  }

  await migration(r, repoRoot);
  return r.result();
}

/** Migration 063 twice over one store, and the channels that existed before it. */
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
  const db = new Kysely({ dialect: new SqliteDialect({ database: new SQLite(":memory:") }) });
  const dir = join(repoRoot, "lib", "db", "migrations");
  const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
  const m032 = await import(pathToFileURL(join(dir, "032-notifications.ts")).href);
  const m063 = await import(pathToFileURL(join(dir, "063-weekly-summary.ts")).href);
  try {
    await m001.up(db);
    await m032.up(db);
    const now = new Date().toISOString();
    await db
      .insertInto("notification_channels")
      .values({ id: "c1", name: "Telegram", kind: "telegram", enabled: 1, events: "{}", filter: "all", config: "{}", created_at: now, updated_at: now })
      .execute();

    await m063.up(db);
    let again = true;
    try {
      await m063.up(db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 063 runs twice over the same store", again);
    const row = await db.selectFrom("notification_channels").selectAll().where("id", "=", "c1").executeTakeFirst();
    r.check(
      "a channel that existed has no summary: exactly as it was",
      row && row.weekly_cron === null && row.weekly_next_at === null && row.weekly_last_at === null,
      JSON.stringify(row)
    );

    await claims(r, repoRoot, db, now);
  } finally {
    await db.destroy();
  }
}

/** The timer's claims on a real store, with a clock of its own. */
async function claims(r, repoRoot, db, created) {
  const { claimDueSummaries } = await loadTs(repoRoot, "services", "notify", "weekly-claim.ts");
  const rome = async () => "Europe/Rome";
  const WED = Date.UTC(2026, 11, 2, 12, 0);
  const MON = Date.UTC(2026, 11, 7, 8, 0); // 09:00 in Rome
  const channel = (id, values) =>
    db
      .insertInto("notification_channels")
      .values({ id, name: id, kind: "webhook", enabled: 1, events: "{}", filter: "all", config: "{}", created_at: created, updated_at: created, ...values })
      .execute();
  const read = async (id) => db.selectFrom("notification_channels").selectAll().where("id", "=", id).executeTakeFirst();
  const iso = (ms) => new Date(ms).toISOString();

  await channel("weekly", { weekly_cron: "0 9 * * 1" });
  await channel("off", { enabled: 0, weekly_cron: "0 9 * * 1", weekly_next_at: iso(MON) });

  let tick = await claimDueSummaries(db, WED, rome);
  r.check("a summary never planned is planned, and nothing is sent", tick.planned === 1 && tick.claimed.length === 0, JSON.stringify(tick));
  r.check("for Monday at nine in the panel's zone", (await read("weekly")).weekly_next_at === iso(MON), (await read("weekly")).weekly_next_at);
  r.check("a minute early, nothing", (await claimDueSummaries(db, MON - 60_000, rome)).claimed.length === 0);

  const [a, b] = await Promise.all([claimDueSummaries(db, MON + 30_000, rome), claimDueSummaries(db, MON + 30_000, rome)]);
  r.check("two ticks at the same moment send it once", a.claimed.length + b.claimed.length === 1, JSON.stringify([a.claimed.length, b.claimed.length]));
  const sent = await read("weekly");
  r.check("the claim moves it a week on and says when it went", sent.weekly_next_at === iso(MON + 7 * 86_400_000) && sent.weekly_last_at === iso(MON + 30_000), JSON.stringify(sent));
  r.check("a minute later, not again", (await claimDueSummaries(db, MON + 90_000, rome)).claimed.length === 0);
  r.check("a channel switched off is not looked at", (await read("off")).weekly_next_at === iso(MON) && (await read("off")).weekly_last_at === null);

  tick = await claimDueSummaries(db, MON + 7 * 86_400_000 + 2 * 3_600_000, rome);
  r.check("a panel off for two hours at the time sends it when it is back", tick.claimed.length === 1 && tick.claimed[0].id === "weekly", JSON.stringify(tick));
  tick = await claimDueSummaries(db, MON + 16 * 86_400_000, rome);
  r.check("one off for two days skips it, to the week after", tick.claimed.length === 0 && tick.skipped.length === 1 && tick.skipped[0].next === MON + 21 * 86_400_000, JSON.stringify(tick));
  r.check("and the last one sent stays the last one sent", (await read("weekly")).weekly_last_at === iso(MON + 7 * 86_400_000 + 2 * 3_600_000));

  tick = await claimDueSummaries(db, MON + 17 * 86_400_000, async () => "UTC");
  const utc = await read("weekly");
  r.check("the panel's zone changed: planned again on the new clock, not sent", tick.planned === 1 && tick.claimed.length === 0 && utc.weekly_next_at === iso(MON + 21 * 86_400_000 + 3_600_000), JSON.stringify(utc));
}
