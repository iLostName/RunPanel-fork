import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * The words that end up on somebody's phone, checked without a bot.
 *
 * Two things here are worth a test rather than a read-through. The escaping,
 * because none of the text in a notification is written by the panel — commit
 * subjects, error messages and project names all arrive from outside, and a
 * single unescaped `<` does not degrade the formatting, it makes Telegram
 * reject the whole message with `can't parse entities`. And the hysteresis on
 * the disk watch, because a threshold without one alternates between warning
 * and all-clear for as long as the disk sits on the boundary.
 */
export const meta = { name: "notify-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("notify-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);

  const {
    escapeHtml,
    link,
    firstLine,
    duration,
    bytes,
    clamp,
    render,
    describe,
    shouldAnnounceDeploy,
    diskLevel,
    backupNeedBytes,
    backupWontFit,
    MAX_MESSAGE_LENGTH,
  } = await load("services", "notify", "messages.ts");
  const { parseNotifyEvents, DEFAULT_NOTIFY_EVENTS, NOTIFY_GROUPS, NOTIFY_EVENTS, passesFilter } = await load(
    "lib", "notify-events.ts"
  );

  // --- Escaping -------------------------------------------------------------
  r.check("angle brackets are escaped", escapeHtml("a <b> c") === "a &lt;b&gt; c", escapeHtml("a <b> c"));
  r.check("ampersands go first", escapeHtml("&lt;") === "&amp;lt;", escapeHtml("&lt;"));
  r.check(
    "apostrophes are left alone",
    escapeHtml("l'aggiornamento") === "l'aggiornamento",
    "escaping them would make every Italian sentence unreadable"
  );
  r.check("emoji survive", escapeHtml("🚚 ok") === "🚚 ok");

  // The subject of a real commit in this repository.
  const subject = "projects: 🚚 Added moving a native project's checkout to another disk";
  r.check("a real commit subject is unchanged", escapeHtml(subject) === subject);

  // --- Nothing reaches Telegram unescaped ----------------------------------
  //
  // The important assertion in this file, and the one that used to be too
  // narrow. The previous version built a single `deploy.finished` and checked
  // for foreign tags with an allowlist that permitted `<b>` — so the one payload
  // it could not see was the one shaped like the markup we generate. And two
  // catalogue entries it never touched were interpolating raw: a backup policy
  // name and the panel version.
  //
  // So: every event key, a hostile payload in every string field, and an
  // assertion that the payload comes back as text rather than as markup.
  const HOSTILE = '<i>&"\'<script>alert(1)</script>';
  // Markup shaped like ours, but with an attribute ours never carries. That
  // attribute is what makes a leak detectable: stripping our own generated tags
  // would eat a bare injected `<b>` as if we had written it, which is precisely
  // why the previous allowlist was blind to this case.
  const MARKUP = '<b class="pwn">bold</b>';

  const catalogue = (p) => [
    { key: "project.crashed", slug: p, runtime: p },
    { key: "service.crashed", name: p, container: p },
    // Both branches: the failed one carries the error text, which comes from
    // a driver and is exactly the kind of string nobody escaped.
    { key: "restart.scheduled", kind: "project", name: p, outcome: p, ok: true },
    { key: "restart.scheduled", kind: "service", name: p, outcome: p, ok: false },
    { key: "docker.down", up: false, detail: p },
    { key: "docker.down", up: true },
    {
      key: "disk.low",
      up: false,
      freeBytes: 5 * 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      path: p,
    },
    { key: "disk.low", up: true, freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, path: p },
    {
      key: "disk.low",
      up: false,
      level: "critical",
      scope: "docker",
      freeBytes: 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      path: p,
      inodes: { free: 10, total: 1000 },
    },
    {
      key: "disk.low",
      up: false,
      level: "low",
      from: "critical",
      scope: "both",
      freeBytes: 3 * 1024 ** 3,
      totalBytes: 45 * 1024 ** 3,
      path: p,
    },
    {
      key: "disk.low",
      up: false,
      backup: { policy: p, needBytes: 5 * 1024 ** 3, lastArchiveBytes: 1024 ** 3, nextRunAt: "2026-09-27T01:00:00.000Z" },
      freeBytes: 3 * 1024 ** 3,
      totalBytes: 45 * 1024 ** 3,
      path: p,
    },
    {
      key: "disk.low",
      up: true,
      backup: { policy: p, needBytes: 5 * 1024 ** 3, lastArchiveBytes: 1024 ** 3, nextRunAt: null },
      freeBytes: 9 * 1024 ** 3,
      totalBytes: 45 * 1024 ** 3,
      path: p,
    },
    {
      key: "deploy.finished",
      slug: p,
      ok: false,
      trigger: "webhook",
      commitSha: "a".repeat(40),
      commitMessage: p,
      durationMs: 91_000,
      error: p,
    },
    {
      key: "deploy.finished",
      slug: p,
      ok: true,
      trigger: "poll",
      commitSha: "a".repeat(40),
      commitMessage: p,
      durationMs: 1,
      error: null,
    },
    {
      key: "deploy.finished",
      slug: p,
      ok: false,
      trigger: "webhook",
      commitSha: "a".repeat(40),
      commitMessage: p,
      durationMs: null,
      error: p,
      ci: { outcome: "failed", failed: [p, p], link: p },
    },
    {
      key: "backup.finished",
      policy: p,
      status: "failed",
      ok: 1,
      failed: 1,
      skipped: 1,
      bytes: 1024,
      durationMs: 1,
      error: p,
    },
    {
      key: "backup.finished",
      policy: p,
      status: "success",
      ok: 1,
      failed: 0,
      skipped: 0,
      bytes: 1024,
      durationMs: 1,
      error: null,
    },
    { key: "panel.update", behind: 2, from: p, to: p, branch: p },
    { key: "panel.restarted", version: p, sha: p, afterUpdate: true },
    // Every branch: the host and a project, both metrics, both directions.
    { key: "metrics.high", up: false, scope: "host", name: null, metric: "cpu", percent: 95, peak: 97, durationMs: null },
    { key: "metrics.high", up: false, scope: "project", name: p, metric: "cpu", percent: 95, peak: 95, durationMs: null },
    { key: "metrics.high", up: false, scope: "project", name: p, metric: "memory", percent: 93, peak: 93, durationMs: null },
    { key: "metrics.high", up: true, scope: "project", name: p, metric: "memory", percent: 70, peak: 99, durationMs: 600_000 },
    { key: "uptime.down", up: false, name: p, cause: p, target: p, durationMs: null },
    { key: "uptime.down", up: true, name: p, cause: null, target: p, durationMs: 120_000 },
    // The task's name and its last line of output are the operator's and the
    // command's own: both arrive here unescaped.
    {
      key: "task.failed",
      up: false,
      project: p,
      task: p,
      outcome: p,
      exitCode: 2,
      detail: p,
      failures: 3,
      durationMs: 4_000,
      projectId: p,
      taskId: p,
    },
    { key: "task.failed", up: true, project: p, task: p, outcome: p, exitCode: 0, detail: null, failures: 2, durationMs: 1_000, projectId: p, taskId: p },
    // A check's name is the operator's, a task's reason the scheduler's: every
    // cause, a check of a project and one of its own, a task, and the way back.
    { key: "heartbeat.down", up: false, name: p, cause: "missing", expected: p, grace: p, lastPingAt: null, durationMs: null, checkId: p },
    { key: "heartbeat.down", up: false, name: p, cause: "stuck", grace: p, lastPingAt: p, durationMs: null, projectId: p, checkId: p },
    { key: "heartbeat.down", up: false, name: p, cause: "failed", exitCode: 3, lastPingAt: p, durationMs: null, checkId: p },
    { key: "heartbeat.down", up: false, name: p, project: p, cause: "skipped", reason: p, lastPingAt: null, durationMs: null, projectId: p, taskId: p },
    { key: "heartbeat.down", up: true, name: p, cause: null, lastPingAt: p, durationMs: 7_200_000, checkId: p },
    { key: "heartbeat.down", up: true, name: p, project: p, cause: null, lastPingAt: null, durationMs: null, projectId: p, taskId: p },
    { key: "project.wake_failed", up: false, name: p, error: p, failures: 1, nextTryAt: "2026-12-02T10:01:00.000Z", projectId: p },
    { key: "project.wake_failed", up: true, name: p, error: null, failures: 3, nextTryAt: null, projectId: p },
    // A security item's words carry a database's name, which its owner chose.
    { key: "security.issue", check: p, title: p, items: [p, p] },
    // Whatever went into the trash is named by whoever named it, and a purge's error is a docker message.
    { key: "trash.expiring", kind: "project", name: p, purgeAfter: "2026-12-09T10:00:00.000Z", error: null, projectId: p },
    { key: "trash.expiring", kind: "service", name: p, purgeAfter: "2026-12-09T10:00:00.000Z", error: p, serviceId: p },
    // An app's error: its title and «dove» are what the app sent.
    { key: "error.new", project: p, title: p, culprit: p, environment: p, release: p, level: "error", projectId: p, issueId: p, projectPage: "?tab=errors" },
    { key: "error.regressed", project: p, title: p, culprit: null, environment: "production", release: null, level: "fatal", projectId: p, issueId: p, projectPage: "?tab=errors" },
    // An environment's and its databases' names are their owner's, an engine's error is its own.
    { key: "data-copy.finished", name: p, environment: "staging", ok: false, source: p, target: p, outcome: null, error: p, projectId: p },
    { key: "data-copy.finished", name: p, environment: "preview", ok: true, source: p, target: p, outcome: p, error: null, projectId: p },
    // A move names the project and the servers, and says why it stopped in the panel's words.
    { key: "project.moved", outcome: "done", name: p, from: p, to: p, downtimeMs: 360_000, records: [], error: null, projectId: p },
    { key: "project.moved", outcome: "dns", name: p, from: p, to: p, downtimeMs: null, records: [p, p], error: null, projectId: p },
    { key: "project.moved", outcome: "aborted", name: p, from: p, to: p, downtimeMs: null, records: [p], error: p, projectId: p },
    { key: "project.moved", outcome: "paused", name: p, from: p, to: p, downtimeMs: null, records: [], error: p, projectId: p },
  ];

  const balanced = (s) => {
    for (const tag of ["b", "code"]) {
      const open = (s.match(new RegExp(`<${tag}>`, "g")) ?? []).length;
      const close = (s.match(new RegExp(`</${tag}>`, "g")) ?? []).length;
      if (open !== close) return false;
    }
    return (s.match(/<a /g) ?? []).length === (s.match(/<\/a>/g) ?? []).length;
  };

  for (const payload of [HOSTILE, MARKUP]) {
    const label = payload === MARKUP ? "markup" : "script";
    for (const event of catalogue(payload)) {
      const out = render(describe(event), undefined);

      r.check(
        `${event.key} (${label}): no foreign tag survives`,
        !/<(?!\/?(b|code|a)\b)[a-zA-Z]/.test(out),
        out.slice(0, 200)
      );
      r.check(`${event.key} (${label}): our own markup stays balanced`, balanced(out), out.slice(0, 200));
    }
  }

  // The assertion the old allowlist could not make: markup shaped like ours
  // must arrive escaped, and must never arrive as a tag.
  for (const event of catalogue(MARKUP)) {
    const out = render(describe(event));
    r.check(
      `${event.key}: injected markup never becomes a tag`,
      !out.includes('<b class="pwn">'),
      out.slice(0, 240)
    );
  }

  // And the two fields that really were going out raw before this change, named
  // explicitly so a regression on either is unmistakable rather than one row in
  // a table of thirty.
  const policyOut = render(
    describe({
      key: "backup.finished",
      policy: MARKUP,
      status: "failed",
      ok: 0,
      failed: 1,
      skipped: 0,
      bytes: 0,
      durationMs: 1,
      error: null,
    })
  );
  r.check(
    "a backup policy name is escaped",
    policyOut.includes("&lt;b class=") && !policyOut.includes('<b class='),
    policyOut.slice(0, 240)
  );

  const versionOut = render(
    describe({ key: "panel.restarted", version: MARKUP, sha: null, afterUpdate: true })
  );
  r.check(
    "the panel version is escaped",
    versionOut.includes("&lt;b class=") && !versionOut.includes('<b class='),
    versionOut.slice(0, 240)
  );

  // A ninth event added without a hostile row would otherwise be tested by
  // nothing at all.
  const covered = new Set(catalogue(HOSTILE).map((event) => event.key));
  for (const key of NOTIFY_EVENTS) {
    r.check(`${key} has a hostile-payload row`, covered.has(key), "add one to `catalogue` above");
  }

  // --- Links, which escapeHtml cannot help with -----------------------------
  //
  // `escapeHtml` deliberately leaves `"` alone, which is right in text and fatal
  // in an attribute — and `new URL('https://a.com"onmouseover=x').origin` keeps
  // the quote rather than rejecting it, verified against Node.
  r.check("a good url becomes a link", link("https://panel.esempio.it", "Apri").startsWith("<a href="));
  r.check(
    "a quote in the url never reaches the attribute",
    !link('https://a.com"onmouseover=alert(1)', "Apri").includes("<a "),
    link('https://a.com"onmouseover=alert(1)', "Apri")
  );
  r.check(
    "a javascript: url is not a link",
    !link("javascript:alert(1)", "Apri").includes("<a "),
    link("javascript:alert(1)", "Apri")
  );
  r.check(
    "a rejected url is still shown, as text",
    link("javascript:alert(1)", "Apri").includes("javascript:"),
    "a footer that silently vanishes is a bug nobody reports"
  );

  const withFooter = render(
    describe({ key: "panel.restarted", version: HOSTILE, sha: null, afterUpdate: true }),
    link("https://panel.esempio.it", "Apri RunPanel")
  );
  r.check(
    "a message with a footer is still clean",
    !/<(?!\/?(b|code|a)\b)[a-zA-Z]/.test(withFooter) && balanced(withFooter),
    withFooter.slice(0, 240)
  );

  // --- Deploy wording -------------------------------------------------------
  const okDeploy = describe({
    key: "deploy.finished",
    slug: "spanel",
    ok: true,
    trigger: "poll",
    commitSha: "4d480c77bd43af994d435e8437f9b4870a276172",
    commitMessage: subject,
    durationMs: 91_000,
    error: null,
  });
  r.check("a successful deploy reads as success", okDeploy.level === "ok", okDeploy.level);
  r.check("it names the project", okDeploy.title.includes("spanel"), okDeploy.title);
  r.check("it shortens the sha", okDeploy.body.includes("4d480c7"), okDeploy.body);
  r.check("it does not print the full sha", !okDeploy.body.includes("4d480c77bd"), okDeploy.body);
  r.check("it says how the deploy was triggered", okDeploy.body.includes("controllo periodico"));
  r.check("it renders the duration in minutes", okDeploy.body.includes("1 m 31 s"), okDeploy.body);
  const failedDeploy = describe({
    key: "deploy.finished",
    slug: "spanel",
    ok: false,
    trigger: "webhook",
    commitSha: "4d480c77bd43af994d435e8437f9b4870a276172",
    commitMessage: subject,
    durationMs: 91_000,
    error: "build failed",
  });
  r.check("a failed deploy reads as danger", failedDeploy.level === "danger", failedDeploy.level);

  // --- Which deploys are announced -----------------------------------------
  r.check("an automatic deploy that worked is news", shouldAnnounceDeploy("webhook", true) === true);
  r.check("so is one from the periodic check", shouldAnnounceDeploy("poll", true) === true);
  r.check("a manual deploy that worked is not", shouldAnnounceDeploy("manual", true) === false);
  r.check("a manual deploy that failed is", shouldAnnounceDeploy("manual", false) === true);
  r.check("and so is an automatic failure", shouldAnnounceDeploy("poll", false) === true);
  r.check("a manual deploy that waited for its CI is news when it works: whoever asked went away", shouldAnnounceDeploy("manual", true, true) === true);

  // --- A push the CI kept from deploying (lib/ci-gate.ts) ------------------------------
  const skippedByCi = describe({
    key: "deploy.finished",
    slug: "spanel",
    ok: false,
    trigger: "webhook",
    commitSha: "4d480c77bd43af994d435e8437f9b4870a276172",
    commitMessage: subject,
    durationMs: null,
    error: "La CI non è passata (test, lint)",
    ci: { outcome: "failed", failed: ["test", "<lint>"], link: "https://github.com/acme/shop/runs/9" },
  });
  r.check("a push not deployed reads as a warning, not a failed deploy", skippedByCi.level === "warn" && skippedByCi.title === "Deploy non eseguito — spanel", `${skippedByCi.level} ${skippedByCi.title}`);
  r.check("it says what the CI did and which checks failed, escaped", skippedByCi.body.includes("CI") && skippedByCi.body.includes("non è passata") && skippedByCi.body.includes("&lt;lint&gt;"), skippedByCi.body);
  r.check("with a link to the first red check", skippedByCi.body.includes('href="https://github.com/acme/shop/runs/9"'), skippedByCi.body);
  r.check("and that the app online is unchanged", skippedByCi.body.includes("non è cambiata"), skippedByCi.body);
  const timedOut = describe({ key: "deploy.finished", slug: "spanel", ok: false, trigger: "poll", commitSha: null, commitMessage: null, durationMs: null, error: "x", ci: { outcome: "timeout", failed: [] } });
  r.check("a CI that never finished says so, with no list of checks", timedOut.body.includes("non ha finito in tempo") && !timedOut.body.includes("Controlli falliti"), timedOut.body);
  const unsafeLink = describe({ key: "deploy.finished", slug: "s", ok: false, trigger: "poll", commitSha: null, commitMessage: null, durationMs: null, error: "x", ci: { outcome: "failed", failed: ["t"], link: 'https://x.test/"onclick=1' } });
  r.check("a link that is not one is shown as text", !unsafeLink.body.includes('href="https://x.test/"onclick'), unsafeLink.body);
  r.check("the «only problems» filter lets it through", passesFilter("problems", skippedByCi.level, false) === true);

  // --- Backups: every outcome, including the good one ----------------------
  const backup = (status, extra = {}) =>
    describe({
      key: "backup.finished",
      policy: "Notturno",
      status,
      ok: 3,
      failed: 0,
      skipped: 1,
      bytes: 1024 * 1024 * 512,
      durationMs: 45_000,
      error: null,
      ...extra,
    });

  r.check("a successful backup is announced", backup("success").level === "ok");
  r.check("and says how much it wrote", backup("success").body.includes("512 MB"), backup("success").body);
  r.check("a partial backup warns", backup("partial").level === "warn");
  r.check("a failed backup is danger", backup("failed").level === "danger");
  r.check("the policy name is carried", backup("success").body.includes("Notturno"));

  // A copy that did not arrive: the backup exists, in one place fewer.
  const allCopies = backup("success", { copies: { total: 3, saved: 3, failed: [] } });
  r.check("every copy in place is a clean night", allCopies.level === "ok" && allCopies.body.includes("3 su 3"), allCopies.body);
  const lostCopy = backup("success", {
    copies: { total: 3, saved: 2, failed: [{ name: "Backblaze <B2>", error: "Bucket irraggiungibile\nsecond line" }] },
  });
  r.check("a copy that did not arrive warns, without calling the backup failed", lostCopy.level === "warn" && /una copia non è stata salvata/.test(lostCopy.title), lostCopy.title);
  r.check(
    "and names the destination and why, escaped and on one line",
    lostCopy.body.includes("Backblaze &lt;B2&gt;") && lostCopy.body.includes("Bucket irraggiungibile") && !lostCopy.body.includes("second line"),
    lostCopy.body
  );
  r.check("and says what to do", /riprovare la copia/.test(lostCopy.body), lostCopy.body);
  const partialAndLost = backup("partial", { copies: { total: 2, saved: 1, failed: [{ name: "USB", error: "pieno" }] } });
  r.check("a partial backup with a lost copy says both", partialAndLost.level === "warn" && partialAndLost.body.includes("USB"), partialAndLost.body);
  r.check("a single destination does not talk about copies", !backup("success", { copies: { total: 1, saved: 1, failed: [] } }).body.includes("Copie"));

  // --- The rest of the catalogue -------------------------------------------
  r.check(
    "a crashed project says it was not the panel",
    describe({ key: "project.crashed", slug: "api", runtime: "node" }).body.includes("non è stato il pannello"),
  );
  r.check("docker coming back is good news", describe({ key: "docker.down", up: true }).level === "ok");
  r.check("docker going away is not", describe({ key: "docker.down", up: false }).level === "danger");

  const low = describe({
    key: "disk.low",
    up: false,
    freeBytes: 5 * 1024 ** 3,
    totalBytes: 100 * 1024 ** 3,
    path: "/srv/runpanel/data",
  });
  r.check("a low disk warns", low.level === "warn", low.level);
  r.check("and gives the percentage", low.body.includes("5%"), low.body);

  const update = describe({ key: "panel.update", behind: 1, from: "a".repeat(40), to: "b".repeat(40), branch: "main" });
  r.check("one commit is singular", update.body.includes("1 commit nuovo"), update.body);

  const restarted = describe({ key: "panel.restarted", version: "0.1.0", sha: "c".repeat(40), afterUpdate: true });
  r.check("a restart after an update reads as success", restarted.level === "ok");
  r.check(
    "a restart nobody asked for hints at a crash",
    describe({ key: "panel.restarted", version: "0.1.0", sha: null, afterUpdate: false }).body.includes("è caduto"),
  );

  // Every key in the catalogue has to produce something, or a switch the
  // operator turned on would silently do nothing.
  for (const key of NOTIFY_EVENTS) {
    const covered = NOTIFY_GROUPS.some((group) => group.events.some((event) => event.key === key));
    r.check(`${key} appears in a group the UI draws`, covered);
  }

  // --- Formatting helpers ---------------------------------------------------
  r.check("seconds stay seconds", duration(45_000) === "45 s", duration(45_000));
  r.check("minutes are split out", duration(91_000) === "1 m 31 s", duration(91_000));
  r.check("an unknown duration is omitted", duration(null) === null);
  r.check("bytes scale", bytes(1536) === "1.5 KB", bytes(1536));
  r.check("and stay whole when large", bytes(1024 ** 3 * 5) === "5.0 GB" || bytes(1024 ** 3 * 5) === "5 GB", bytes(1024 ** 3 * 5));

  const long = "x".repeat(MAX_MESSAGE_LENGTH + 500);
  r.check("an oversized message is clamped", clamp(long).length <= MAX_MESSAGE_LENGTH, String(clamp(long).length));
  r.check("a short one is untouched", clamp("hello") === "hello");

  r.check("ANSI colour is stripped", firstLine("[31mERRORE[0m: qualcosa") === "ERRORE: qualcosa",
    firstLine("[31mERRORE[0m: qualcosa"));
  r.check("only the first non-empty line is kept",
    firstLine("\n\nprimo\nsecondo") === "primo", firstLine("\n\nprimo\nsecondo"));

  // --- Disk levels, and their hysteresis --------------------------------------
  //
  // A disk sitting exactly on the threshold is precisely what a disk that is
  // filling up does, and without the gap it would alternate forever. The
  // absolute floors are what actually breaks: the backup reserve is 2 GB
  // whatever the size of the disk.
  const GB = 1024 ** 3;
  const disk = (freeGb, totalGb, extra = {}) => ({ free: freeGb * GB, total: totalGb * GB, ...extra });
  r.check("plenty free is ok", diskLevel(disk(11, 45), undefined) === "ok");
  r.check("under 10% is low", diskLevel(disk(200, 2100), undefined) === "low");
  r.check("under 4 GB is low even at 9% of a small disk", diskLevel(disk(3.9, 40), undefined) === "low");
  r.check("under the 2 GB backup reserve is critical", diskLevel(disk(1.9, 45), undefined) === "critical");
  r.check("under 3% is critical", diskLevel(disk(50, 2000), undefined) === "critical");
  r.check("once critical, 2.2 GB stays critical", diskLevel(disk(2.2, 45), "critical") === "critical");
  r.check("and 3 GB steps down to low", diskLevel(disk(3, 45), "critical") === "low");
  r.check("once low, 4.6 GB stays low", diskLevel(disk(4.6, 45), "low") === "low");
  r.check("once low, 11% of a big disk stays low", diskLevel(disk(230, 2100), "low") === "low");
  r.check("5.5 GB and over 12% clears it", diskLevel(disk(5.5, 45), "low") === "ok");
  r.check(
    "inodes running out is low with gigabytes free",
    diskLevel(disk(20, 45, { inodesFree: 30_000, inodesTotal: 1_000_000 }), undefined) === "low"
  );
  r.check(
    "and critical under 2%",
    diskLevel(disk(20, 45, { inodesFree: 15_000, inodesTotal: 1_000_000 }), undefined) === "critical"
  );
  r.check(
    "a filesystem that reports no inodes is judged on bytes",
    diskLevel(disk(20, 45, { inodesFree: 0, inodesTotal: 0 }), undefined) === "ok"
  );
  r.check("an empty disk is not a division by zero", diskLevel({ free: 0, total: 0 }, undefined) === "ok");

  // --- Room for the next backup -------------------------------------------------
  r.check("a backup needs twice its archive plus the reserve", backupNeedBytes(1 * GB) === 4 * GB);
  r.check("3.9 GB free is not enough for a 1 GB archive", backupWontFit(3.9 * GB, 1 * GB, false) === true);
  r.check("4.1 GB is", backupWontFit(4.1 * GB, 1 * GB, false) === false);
  r.check("once warned, it takes 10% more to clear", backupWontFit(4.3 * GB, 1 * GB, true) === true);

  {
    const critical = describe({ key: "disk.low", up: false, level: "critical", scope: "data", freeBytes: GB, totalBytes: 45 * GB, path: "/srv/data" });
    r.check("a critical disk is danger, not a warning", critical.level === "danger", critical.level);
    r.check("and says the data is at risk", /database/.test(critical.body), critical.body);
    const docker = describe({ key: "disk.low", up: false, level: "low", scope: "docker", freeBytes: 3 * GB, totalBytes: 45 * GB, path: "/var/lib/docker" });
    r.check("Docker's disk is named as such", /Docker/.test(docker.body), docker.body);
    const stepped = describe({ key: "disk.low", up: false, level: "low", from: "critical", freeBytes: 3 * GB, totalBytes: 45 * GB, path: "/srv" });
    r.check("stepping down from critical says so", /sopra la soglia critica/.test(stepped.title), stepped.title);
    const inodes = describe({ key: "disk.low", up: false, level: "low", freeBytes: 20 * GB, totalBytes: 45 * GB, path: "/srv", inodes: { free: 30_000, total: 1_000_000 } });
    r.check("running out of inodes is explained", /inode/.test(inodes.body), inodes.body);
    const trashed = describe({ key: "disk.low", up: false, level: "low", freeBytes: 3 * GB, totalBytes: 45 * GB, path: "/srv", trashBytes: 3.2 * GB });
    r.check("a low disk says what the trash takes, which comes back when it is emptied", /cestino/.test(trashed.body) && trashed.body.includes("3.2 GB"), trashed.body);
    r.check("and says nothing of an empty one", !/cestino/.test(stepped.body));
    const backup = describe({
      key: "disk.low",
      up: false,
      backup: { policy: "weekly bkp", needBytes: 5 * GB, lastArchiveBytes: 1.5 * GB, nextRunAt: null },
      freeBytes: 3 * GB,
      totalBytes: 45 * GB,
      path: "/srv/data/backups",
    });
    r.check("a backup that will not fit names the policy", backup.body.includes("weekly bkp") && backup.level === "warn", backup.body);
    r.check("and how much it needs", backup.body.includes("5.0 GB"), backup.body);
  }

  // --- Stored selection -----------------------------------------------------
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  r.check("no stored value means the defaults", same(parseNotifyEvents(null), DEFAULT_NOTIFY_EVENTS));
  r.check(
    "and a copy of them, not the array itself",
    parseNotifyEvents(null) !== DEFAULT_NOTIFY_EVENTS,
    "a caller that sorted it would change the defaults for the whole process"
  );
  r.check("a stored list is kept", parseNotifyEvents('["deploy.finished"]').length === 1);
  r.check("an empty list is respected, not replaced",
    parseNotifyEvents("[]").length === 0, "turning everything off must be possible");
  r.check("an unknown key is dropped",
    parseNotifyEvents('["deploy.finished","nope"]').length === 1);
  r.check("garbage falls back to the defaults", same(parseNotifyEvents("{oops"), DEFAULT_NOTIFY_EVENTS));
  r.check("every default is a real key",
    DEFAULT_NOTIFY_EVENTS.every((key) => NOTIFY_EVENTS.includes(key)));

  // --- An app's errors ----------------------------------------------------------
  {
    const { withRepeats } = await load("services", "notify", "messages.ts");
    const fresh = describe({
      key: "error.new",
      project: "negozio",
      title: "TypeError: Cannot read properties of undefined",
      culprit: "checkout() · src/cart.ts",
      environment: "production",
      release: "4d480c7aa1b2c3d4e5f60718293a4b5c6d7e8f90",
      level: "error",
      projectId: "p1",
      issueId: "i1",
      projectPage: "?tab=errors&issue=i1",
    });
    r.check("a new error names the project", fresh.title === "Nuovo errore in negozio" && fresh.level === "danger", fresh.title);
    r.check("with its title, where, and the commit cut short", fresh.body.includes("TypeError: Cannot read") && fresh.body.includes("checkout() · src/cart.ts") && fresh.body.includes("4d480c7") && !fresh.body.includes("4d480c7a"), fresh.body);
    r.check("production goes without saying", !fresh.body.includes("Ambiente"), fresh.body);
    const back = describe({ key: "error.regressed", project: "negozio", title: "RangeError", culprit: null, environment: "staging", release: null, level: "error", projectId: "p1", issueId: "i1", projectPage: "?tab=errors" });
    r.check("one that came back says so, and where it runs", back.title === "Errore tornato in negozio" && back.body.includes("staging") && /Risolto/.test(back.body), back.body);
    const burst = withRepeats(fresh, 4, "error.new");
    r.check("a burst of new errors is one message saying how many more", /altri 4 errori nuovi/.test(burst.body), burst.body);
    r.check("an event of every other kind keeps its words for repeats", /altre 4 volte/.test(withRepeats(fresh, 4, "project.crashed").body));
    r.check("both are on by default, in the group «Errori delle app»",
      DEFAULT_NOTIFY_EVENTS.includes("error.new") && DEFAULT_NOTIFY_EVENTS.includes("error.regressed") && NOTIFY_GROUPS.some((g) => g.label === "Errori delle app" && g.events.length === 2));
  }

  return r.result();
}
