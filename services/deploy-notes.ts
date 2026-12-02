import { getDb, nowIso } from "@/lib/db";
import type { ProjectsTable } from "@/lib/db/schema";
import { getSetting } from "@/lib/settings";
import { isValidTimeZone } from "@/lib/cron";
import { panelBaseUrl } from "@/lib/panel-url";
import { redactValues } from "@/lib/redact";
import { environmentKindOf } from "@/lib/environments";
import { parseContractJson } from "@/lib/deploy-contract";
import { DEPLOY_PHASES, deployPhase, explainDeployError } from "@/lib/deploy-explain";
import { PANEL_AUTHOR } from "@/lib/project-notes";
import {
  dayAndTime,
  decideDeployNote,
  deployNoteUrgent,
  deployNotesSetting,
  deployOrigin,
  logTailForNote,
  noteForFailure,
  noteKindFor,
  parseNoteMeta,
  resolvedReply,
  type DeployNoteMeta,
} from "@/lib/deploy-notes";
import { buildLogPath } from "./build-logs";
import { openBuildEnv } from "./build-env";
import { tailLogFile } from "./log-file";
import { knownValues } from "./project-env";
import { createPanelNote, hasHumanNotes, pendingNoteOf, setNoteMeta, updateNote } from "./project-notes";

/**
 * A failed deploy, written down in the project's notes — the store half; the
 * rules and the text are lib/deploy-notes.ts.
 *
 * Called by the pipeline once a deploy has finished and its row says how
 * (`announce` in services/deploy-pipeline.ts). A failure opens a note signed
 * «RunPanel», or updates the one still open for the same environment; the
 * first deploy of the branch that works closes it. What the note copies from
 * the deploy — its error, the commit message, the last lines of its log — is
 * cleaned of every value the app receives first (`redactValues`): the note is
 * read by an assistant and travels in the project's exports. Never in the
 * activity log, like everything the panel does by itself.
 *
 * Never throws: a note that cannot be written is not a deploy that failed.
 */
export async function noteAfterDeploy(project: Pick<ProjectsTable, "id">, deploymentId: string, mode: "deploy" | "rebuild"): Promise<void> {
  try {
    await writeDeployNote(project.id, deploymentId, mode);
  } catch (err) {
    console.error(`[deploy-notes] Appunto del deploy ${deploymentId} non scritto:`, err);
  }
}

/** How much of the log is read: enough for its section markers, never the whole of a long build. */
const LOG_TAIL_LINES = 5_000;

async function writeDeployNote(projectId: string, deploymentId: string, mode: "deploy" | "rebuild"): Promise<void> {
  const db = await getDb();
  // Read again: the choice, a pin and the status are what they are now, not
  // what they were when the deploy started.
  const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
  if (!project) return;
  const environment = environmentKindOf(project) ?? "production";
  if (environment === "preview") return;

  const row = await db
    .selectFrom("deployments")
    .select(["status", "commit_sha", "commit_message", "error_message", "started_at", "finished_at"])
    .where("id", "=", deploymentId)
    .executeTakeFirst();
  if (!row || (row.status !== "running" && row.status !== "failed")) return;

  const failed = row.status === "failed";
  const log = failed ? await tailLogFile(buildLogPath(deploymentId), LOG_TAIL_LINES) : "";
  const explanation = failed ? explainDeployError(row.error_message, log) : null;
  const outcome = !failed ? "succeeded" : explanation?.code === "cancelled" ? "cancelled" : "failed";

  const origin = deployOrigin(project.id);
  const pending = await pendingNoteOf(project, origin);
  const setting = deployNotesSetting(project.deploy_notes);
  const action = decideDeployNote({
    setting,
    hasHumanNotes: outcome === "failed" && setting === "auto" ? await hasHumanNotes(project) : false,
    environment,
    outcome,
    branchDeploy: mode === "deploy" && !project.pinned_sha,
    pending: pending !== null,
  });
  if (action === "none") return;

  const zone = await panelZone();
  const when = (iso: string | null) => dayAndTime(new Date(iso ?? nowIso()), zone);
  const before = pending ? parseNoteMeta(pending.meta) : null;

  if (action === "close" && pending) {
    await updateNote(project, pending.note.id, { status: "done", reply: resolvedReply(row.commit_sha, when(row.finished_at)) }, PANEL_AUTHOR);
    if (before) await setNoteMeta(project, pending.note.id, JSON.stringify({ ...before, deploymentId, commit: row.commit_sha }));
    return;
  }
  if (!explanation) return;

  const failures = (before?.failures ?? 0) + 1;
  const firstAt = before?.firstAt || row.finished_at || row.started_at || nowIso();
  const meta: DeployNoteMeta = { deploymentId, commit: row.commit_sha, failures, firstAt, code: explanation.code };

  const secrets = await secretsOf(project, deploymentId);
  const clean = (text: string) => redactValues(text, secrets);
  // The phase it reached: the log up to its failure, whose own marker would say "failed".
  const failedAt = log.search(/^\s*=== .* FAILED/m);
  const phaseId = deployPhase(failedAt >= 0 ? log.slice(0, failedAt) : log);
  const kind = noteKindFor(explanation.code);
  const tail = logTailForNote(log);
  const body = noteForFailure({
    environment: environment === "staging" ? "staging" : "production",
    branch: project.source_type === "github" ? project.source_branch : null,
    commit: { sha: row.commit_sha, message: row.commit_message ? clean(row.commit_message) : null },
    phase: DEPLOY_PHASES.find((phase) => phase.id === phaseId)?.label ?? null,
    error: clean(row.error_message ?? "Deploy non riuscito"),
    title: explanation.title,
    hint: explanation.hint,
    kind,
    log: tail.length > 0 ? clean(tail.join("\n")).split("\n") : [],
    link: await deploysLink(project.id),
    failures,
    firstAt: when(firstAt),
  });
  // Production that had been online and is down now: first in the list, and
  // first for the assistant. Asked of the store only for production.
  const urgent = deployNoteUrgent({
    environment: environment === "staging" ? "staging" : "production",
    wasOnline: environment !== "staging" && (await hadVersionOnline(project.id)),
    serving: project.status === "running" || project.status === "error",
  });

  if (action === "update" && pending) {
    await updateNote(project, pending.note.id, { kind, body, ...(urgent ? { urgent: true } : {}) }, PANEL_AUTHOR);
    await setNoteMeta(project, pending.note.id, JSON.stringify(meta));
    return;
  }
  const created = await createPanelNote(project, { kind, body, urgent }, { origin, meta: JSON.stringify(meta) });
  if (!created.ok) console.warn(`[deploy-notes] ${project.slug}: appunto non aperto — ${created.error}`);
}

/**
 * Every value the deploy could have printed that must not leave it: the
 * app's variables, its databases' passwords, and the build arguments the
 * panel keeps sealed — the project's and the ones this deploy recorded.
 */
async function secretsOf(project: ProjectsTable, deploymentId: string): Promise<string[]> {
  const values = await knownValues(project.id);
  const db = await getDb();
  const recorded = await db.selectFrom("deployments").select("resolved_contract").where("id", "=", deploymentId).executeTakeFirst();
  for (const json of [project.builder_config, recorded?.resolved_contract ?? null]) {
    if (!json) continue;
    try {
      values.push(...Object.values(openBuildEnv(parseContractJson(json).buildEnv, project.id)));
    } catch {
      /* sealed with another panel's key: not a value this deploy could have used */
    }
  }
  return values;
}

/** Whether a deploy of the project ever worked: a version that ran, online now or replaced since. */
async function hadVersionOnline(projectId: string): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .selectFrom("deployments")
    .select("id")
    .where("project_id", "=", projectId)
    .where("status", "in", ["running", "superseded"])
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** The deploys tab of the project: the panel's address when it is set, the path otherwise. */
async function deploysLink(projectId: string): Promise<string> {
  const path = `/projects/${projectId}?tab=deployments`;
  const base = await panelBaseUrl().catch(() => null);
  return base ? `${base.origin}${path}` : path;
}

async function panelZone(): Promise<string> {
  const zone = await getSetting("timezone").catch(() => null);
  return zone && isValidTimeZone(zone) ? zone : "UTC";
}
