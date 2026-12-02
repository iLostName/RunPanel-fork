import { createReporter } from "../harness.mjs";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Nothing restarts, deploys, checks or backs up a project in the trash.
 *
 * A project in the trash keeps its row — that is what keeps its port, slug and
 * names taken and lets «Ripristina» put it back — so every read of the whole
 * `projects` or `services` table would find it, and a job that forgot would
 * start it again with nobody seeing. Three defences (lib/trash.ts): its
 * switches are off, the guards answer 410, and this. It walks `services/`,
 * `app/api/` and `lib/` and requires every read of those tables that is not
 * pinned to one row by its id to say `trashed_at` — or to be one of the few
 * that must see the trash, each marked `// The trash too:` with why, and
 * counted here per file, so a new one is a visible edit.
 *
 * Then the jobs that reach the projects through another table — the tasks,
 * the cron checks, the CI wait, the badges, the bot — each named here with
 * what it must do, and required to say `trashed_at` somewhere.
 */
export const meta = { name: "trash-coverage-unit", needsDocker: false, drivers: [], standalone: true };

/** Reads that must see the trash, per file: how many, and why. */
const SEES_TRASH = new Map([
  // Volumes and images of the trash are not orphans: the clean-up must know their projects.
  ["services/docker/gc.ts", 2],
  // Ports stay taken while a project waits in the trash: nginx may not proxy a name to one.
  ["services/proxy/index.ts", 2],
  // A new database or project may not take a port, a name or a slug that waits in the trash.
  // (The name checks read `trashed_at` themselves, to say «è nel cestino».)
  ["app/api/services/route.ts", 2],
  ["services/project-copy.ts", 2],
  ["services/catalog/install.ts", 1],
  ["services/previews.ts", 1],
  // A staging in the trash still holds production's one place for a staging, and joins its entry.
  ["services/environments.ts", 2],
  // The purge of a project takes the databases that went into the trash with it.
  ["services/project-delete.ts", 1],
  // A project's history waits in the trash with it: its metrics go with its purge, not before.
  ["services/metrics/store.ts", 2],
  // An upload names a project by slug; its guard answers 410 for one in the trash.
  ["app/api/upload/route.ts", 1],
  // The activity log names what an entry is about, in the trash or not.
  ["lib/audit.ts", 2],
  // A notification about something in the trash is about it: «domani si elimina».
  ["services/notify/center.ts", 2],
  // A GitHub account still used by a project in the trash is still in use: restoring needs it.
  ["services/github-accounts.ts", 1],
  // Recovery at boot of a journal left open: a project in the trash has its files too.
  ["services/project-mounts.ts", 1],
  ["services/project-repo.ts", 1],
  ["services/service-mounts.ts", 1],
  // Build arguments sealed once, at boot: the trash's are sealed too.
  ["services/build-env.ts", 1],
  // A rename of every service's network aliases: a database in the trash keeps its names.
  ["services/service-rename.ts", 1],
  // Whether the panel's own store is one of the databases: the trash's are still databases.
  ["services/backup/panel-store.ts", 1],
]);

/** The trash's own work reads the rows it holds, by the ids of its entries. */
const OWN = "services/trash/";

/**
 * Jobs and public entry points that reach a project through another table,
 * or by an id nobody guarded: each must say `trashed_at`.
 */
const MUST_KNOW = new Map([
  ["services/tasks/scheduler.ts", "a task of a project in the trash does not run"],
  ["services/heartbeats/watch.ts", "a cron check of a project in the trash stays alive and does not go down for it"],
  ["services/heartbeats/views.ts", "the Cron page marks the checks of a project in the trash"],
  ["services/ci-gate.ts", "a push waiting for its CI is closed when its project is in the trash"],
  ["services/auto-deploy.ts", "no automatic deploy of a project in the trash"],
  ["services/deploy-queue.ts", "the queue claims no project in the trash, whoever asked"],
  ["services/project-restart.ts", "nothing starts a project in the trash again, but its restore"],
  ["services/project-actions.ts", "the bot and the buttons act on no project in the trash"],
  ["services/badges/store.ts", "the badges of a project in the trash answer the 404 of one switched off"],
  ["services/sleep/sweeper.ts", "a project in the trash is never put to sleep"],
  ["services/sleep/index.ts", "a project in the trash never wakes"],
  ["app/api/webhooks/wake/route.ts", "a project in the trash never wakes"],
  ["app/api/webhooks/github/[projectId]/route.ts", "a push to a project in the trash is ignored"],
  ["services/traffic/store.ts", "the traffic of a project in the trash is not collected"],
  ["services/telegram-bot/updates.ts", "/stato, /log and /deploy never see the trash"],
  ["services/host-security/probe.ts", "the security check expects no port of a project in the trash"],
  ["services/backup/runner.ts", "a project in the trash is skipped by the backups, like one that is gone"],
  ["services/project-env.ts", "a ${{ db.… }} reference to a database in the trash says so"],
  ["services/service-injection.ts", "a database in the trash gives its project no variable"],
  ["services/proxy/index.ts", "nginx serves no name of a project in the trash"],
  ["services/uptime/checker.ts", "a project in the trash is not checked"],
  ["services/status-page/snapshot.ts", "the status page does not show a project in the trash"],
]);

const MARKER = "// The trash too:";
const START = /selectFrom\(\s*(\[[^\]]*\]|"(?:projects|services)(?: as \w+)?")/g;
const PINNED = /\.where\(\s*"(?:\w+\.)?id"\s*,\s*"="/;

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** From `selectFrom(` to the call that runs it, or to the end of the statement. */
function chainAt(text, index) {
  const rest = text.slice(index);
  const exec = rest.search(/\.(execute|executeTakeFirst|executeTakeFirstOrThrow|stream)\(\)/);
  const semi = rest.indexOf(";");
  const stop = exec >= 0 && (semi < 0 || exec < semi) ? exec : semi < 0 ? rest.length : semi;
  return rest.slice(0, stop);
}

export function wholeTableReads(text) {
  const reads = [];
  for (const m of text.matchAll(START)) {
    if (m[1].startsWith("[") && !/"(projects|services)\b/.test(m[1])) continue;
    const chain = chainAt(text, m.index);
    if (PINNED.test(chain)) continue;
    reads.push({
      line: text.slice(0, m.index).split("\n").length,
      filtered: chain.includes("trashed_at"),
      marked: chain.includes(MARKER),
      chain,
    });
  }
  return reads;
}

export async function run({ repoRoot }) {
  const r = createReporter("trash-coverage-unit");

  // --- the reader itself --------------------------------------------------------------
  {
    const sample = [
      'db.selectFrom("projects").selectAll().execute();',
      'db.selectFrom("projects").select("id").where("id", "=", x).executeTakeFirst();',
      'db.selectFrom("services as s").select("s.id").where("s.trashed_at", "is", null).execute();',
      'db.selectFrom("projects")\n  // The trash too: ports stay taken.\n  .select("port")\n  .execute();',
      'db.selectFrom("deployments").selectAll().execute();',
      'db.selectFrom(["projects", "services"]).selectAll().execute();',
    ].join("\n");
    const found = wholeTableReads(sample);
    r.check(
      "a read of the whole table is found, one pinned by its id is not, nor another table",
      found.length === 4 && found.map((read) => read.line).join() === "1,3,4,9",
      JSON.stringify(found.map((read) => read.line))
    );
    r.check("a filter and a marker are told apart", !found[0].filtered && found[1].filtered && found[2].marked && !found[3].filtered && !found[3].marked);
  }

  const files = [
    ...sources(join(repoRoot, "services")),
    ...sources(join(repoRoot, "app", "api")),
    ...sources(join(repoRoot, "lib")).filter((file) => !file.includes(`${sep}db${sep}migrations${sep}`)),
  ];
  r.check("files are read", files.length > 300, String(files.length));

  const unfiltered = [];
  const marks = new Map();
  let reads = 0;
  for (const file of files) {
    const rel = relative(repoRoot, file).split(sep).join("/");
    if (rel.startsWith(OWN)) continue;
    const text = readFileSync(file, "utf8");
    for (const read of wholeTableReads(text)) {
      reads += 1;
      if (read.filtered) continue;
      if (read.marked) {
        marks.set(rel, (marks.get(rel) ?? 0) + 1);
        continue;
      }
      unfiltered.push(`${rel}:${read.line}`);
    }
  }
  r.check("the reads of the whole tables are found", reads > 60, String(reads));
  r.check(
    "every read of the whole of projects or services skips the trash, or says why it sees it",
    unfiltered.length === 0,
    unfiltered.join(", ")
  );

  const unlisted = [...marks].filter(([rel, count]) => SEES_TRASH.get(rel) !== count).map(([rel, count]) => `${rel} (${count}, listed ${SEES_TRASH.get(rel) ?? 0})`);
  r.check("the reads that see the trash are exactly the listed ones", unlisted.length === 0, unlisted.join(", "));
  const stale = [...SEES_TRASH.keys()].filter((rel) => !marks.has(rel));
  r.check("and every listed one still has them", stale.length === 0, stale.join(", "));

  // --- the jobs that come through another table ---------------------------------------
  const blind = [];
  for (const [rel, why] of MUST_KNOW) {
    let text = "";
    try {
      text = readFileSync(join(repoRoot, ...rel.split("/")), "utf8");
    } catch {
      blind.push(`${rel} (missing)`);
      continue;
    }
    if (!/trashed_at|\.trashed\b/.test(text)) blind.push(`${rel}: ${why}`);
  }
  r.check("every job that reaches a project another way knows the trash", blind.length === 0, blind.join(" | "));

  return r.result();
}
