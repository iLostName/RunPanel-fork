import { createReporter } from "../harness.mjs";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTs } from "../ts-modules.mjs";

/**
 * The history of the variables, without a server (lib/env-history.ts): what
 * changed between two lists, which versions go when there are too many or
 * they weigh too much, the "stato iniziale" a first change records, and the
 * values the panel cannot read, kept as they were.
 *
 * And two things about the store: migration 070, twice over the same store,
 * with its numbers unique per list and its rows gone with their project or
 * group; and the sources — `services/env-writes.ts` is the only file that
 * writes `env_vars`, `env_group_vars` and `preview_env_vars`, so no write can
 * skip the history.
 *
 * The routes, the permissions and the encryption are the `env-history` suite.
 */
export const meta = { name: "env-history-unit", needsDocker: false, drivers: [], standalone: true };

const TABLES = ["env_vars", "env_group_vars", "preview_env_vars"];
const WRITER = "services/env-writes.ts";
const KYSELY_WRITE = new RegExp(`\\.(insertInto|deleteFrom|updateTable|replaceInto|mergeInto)\\(\\s*["'\`](${TABLES.join("|")})["'\`]`, "g");
const SQL_WRITE = new RegExp(`\\b(insert\\s+(?:or\\s+\\w+\\s+)?into|delete\\s+from|update|replace\\s+into|truncate(?:\\s+table)?)\\s+["'\`]?(${TABLES.join("|")})\\b`, "gi");

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

export async function run({ repoRoot }) {
  const r = createReporter("env-history-unit");
  const h = await loadTs(repoRoot, "lib", "env-history.ts");
  const env = await loadTs(repoRoot, "lib", "environments.ts");
  const v = (key, value) => ({ key, value });
  const s = (key, sealed) => ({ key, sealed });

  // --- the snapshot ----------------------------------------------------------------
  {
    const list = [v("B", "due"), s("C", "Y2lmcmF0bw=="), v("A", "uno\nriga \"due\" ${{ shared.x.Y }}")];
    const text = h.encodeSnapshot(list);
    const back = h.decodeSnapshot(text);
    r.check("a snapshot reads back as the list it was", JSON.stringify(back) === JSON.stringify([list[2], list[0], list[1]]), JSON.stringify(back));
    r.check("in order of name, whatever order it came in", h.encodeSnapshot([...list].reverse()) === text);
    r.check("a value the panel could not read stays the ciphertext it was", back?.[2]?.sealed === "Y2lmcmF0bw==" && !("value" in (back?.[2] ?? {})));
    r.check("an empty list is a list", JSON.stringify(h.decodeSnapshot(h.encodeSnapshot([]))) === "[]");
    for (const [label, text] of [
      ["text that is not JSON", "{"],
      ["another version of the shape", JSON.stringify({ v: 2, vars: [] })],
      ["a list without names", JSON.stringify({ v: 1, vars: [{ value: "x" }] })],
      ["a name twice", JSON.stringify({ v: 1, vars: [{ key: "A", value: "1" }, { key: "A", value: "2" }] })],
      ["an entry with both a value and a ciphertext", JSON.stringify({ v: 1, vars: [{ key: "A", value: "1", sealed: "x" }] })],
      ["an entry with neither", JSON.stringify({ v: 1, vars: [{ key: "A" }] })],
    ]) {
      r.check(`${label} is no snapshot`, h.decodeSnapshot(text) === null);
    }
  }

  // --- what changed -------------------------------------------------------------------
  {
    const before = [v("KEEP", "1"), v("EDIT", "old"), v("DROP", "x"), s("LOCKED", "c1")];
    const after = [v("KEEP", "1"), v("EDIT", "new"), v("NEW", "y"), s("LOCKED", "c1")];
    const diff = h.versionDiff(before, after);
    r.check("added, removed and changed, by name", JSON.stringify(diff) === JSON.stringify({ added: ["NEW"], removed: ["DROP"], changed: ["EDIT"] }), JSON.stringify(diff));
    r.check("an unreadable value put back as the same ciphertext has not changed", !diff.changed.includes("LOCKED"));
    r.check("another ciphertext has", h.versionDiff([s("L", "c1")], [s("L", "c2")]).changed.join() === "L");
    r.check("a readable value in place of an unreadable one has", h.versionDiff([s("L", "c1")], [v("L", "c1")]).changed.join() === "L");
    r.check("the same list changes nothing", !h.hasChanges(h.versionDiff(before, [...before].reverse())));
    r.check("an empty value is a value", h.versionDiff([v("A", "")], [v("A", "x")]).changed.join() === "A" && h.versionDiff([], [v("A", "")]).added.join() === "A");

    // The rule of the promote's comparison (lib/environments.ts), on readable values.
    const asRecord = (list) => Object.fromEntries(list.filter((e) => "value" in e).map((e) => [e.key, e.value]));
    const readableBefore = before.filter((e) => "value" in e);
    const readableAfter = after.filter((e) => "value" in e);
    const theirs = env.diffVariables(asRecord(readableAfter), asRecord(readableBefore));
    const mine = h.versionDiff(readableBefore, readableAfter);
    const flat = (list, kind) => list.filter((d) => d.change === kind).map((d) => d.key).sort().join();
    r.check(
      "the same rule as diffVariables",
      flat(theirs, "added") === mine.added.join() && flat(theirs, "removed") === mine.removed.join() && flat(theirs, "changed") === mine.changed.join(),
      JSON.stringify({ theirs, mine })
    );

    r.check("a line of the list", h.changeSummary({ added: ["A", "B"], removed: ["C"], changed: ["D", "E", "F"] }) === "2 aggiunte, 1 tolta, 3 cambiate");
    r.check("one of each, singular", h.changeSummary({ added: ["A"], removed: [], changed: ["D"] }) === "1 aggiunta, 1 cambiata");
    r.check("and nothing", h.changeSummary({ added: [], removed: [], changed: [] }) === "nessuna modifica");
    r.check("versions are counted", h.versionsCount(1) === "1 versione" && h.versionsCount(12) === "12 versioni");
  }

  // --- what a reader sees -----------------------------------------------------------------
  {
    const before = [v("EDIT", "old"), v("DROP", "gone"), s("LOCKED", "c1")];
    const after = [v("EDIT", "new"), v("NEW", "fresh"), s("LOCKED", "c2")];
    const masked = h.changeViews(before, after, false);
    r.check(
      "in order: added, changed, removed",
      masked.map((c) => `${c.change}:${c.key}`).join() === "added:NEW,changed:EDIT,changed:LOCKED,removed:DROP",
      JSON.stringify(masked)
    );
    r.check("masked unless revealed, null where there was nothing", masked.every((c) => [c.before, c.after].every((x) => x === null || x === h.MASK)) && masked[0].before === null && masked[3].after === null);
    r.check("no value leaves masked", !JSON.stringify(masked).includes("old") && !JSON.stringify(masked).includes("c1"));
    const open = h.changeViews(before, after, true);
    const edit = open.find((c) => c.key === "EDIT");
    r.check("revealed, before and after", edit?.before === "old" && edit?.after === "new", JSON.stringify(edit));
    const locked = open.find((c) => c.key === "LOCKED");
    r.check("an unreadable value is said, never shown — not even its ciphertext", locked?.before === null && locked?.after === null && locked?.unreadable?.join() === "before,after", JSON.stringify(locked));
    const unknown = h.changeViews(null, after, true, { added: ["NEW"], removed: ["DROP"], changed: ["EDIT"] });
    r.check(
      "with the version before gone, the names it recorded and the new values",
      unknown.map((c) => `${c.change}:${c.key}:${c.before}:${c.after}`).join() === "added:NEW:null:fresh,changed:EDIT:null:new,removed:DROP:null:null",
      JSON.stringify(unknown)
    );
  }

  // --- what a write records ---------------------------------------------------------------
  {
    const was = [v("A", "1")];
    const now = [v("A", "2")];
    r.check("nothing changed, nothing recorded", h.planVersions(null, was, was, "edit").length === 0 && h.planVersions(4, was, was, "restore").length === 0);
    const first = h.planVersions(null, was, now, "edit");
    r.check(
      "the first change of a list that had variables records them first, as the initial state",
      first.map((p) => `${p.seq}:${p.reason}`).join() === "1:initial,2:edit" && JSON.stringify(first[0].list) === JSON.stringify(was) && !h.hasChanges(first[0].changes),
      JSON.stringify(first)
    );
    r.check("…then the change, with what it changed", JSON.stringify(first[1].list) === JSON.stringify(now) && first[1].changes.changed.join() === "A");
    const fresh = h.planVersions(null, [], now, "catalog");
    r.check("a list that was empty starts with the change itself", fresh.map((p) => `${p.seq}:${p.reason}`).join() === "1:catalog", JSON.stringify(fresh));
    const later = h.planVersions(7, was, now, "restore");
    r.check("with a history, one more version after the newest", later.map((p) => `${p.seq}:${p.reason}`).join() === "8:restore");
    r.check("an unreadable value goes into the initial state as it was", h.planVersions(null, [s("K", "c1")], [v("K", "x")], "edit")[0].list[0].sealed === "c1");
    r.check("every reason has words for expert mode", h.VERSION_REASONS.every((reason) => typeof h.REASON_LABEL[reason] === "string") && h.isVersionReason("backup") && !h.isVersionReason("nope"));
    r.check(
      "the activity log says numbers and names, never a value",
      h.restoreAuditDetail(12, 15, { added: ["A"], removed: ["C"], changed: ["B"] }) === "Versione 12 ripristinata come versione 15: A, B, C" &&
        h.restoreAuditDetail(12, null, { added: [], removed: [], changed: [] }) === "Versione 12: le variabili erano già così"
    );
  }

  // --- how many are kept -----------------------------------------------------------------
  {
    const versions = (n, bytes = 100) => Array.from({ length: n }, (_, i) => ({ id: `v${i + 1}`, seq: i + 1, bytes: typeof bytes === "function" ? bytes(i + 1) : bytes }));
    r.check("50 versions, none goes", h.versionsToPrune(versions(50)).length === 0);
    const sixty = h.versionsToPrune(versions(60));
    r.check("past 50, the oldest go", sixty.length === 10 && sixty[0] === "v1" && sixty[9] === "v10", sixty.join());
    const MB = 1024 * 1024;
    const heavy = h.versionsToPrune(versions(12, 3 * MB));
    r.check("past 10 MB together the oldest go, but the newest five stay", heavy.length === 7 && heavy.at(-1) === "v7", heavy.join());
    const light = h.versionsToPrune(versions(12, (seq) => (seq <= 2 ? 6 * MB : 100)));
    r.check("weight is counted from the newest: of two heavy old ones, the older goes", light.join() === "v1", light.join());
    const huge = h.versionsToPrune(versions(8, 20 * MB));
    r.check("the newest five stay whatever they weigh", huge.join() === "v1,v2,v3", huge.join());
    const mixed = h.versionsToPrune(versions(10, (seq) => (seq === 4 ? 8 * MB : 1 * MB)));
    r.check(
      "always from the oldest end: a light one older than a cut goes too, so what stays has no gaps",
      mixed.join() === "v1,v2,v3,v4",
      mixed.join()
    );
    r.check("the limits can be named", h.versionsToPrune(versions(4), { keep: 2, minKeep: 1 }).join() === "v1,v2");
    r.check(
      "the plan's numbers",
      h.KEEP_VERSIONS === 50 && h.MAX_HISTORY_BYTES === 10 * MB && h.MIN_KEEP_VERSIONS === 5 && h.HISTORY_PURPOSE === "env-history"
    );
  }

  // --- one writer -------------------------------------------------------------------------
  {
    const files = [
      ...["app", "components", "lib", "services", "scripts"].flatMap((dir) => sources(join(repoRoot, dir))),
      ...["proxy.ts", "instrumentation.ts", "next.config.ts"].map((name) => join(repoRoot, name)),
    ];
    const writers = new Map();
    for (const file of files) {
      const rel = relative(repoRoot, file).split(sep).join("/");
      // The schema's history creates the tables, and writes nothing to them since.
      if (rel.startsWith("lib/db/migrations/")) continue;
      let text;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const found = [...text.matchAll(KYSELY_WRITE), ...text.matchAll(SQL_WRITE)].map((m) => m[0].replace(/\s+/g, " "));
      if (found.length > 0) writers.set(rel, found);
    }
    const others = [...writers.keys()].filter((rel) => rel !== WRITER);
    r.check("files are read", files.length > 300, String(files.length));
    r.check(
      `nothing outside ${WRITER} writes the variables`,
      others.length === 0,
      others.map((rel) => `${rel}: ${writers.get(rel).join("; ")}`).join(" | ")
    );
    const own = (writers.get(WRITER) ?? []).join(" ");
    r.check(
      "and the writer writes all three, so the check is not looking at nothing",
      TABLES.every((table) => own.includes(`insertInto("${table}"`) && own.includes(`deleteFrom("${table}"`)),
      own
    );
  }

  // --- migration 070 ------------------------------------------------------------------------
  {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, SqliteDialect } = require("kysely");
    const SQLite = require("better-sqlite3");
    const dir = join(repoRoot, "lib", "db", "migrations");
    const sqlite = new SQLite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
    const m051 = await import(pathToFileURL(join(dir, "051-shared-variables.ts")).href);
    const m070 = await import(pathToFileURL(join(dir, "070-env-history.ts")).href);
    try {
      await m001.up(db);
      await m051.up(db);
      await m070.up(db);
      let again = true;
      try {
        await m070.up(db);
      } catch (err) {
        again = String(err);
      }
      r.check("migration 070 runs twice over the same store", again === true, String(again));

      const now = new Date().toISOString();
      const insert = (sql, ...values) => sqlite.prepare(sql).run(...values);
      insert(
        "insert into projects (id, name, slug, source_type, source_branch, runtime_type, builder_config, status, auto_deploy, webhook_secret, created_at, updated_at) values ('p1', 'Shop', 'shop', 'github', 'main', 'docker', '{}', 'stopped', 0, 's', ?, ?)",
        now,
        now
      );
      insert("insert into env_groups (id, name, description, created_by, created_at, updated_at) values ('g1', 'smtp', null, null, ?, ?)", now, now);
      const version = (id, scope, project, group, seq) =>
        insert(
          "insert into env_versions (id, scope, project_id, group_id, seq, user_id, author, reason, restored_from, added, removed, changed, snapshot, created_at) values (?, ?, ?, ?, ?, null, null, 'edit', null, '[]', '[]', '[]', 'x', ?)",
          id, scope, project, group, seq, now
        );
      version("a", "project", "p1", null, 1);
      version("b", "previews", "p1", null, 1);
      version("c", "group", null, "g1", 1);
      version("d", "group", null, "g1", 2);
      r.check("a project's list, its previews' and a group's number their versions apart", sqlite.prepare("select count(*) as n from env_versions").get().n === 4);
      let refused = false;
      try {
        version("e", "project", "p1", null, 1);
      } catch {
        refused = true;
      }
      r.check("one number per version of a list", refused);
      refused = false;
      try {
        version("f", "group", null, "g1", 2);
      } catch {
        refused = true;
      }
      r.check("a group's too", refused);
      insert("delete from projects where id = 'p1'");
      r.check("a project's versions go with it", sqlite.prepare("select count(*) as n from env_versions where project_id is not null").get().n === 0);
      insert("delete from env_groups where id = 'g1'");
      r.check("and a group's with it", sqlite.prepare("select count(*) as n from env_versions").get().n === 0);
    } finally {
      await db.destroy();
    }
  }

  return r.result();
}
