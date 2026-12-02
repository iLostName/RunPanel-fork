import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * A failed deploy written down as a note, the rules (lib/deploy-notes.ts):
 * when a note opens, is updated, closes or does not happen; which causes are
 * fixed in the panel rather than in the code; the text, with its phase,
 * commit, error, log and link, and its length. And migration 069 twice over
 * the same store.
 */
export const meta = { name: "deploy-notes-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("deploy-notes-unit");
  const notes = await import(pathToFileURL(join(repoRoot, "lib", "deploy-notes.ts")).href);
  const { NOTE_BODY_MAX } = await import(pathToFileURL(join(repoRoot, "lib", "project-notes.ts")).href);

  // --- the setting ---------------------------------------------------------------------
  r.check("NULL is automatic, 1 always, 0 never", notes.deployNotesSetting(null) === "auto" && notes.deployNotesSetting(1) === "on" && notes.deployNotesSetting(0) === "off");
  r.check("and back", notes.deployNotesColumn("auto") === null && notes.deployNotesColumn("on") === 1 && notes.deployNotesColumn("off") === 0);
  r.check("automatic is on only with a note a person wrote", notes.deployNotesEnabled("auto", true) && !notes.deployNotesEnabled("auto", false));
  r.check("always and never mean it", notes.deployNotesEnabled("on", false) && !notes.deployNotesEnabled("off", true));

  // --- the decision --------------------------------------------------------------------
  const base = { setting: "auto", hasHumanNotes: true, environment: "production", outcome: "failed", branchDeploy: true, pending: false };
  const decide = (over) => notes.decideDeployNote({ ...base, ...over });
  r.check("a failure opens a note", decide({}) === "create");
  r.check("one more while it is open updates it", decide({ pending: true }) === "update");
  r.check("staging opens its own", decide({ environment: "staging" }) === "create");
  r.check("a preview never", decide({ environment: "preview" }) === "none" && decide({ environment: "preview", outcome: "succeeded", pending: true }) === "none");
  r.check("a cancelled deploy never", decide({ outcome: "cancelled" }) === "none" && decide({ outcome: "cancelled", pending: true }) === "none");
  r.check("automatic, in a project nobody wrote a note in: none", decide({ hasHumanNotes: false }) === "none");
  r.check("«Sempre»: even there", decide({ setting: "on", hasHumanNotes: false }) === "create");
  r.check("«Mai»: never, not even an update", decide({ setting: "off" }) === "none" && decide({ setting: "off", pending: true }) === "none");
  r.check("a deploy of the branch that works closes it", decide({ outcome: "succeeded", pending: true }) === "close");
  r.check("whatever the setting says now", decide({ outcome: "succeeded", pending: true, setting: "off" }) === "close");
  r.check("a rebuild or a commit held does not", decide({ outcome: "succeeded", pending: true, branchDeploy: false }) === "none");
  r.check("a success with nothing open does nothing", decide({ outcome: "succeeded" }) === "none");

  // --- urgent: production went down ----------------------------------------------------------
  const urgent = (over) => notes.deployNoteUrgent({ environment: "production", wasOnline: true, serving: false, ...over });
  r.check("production that had a version online and serves nothing now is urgent", urgent({}) === true);
  r.check("a project whose very first deploy fails is not: nothing that worked went down", urgent({ wasOnline: false }) === false);
  r.check("nor one still serving, the previous version back or never stopped", urgent({ serving: true }) === false);
  r.check("nor staging", urgent({ environment: "staging" }) === false);

  // --- which kind ------------------------------------------------------------------------
  for (const code of ["env-unresolved", "env-missing", "repo-access", "branch-missing", "start-command-missing", "out-of-memory", "no-source", "app-folder-missing"]) {
    r.check(`${code} is fixed in the panel: a «Nota»`, notes.noteKindFor(code) === "note");
  }
  for (const code of ["install-failed", "build-failed", "docker-build-failed", "health-no-answer", "health-wrong-status", "no-package-json", "unknown"]) {
    r.check(`${code} is fixed in the code: «Da sistemare»`, notes.noteKindFor(code) === "fix");
  }

  // --- the origin ------------------------------------------------------------------------
  r.check("a deploy note's origin names the project that failed", notes.deployOrigin("abc") === "deploy:abc" && notes.originKind("deploy:abc") === "deploy" && notes.originKind(null) === null);
  const meta = notes.parseNoteMeta(JSON.stringify({ deploymentId: "d1", commit: "abc", failures: 3, firstAt: "2026-12-02T09:12:00.000Z", code: "install-failed" }));
  r.check("what it knows is read back", meta?.failures === 3 && meta.deploymentId === "d1" && meta.code === "install-failed");
  r.check("and nothing from something unreadable", notes.parseNoteMeta("{") === null && notes.parseNoteMeta(null) === null && notes.parseNoteMeta("{}") === null);

  // --- the text --------------------------------------------------------------------------
  const log = [
    "=== Deploy started ===",
    "--- Building ---",
    ...Array.from({ length: 40 }, (_, i) => `line ${i}`),
    "npm error code ERESOLVE",
    "=== Deploy FAILED: Build failed ===",
    "Stack: Error: Build failed",
    "    at runDeploy (deploy-pipeline.ts:1)",
  ].join("\n");
  const tail = notes.logTailForNote(log);
  r.check("the log's last 30 lines before the failure", tail.length === 30 && tail[tail.length - 1] === "npm error code ERESOLVE" && !tail.some((line) => line.includes("Stack")), tail.slice(-3).join(" | "));
  r.check("a long line is cut", notes.logTailForNote("x".repeat(5000))[0].length <= 300);
  const at = notes.dayAndTime(new Date("2026-12-02T09:12:00Z"), "Europe/Rome");
  r.check("the date the Italian way, in the panel's zone", at === "2 dic alle 10:12", at);

  const input = {
    environment: "production",
    branch: "main",
    commit: { sha: "def5678aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", message: "Bump the deps\n\nwith a body" },
    phase: "Installo e compilo",
    error: "Build failed",
    title: "Installazione delle dipendenze non riuscita",
    hint: "Di solito è un lockfile non allineato.",
    kind: "fix",
    log: tail,
    link: "https://panel.example.it/projects/p1?tab=deployments",
    failures: 3,
    firstAt: at,
  };
  const body = notes.noteForFailure(input);
  r.check("the title is the first line", body.split("\n")[0] === "Il deploy non riesce: Installazione delle dipendenze non riuscita", body.split("\n")[0]);
  r.check("environment and branch", body.includes("Ambiente: produzione · branch main"));
  r.check("commit and its first line", body.includes("Commit: def5678 — Bump the deps with a body"));
  r.check("the phase", body.includes("Fase: Installo e compilo"));
  r.check("the error and the suggestion", body.includes("Errore: Build failed") && body.includes("Suggerimento: Di solito è un lockfile non allineato."));
  r.check("the log", body.includes("Ultime righe del log:") && body.includes("npm error code ERESOLVE"));
  r.check("the link", body.includes("Deploy: https://panel.example.it/projects/p1?tab=deployments"));
  r.check("the count", body.includes("3 tentativi falliti dal 2 dic alle 10:12."), body.slice(-120));
  r.check("one failure says when", notes.noteForFailure({ ...input, failures: 1 }).includes("Fallito il 2 dic alle 10:12."));
  const panel = notes.noteForFailure({ ...input, kind: "note", title: "Una variabile non si risolve" });
  r.check("a cause of the panel says so", panel.split("\n")[2] === "Da sistemare nel pannello, non nel codice.", panel.split("\n").slice(0, 3).join(" | "));
  r.check("staging is named", notes.noteForFailure({ ...input, environment: "staging", branch: "staging" }).includes("Ambiente: staging · branch staging"));
  const huge = notes.noteForFailure({ ...input, log: Array.from({ length: 30 }, () => "y".repeat(299)), error: "e".repeat(3000) });
  r.check("never past 6,000 characters, under a note's limit", huge.length <= notes.DEPLOY_NOTE_MAX && notes.DEPLOY_NOTE_MAX < NOTE_BODY_MAX, String(huge.length));
  r.check("the log gives way first, the link and the count stay", huge.includes("Deploy: https://panel.example.it") && huge.includes("3 tentativi falliti"));
  r.check("the reply when it works again", notes.resolvedReply("def5678aaaa", "2 dic alle 11:03") === "Risolto: il deploy di def5678 è riuscito il 2 dic alle 11:03.");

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
  const m057 = await import(pathToFileURL(join(dir, "057-project-notes.ts")).href);
  const m069 = await import(pathToFileURL(join(dir, "069-deploy-notes.ts")).href);
  try {
    await m001.up(db);
    await m057.up(db);
    await m069.up(db);
    let again = true;
    try {
      await m069.up(db);
    } catch {
      again = false;
    }
    r.check("migration 069 runs twice over the same store", again);
    const tables = await db.introspection.getTables();
    const cols = (name) => tables.find((t) => t.name === name)?.columns.map((c) => c.name) ?? [];
    r.check("notes gain origin and origin_meta, projects deploy_notes", cols("project_notes").includes("origin") && cols("project_notes").includes("origin_meta") && cols("projects").includes("deploy_notes"));
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'project_notes_project_origin'").all();
    r.check("and the lookup's index", indexes.length === 1);
  } finally {
    await db.destroy();
  }
}
