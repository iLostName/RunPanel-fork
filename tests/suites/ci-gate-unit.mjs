import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Waiting for a green CI, without a server: the settings, what a check run
 * and a commit status count as, the verdict over a whole commit, what to do
 * with a waiting push at each moment, the pause after GitHub's rate limit,
 * the words — and migration 066, twice over the same store.
 *
 * The webhook, the waiter and the deploy of the exact commit are the
 * `ci-gate` suite.
 */
export const meta = { name: "ci-gate-unit", needsDocker: false, drivers: [], standalone: true };

const run_ = (name, status, conclusion, url) => ({ name, status, conclusion, html_url: url ?? `https://github.com/acme/shop/runs/${name}` });
const status_ = (context, state, updated_at = "2026-12-02T10:00:00Z") => ({ context, state, updated_at, target_url: `https://ci.example.com/${context}` });

export async function run({ repoRoot }) {
  const r = createReporter("ci-gate-unit");
  const ci = await import(pathToFileURL(join(repoRoot, "lib", "ci-gate.ts")).href);

  // --- settings ---------------------------------------------------------------
  const defaults = ci.parseCiSettings(null);
  r.check("off by default, thirty minutes, every check, not for previews", defaults.enabled === false && defaults.timeoutMin === 30 && defaults.checks.length === 0 && defaults.previews === false, JSON.stringify(defaults));
  r.check("garbage reads as the defaults", JSON.stringify(ci.parseCiSettings("{nope")) === JSON.stringify(defaults) && JSON.stringify(ci.parseCiSettings("[1]")) === JSON.stringify(defaults));
  const odd = ci.parseCiSettings(JSON.stringify({ enabled: "yes", timeoutMin: 2, checks: "test", previews: 1 }));
  r.check("anything out of range falls back, nothing is guessed", odd.enabled === false && odd.timeoutMin === 30 && odd.previews === false, JSON.stringify(odd));
  r.check("a time over six hours is refused too", ci.parseCiSettings(JSON.stringify({ timeoutMin: 361 })).timeoutMin === 30 && ci.parseCiSettings(JSON.stringify({ timeoutMin: 360 })).timeoutMin === 360);
  const set = ci.parseCiSettings(JSON.stringify({ enabled: true, timeoutMin: 60, checks: [" test ", "lint", "TEST", "", 7], previews: true }));
  r.check("what was saved is read back", set.enabled && set.timeoutMin === 60 && set.previews, JSON.stringify(set));
  r.check("check names are trimmed, once each ignoring case, nothing that is not a name", JSON.stringify(set.checks) === JSON.stringify(["test", "lint"]), JSON.stringify(set.checks));
  r.check("names are read one per line too", JSON.stringify(ci.normalizeCheckNames("build\n\n  e2e \nbuild")) === JSON.stringify(["build", "e2e"]));
  r.check("at most fifty names of two hundred characters", ci.normalizeCheckNames(Array.from({ length: 80 }, (_, i) => `c${i}`)).length === 50 && ci.normalizeCheckNames(["x".repeat(500)])[0].length === 200);

  // --- one check -----------------------------------------------------------------
  const verdict = (conclusion) => ci.checkRunState({ status: "completed", conclusion });
  r.check("success, neutral and skipped are green", ["success", "neutral", "skipped"].every((c) => verdict(c) === "success"));
  r.check("failure, cancelled, timed out, action required and stale are red", ["failure", "cancelled", "timed_out", "action_required", "stale"].every((c) => verdict(c) === "failure"));
  r.check("a conclusion nobody knows yet is still running", verdict("startup_failure_v2") === "pending" && verdict(null) === "pending");
  r.check("queued and in progress are running, whatever the conclusion says", ci.checkRunState({ status: "in_progress", conclusion: "failure" }) === "pending" && ci.checkRunState({ status: "queued" }) === "pending");
  r.check("a classic status: error is as red as failure", ci.statusState("error") === "failure" && ci.statusState("failure") === "failure" && ci.statusState("success") === "success" && ci.statusState("pending") === "pending");
  r.check("the panel's own statuses are never a check", ci.isOwnContext("runpanel/preview") && ci.isOwnContext(" RunPanel/anything") && !ci.isOwnContext("ci/runpanel"));

  // --- a whole commit ------------------------------------------------------------
  const none = ci.summarizeChecks({ checkRuns: [], statuses: [] });
  r.check("nothing reported is none, not pending — the combined status would say pending", none.state === "none" && none.total === 0, JSON.stringify(none));
  const green = ci.summarizeChecks({ checkRuns: [run_("test", "completed", "success"), run_("lint", "completed", "skipped")], statuses: [status_("ci/circleci", "success")] });
  r.check("every check green is success", green.state === "success" && green.done === 3 && green.total === 3, JSON.stringify(green));
  const running = ci.summarizeChecks({ checkRuns: [run_("test", "completed", "success"), run_("e2e", "in_progress", null)], statuses: [] });
  r.check("one still running is pending, and counted", running.state === "pending" && running.done === 1 && running.total === 2 && running.pending.join() === "e2e", JSON.stringify(running));
  const red = ci.summarizeChecks({ checkRuns: [run_("test", "completed", "failure", "https://github.com/acme/shop/runs/9"), run_("e2e", "in_progress", null)], statuses: [] });
  r.check("one red is failure at once, without waiting for the others", red.state === "failure" && red.failed.length === 1 && red.failed[0].name === "test" && red.failed[0].url === "https://github.com/acme/shop/runs/9", JSON.stringify(red));
  r.check("the red ones come first in the list", red.checks[0].name === "test");
  const own = ci.summarizeChecks({ checkRuns: [run_("test", "completed", "success")], statuses: [status_("runpanel/preview", "pending"), status_("runpanel/preview", "failure")] });
  r.check("the panel's own status neither waits nor fails a commit", own.state === "success" && own.total === 1, JSON.stringify(own));
  r.check("with only the panel's own status, there is no CI", ci.summarizeChecks({ checkRuns: [], statuses: [status_("runpanel/preview", "pending")] }).state === "none");
  const latest = ci.summarizeChecks({
    checkRuns: [],
    statuses: [status_("ci/jenkins", "success", "2026-12-02T10:05:00Z"), status_("ci/jenkins", "failure", "2026-12-02T10:00:00Z")],
  });
  r.check("of a context only the latest status counts", latest.state === "success" && latest.total === 1, JSON.stringify(latest));
  const later = ci.summarizeChecks({
    checkRuns: [],
    statuses: [status_("ci/jenkins", "pending", "2026-12-02T10:00:00Z"), status_("ci/jenkins", "error", "2026-12-02T10:09:00Z")],
  });
  r.check("even when the latest is not listed first", later.state === "failure", JSON.stringify(later));

  const filtered = ci.summarizeChecks({ checkRuns: [run_("coverage", "completed", "failure"), run_("Test", "completed", "success")], statuses: [status_("bot/size", "failure")] }, ["test"]);
  r.check("«Solo questi controlli»: the others do not count, ignoring case", filtered.state === "success" && filtered.total === 1 && filtered.checks[0].name === "Test", JSON.stringify(filtered));
  r.check("a filter that matches nothing is no CI", ci.summarizeChecks({ checkRuns: [run_("build", "completed", "success")], statuses: [] }, ["deploy-check"]).state === "none");

  const openSuite = { status: "in_progress", conclusion: null, latest_check_runs_count: 2 };
  const needs = ci.summarizeChecks({ checkRuns: [run_("build", "completed", "success")], statuses: [], suites: [openSuite] });
  r.check("a suite still running may yet create the jobs that `needs` others: pending", needs.state === "pending", JSON.stringify(needs));
  const stuck = ci.summarizeChecks({ checkRuns: [run_("build", "completed", "success")], statuses: [], suites: [{ status: "queued", latest_check_runs_count: 0 }] });
  r.check("a suite queued for ever with no runs at all is left out", stuck.state === "success", JSON.stringify(stuck));
  r.check("with a filter, a running suite only matters while a named check has not shown up", ci.summarizeChecks({ checkRuns: [run_("test", "completed", "success")], statuses: [], suites: [openSuite] }, ["test"]).state === "success" && ci.summarizeChecks({ checkRuns: [run_("build", "completed", "success")], statuses: [], suites: [openSuite] }, ["test"]).state === "pending");
  r.check("more check runs than the pages read is still running", ci.summarizeChecks({ checkRuns: [run_("a", "completed", "success")], statuses: [], truncated: true }).state === "pending");
  r.check("a link that is not http(s) is dropped", ci.summarizeChecks({ checkRuns: [run_("x", "completed", "failure", "javascript:alert(1)")], statuses: [] }).failed[0].url === null);

  // --- what to do with a waiting push -----------------------------------------------
  const t0 = Date.parse("2026-12-02T10:00:00Z");
  const at = (minutes) => t0 + minutes * 60_000;
  const decide = (summary, minutes) => ci.decideCi({ summary, now: at(minutes), deadline: at(30), graceUntil: at(2) });
  r.check("green deploys", decide("success", 1) === "deploy");
  r.check("red is skipped, however early", decide("failure", 0) === "skip-failed");
  r.check("nothing reported waits through the grace", decide("none", 1) === "wait");
  r.check("and deploys without waiting after two minutes", decide("none", 2) === "deploy-no-checks" && decide("none", 29) === "deploy-no-checks");
  r.check("running waits until the time limit", decide("pending", 29) === "wait");
  r.check("and is skipped at it", decide("pending", 30) === "skip-timeout");
  r.check("GitHub not answering waits, and the limit keeps running", decide(null, 10) === "wait" && decide(null, 31) === "skip-timeout");
  r.check("the grace is two minutes", ci.CI_GRACE_MS === 120_000 && ci.CI_UNREADABLE_LIMIT === 3 && ci.CI_RECHECK_MS === 20_000);

  // --- GitHub's rate limit ----------------------------------------------------------
  const now = t0;
  r.check("a 403 with no requests left pauses until the reset", ci.rateLimitPause(403, { remaining: "0", reset: String((now + 600_000) / 1000), retryAfter: null }, now) === now + 600_000);
  r.check("never longer than an hour", ci.rateLimitPause(429, { remaining: "0", reset: String((now + 9e6) / 1000), retryAfter: null }, now) === now + 3600_000);
  r.check("retry-after wins", ci.rateLimitPause(403, { remaining: "10", reset: null, retryAfter: "30" }, now) === now + 30_000);
  r.check("a 403 with requests left is a refusal, not a limit", ci.rateLimitPause(403, { remaining: "4999", reset: null, retryAfter: null }, now) === null);
  r.check("a 404 is never a limit", ci.rateLimitPause(404, { remaining: "0", reset: null, retryAfter: null }, now) === null);

  // --- the row's record ----------------------------------------------------------------
  const fresh = ci.newCiState(new Date(t0), 30);
  r.check("a new wait has its limit and its grace", fresh.deadline === new Date(at(30)).toISOString() && fresh.graceUntil === new Date(at(2)).toISOString() && fresh.outcome === null && fresh.checkedAt === null, JSON.stringify(fresh));
  const back = ci.parseCiState(JSON.stringify({ ...fresh, state: "failure", failed: [{ name: "test", url: "javascript:x" }], outcome: "failed" }));
  r.check("it reads back, with only safe links", back?.state === "failure" && back.failed[0].url === null && back.outcome === "failed", JSON.stringify(back));
  r.check("garbage is no state", ci.parseCiState("{") === null && ci.parseCiState(null) === null && ci.parseCiState(JSON.stringify({ state: "x" })) === null);

  // --- the words ---------------------------------------------------------------------------
  r.check("the reason of a red CI names its checks", ci.ciSkipReason("failed", { failed: ["test", "lint"] }) === "La CI non è passata (test, lint)");
  r.check("many names are cut", ci.namesList(["a", "b", "c", "d", "e"]) === "a, b, c e altri 2" && ci.namesList(["a", "b", "c", "d"]) === "a, b, c e un altro");
  r.check("the reason of a timeout says how long", ci.ciSkipReason("timeout", { timeoutMin: 30 }) === "La CI non ha finito in 30 minuti");
  r.check("the reason of a refused token says what fixes it", ci.ciSkipReason("unreadable", {}).includes("Checks e Commit statuses"));
  r.check(
    "progress reads as checks done, in good Italian for one",
    ci.ciProgressText({ done: 3, total: 5, checkedAt: "x", state: "pending" }) === "3 controlli su 5 finiti" &&
      ci.ciProgressText({ done: 1, total: 5, checkedAt: "x", state: "pending" }) === "1 controllo su 5 finito" &&
      ci.ciProgressText({ done: 0, total: 1, checkedAt: "x", state: "pending" }) === "1 controllo in corso"
  );
  r.check("before the first read it says it is asking", ci.ciProgressText({ done: 0, total: 0, checkedAt: null, state: "pending" }).includes("Controllo"));
  r.check("a push superseded by a deploy says when, in the panel's zone", ci.supersededByDeploy(new Date("2026-12-02T13:10:00Z"), "Europe/Rome") === "Superato dal deploy delle 14:10", ci.supersededByDeploy(new Date("2026-12-02T13:10:00Z"), "Europe/Rome"));
  r.check("and by a push, which commit", ci.supersededByPush("def5678aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") === "Superato da def5678");

  await migration(r, repoRoot);
  return r.result();
}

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
  const sqlite = new SQLite(":memory:");
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  const dir = join(repoRoot, "lib", "db", "migrations");
  const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
  const m017 = await import(pathToFileURL(join(dir, "017-deployment-contract.ts")).href);
  const m066 = await import(pathToFileURL(join(dir, "066-ci-gate.ts")).href);
  try {
    await m001.up(db);
    await m017.up(db);
    await m066.up(db);
    let again = true;
    try {
      await m066.up(db);
    } catch {
      again = false;
    }
    r.check("migration 066 runs twice over the same store", again);
    const tables = await db.introspection.getTables();
    const cols = (name) => tables.find((t) => t.name === name)?.columns.map((c) => c.name) ?? [];
    r.check("projects gain ci_settings, deployments ci_state", cols("projects").includes("ci_settings") && cols("deployments").includes("ci_state"));
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_deployments_status'").all();
    r.check("and the waiter's index", indexes.length === 1);
  } finally {
    await db.destroy();
  }
}
