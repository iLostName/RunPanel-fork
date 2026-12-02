import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * The rule that decides whether a green dot is a lie.
 *
 * `projects.status` used to be believed forever: the panel wrote it when it
 * started something and nothing ever came back to check, so a project whose
 * process died — or whose whole host went down with the panel — kept reporting
 * itself as running. The sweep in `services/status-reconcile.ts` fixes that,
 * and everything that could make the fix worse than the bug lives in this one
 * pure function: overwriting a status that a deploy owns, or flipping every
 * project to Stopped because one `pm2 jlist` came back empty.
 */
export const meta = { name: "status-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("status-unit");

  const { isReconcilable, reconciledStatus, projectControlText, serviceControlText, statusMeta, displayStatus } = await import(
    pathToFileURL(join(repoRoot, "lib", "status.ts")).href
  );

  // --- an app that sleeps ---------------------------------------------------------
  const asleep = { status: "stopped", asleep_since: "2026-12-02T10:00:00.000Z" };
  r.check("an app stopped by its sleep reads as asleep", displayStatus(asleep) === "sleeping" && statusMeta(displayStatus(asleep)).label === "Dormiente");
  r.check("with a moon and no alarm", statusMeta("sleeping").tone === "neutral" && statusMeta("sleeping").icon === "solar:moon-sleep-linear" && !statusMeta("sleeping").active);
  r.check("from the API's spelling too", displayStatus({ status: "stopped", asleepSince: "2026-12-02T10:00:00.000Z" }) === "sleeping");
  r.check("a stop by hand is still a stop", displayStatus({ status: "stopped", asleep_since: null }) === "stopped" && displayStatus({ status: "stopped" }) === "stopped");
  r.check("only a stopped row can sleep", displayStatus({ status: "running", asleep_since: "2026-12-02T10:00:00.000Z" }) === "running" && displayStatus({ status: "deploying", asleepSince: "x" }) === "deploying");
  r.check("the store never holds it, so nothing reconciles it", isReconcilable("sleeping") === false);

  // --- how it reads -----------------------------------------------------------
  r.check("a server that does not answer has its own label, not a stopped one", statusMeta("unreachable").label === "Non raggiungibile" && statusMeta("unreachable").tone === "danger");
  r.check("an unreachable row is never reconciled", isReconcilable("unreachable") === false);
  r.check("a status nothing knows reads as unknown, not as stopped", statusMeta("chi lo sa").label === "Sconosciuto" && statusMeta("chi lo sa").tone === "neutral");
  r.check("an inherited property name is not a status", statusMeta("toString").label === "Sconosciuto");
  r.check("a known status keeps its label", statusMeta("stopped").label === "Fermo" && statusMeta("running").label === "In esecuzione");
  // A push waiting for its CI, and one that was not deployed (lib/ci-gate.ts).
  r.check("a push waiting for its CI reads as such, in progress", statusMeta("waiting").label === "In attesa della CI" && statusMeta("waiting").tone === "warning" && statusMeta("waiting").active === true);
  r.check("a push not deployed reads as skipped, neutral", statusMeta("skipped").label === "Saltato" && statusMeta("skipped").tone === "neutral");
  for (const action of ["start", "stop", "restart"]) {
    const text = serviceControlText(action);
    r.check(`the outcome of "${action}" does not show the API token`, !text.done.includes(action) && !text.failed.includes(action), JSON.stringify(text));
    const project = projectControlText(action);
    r.check(`a project's "${action}" reads as a project and hides the token too`, project.done.startsWith("Progetto") && !project.done.includes(action) && !project.failed.includes(action), JSON.stringify(project));
  }

  // --- which rows may be touched at all ------------------------------------
  r.check("a running row is reconcilable", isReconcilable("running") === true);
  r.check("a stopped row is reconcilable", isReconcilable("stopped") === true);
  // The deploy queue owns the row while it works, and `error` means the deploy
  // failed while the previous process kept running — neither answer here can
  // say that, so both would erase it.
  r.check("a deploying row is left to the queue", isReconcilable("deploying") === false);
  r.check("an error row keeps its outcome", isReconcilable("error") === false);
  r.check("an unknown status is not touched", isReconcilable("chi lo sa") === false);

  // --- coming up is written straight away ----------------------------------
  //
  // A driver reporting a process as running has just seen it. This is the
  // direction that fixes a boot where autostart brought everything back and
  // the column still said stopped.
  r.check(
    "a stopped row seen running is corrected on the first sighting",
    reconciledStatus("stopped", true, undefined) === "running"
  );
  r.check(
    "a running row seen running is left alone",
    reconciledStatus("running", true, undefined) === null
  );
  r.check(
    "and no write is invented when it was already running last time",
    reconciledStatus("running", true, true) === null
  );

  // --- going down has to be confirmed --------------------------------------
  //
  // The single most important pair in this file. `pm2 jlist` answers with an
  // empty listing when it fails mid-write, and Docker is still restarting its
  // own containers for the first half-minute after a reboot: acting on one
  // reading would paint the whole panel red and undo it a sweep later.
  r.check(
    "one sighting of a dead process is not enough to write it down",
    reconciledStatus("running", false, undefined) === null
  );
  r.check(
    "two agreeing sightings are",
    reconciledStatus("running", false, false) === "stopped"
  );
  r.check(
    "a sighting that contradicts the previous one waits for the next",
    reconciledStatus("running", false, true) === null
  );
  r.check(
    "a stopped row seen stopped needs no write",
    reconciledStatus("stopped", false, false) === null
  );

  // --- the states the sweep must never overwrite ---------------------------
  for (const [status, observed, previous] of [
    ["deploying", false, false],
    ["deploying", true, true],
    ["error", false, false],
    ["error", true, true],
  ]) {
    r.check(
      `a ${status} row is never rewritten (seen ${observed ? "up" : "down"})`,
      reconciledStatus(status, observed, previous) === null,
      String(reconciledStatus(status, observed, previous))
    );
  }

  return r.result();
}
