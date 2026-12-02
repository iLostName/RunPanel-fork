import { Kysely, sql } from "kysely";

/**
 * Moving a project to another server of the cluster (lib/project-move.ts,
 * services/project-move/).
 *
 * `project_moves` — one row per move, on each of the two servers:
 *   direction          'out' on the server it leaves, which drives the move;
 *                      'in' on the one it arrives at, which answers
 *   project_id         the project, with the same id on both servers. No
 *                      foreign key: the row outlives the project's on either
 *                      side (an arrival undone, a departure purged from the trash)
 *   project_name       what it was called, for the page and the log
 *   member_id          the other server of the move
 *   member_name        what it was called when the move started
 *   step               where the move is: check, prepare, window, export,
 *                      transfer, import, deploy, switch, dns, finish
 *   state              'running' | 'waiting' | 'paused' | 'done' | 'aborted' | 'failed'
 *   journal            JSON encrypted with the panel's key for this use
 *                      ("project-move"): the ids and names given on the other
 *                      side, the archive and its sha256, the DNS records as
 *                      they were, the maintenance and the settings as they
 *                      were, the options — what a resume or a rollback needs
 *   bytes_total, bytes_sent   the archive, for the progress of the transfer
 *                      (floats, like the trash's: gigabytes, a number on both drivers)
 *   downtime_started_at, downtime_ended_at   the maintenance the move cost
 *   error              why it stopped, in words
 *   started_by         the account that started it — no foreign key
 *   started_at, heartbeat_at, finished_at
 *
 * One move under way per project: a partial unique index on the rows not
 * finished, the same statement on SQLite and Postgres (as
 * 041-project-tasks.ts does for the runs of a task).
 *
 * `projects.move_id` — the move under way, on both sides; NULL otherwise.
 * While it is set the guards answer 409 «Il progetto si sta spostando» to
 * everything but reading it and the move's own routes.
 *
 * The backup the move takes is a run like any other with trigger 'move':
 * `backup_runs.trigger` is text and needs nothing here.
 *
 * Every step checks first, so the migration runs again over a store that
 * already has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const tables = await db.introspection.getTables();
  const columns = new Set(tables.find((t) => t.name === "projects")?.columns.map((c) => c.name) ?? []);
  if (!columns.has("move_id")) {
    await db.schema.alterTable("projects").addColumn("move_id", "text").execute();
  }

  await db.schema
    .createTable("project_moves")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("direction", "text", (col) => col.notNull())
    .addColumn("project_id", "text", (col) => col.notNull())
    .addColumn("project_name", "text", (col) => col.notNull())
    .addColumn("member_id", "text", (col) => col.notNull())
    .addColumn("member_name", "text", (col) => col.notNull())
    .addColumn("step", "text", (col) => col.notNull())
    .addColumn("state", "text", (col) => col.notNull())
    .addColumn("journal", "text")
    .addColumn("bytes_total", "double precision")
    .addColumn("bytes_sent", "double precision")
    .addColumn("downtime_started_at", "text")
    .addColumn("downtime_ended_at", "text")
    .addColumn("error", "text")
    .addColumn("started_by", "text")
    .addColumn("started_at", "text", (col) => col.notNull())
    .addColumn("heartbeat_at", "text", (col) => col.notNull())
    .addColumn("finished_at", "text")
    .execute();

  // One move under way per project, whichever way it goes.
  await db.schema
    .createIndex("idx_project_moves_one_active")
    .ifNotExists()
    .unique()
    .on("project_moves")
    .column("project_id")
    .where(sql.ref("finished_at"), "is", null)
    .execute();
  // The project page asks for its moves, newest first.
  await db.schema
    .createIndex("idx_project_moves_project")
    .ifNotExists()
    .on("project_moves")
    .columns(["project_id", "started_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("idx_project_moves_project").ifExists().execute();
  await db.schema.dropIndex("idx_project_moves_one_active").ifExists().execute();
  await db.schema.dropTable("project_moves").ifExists().execute();
  await db.schema.alterTable("projects").dropColumn("move_id").execute();
}
