import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTs } from "../ts-modules.mjs";

/**
 * The trash, without a server (lib/trash.ts): when an entry goes for good and
 * when «domani» is said, the order the sweep takes them in, the settings
 * switched off and put back without a loss, which addresses come back, what
 * a guard answers and to whom, and which requests delete for good — refused
 * to a token, to MCP and to what another panel forwards without a browser
 * behind it (the mark of lib/cluster-sign.ts).
 *
 * And migration 072, twice over the same store.
 *
 * The routes, the stop and the restore on a real server are the `trash`
 * suite; Docker's part (containers, volumes, nginx) is `project-delete`.
 */
export const meta = { name: "trash-unit", needsDocker: false, drivers: [], standalone: true };

const DAY = 86_400_000;

export async function run({ repoRoot }) {
  const r = createReporter("trash-unit");
  const t = await loadTs(repoRoot, "lib", "trash.ts");
  const sign = await loadTs(repoRoot, "lib", "cluster-sign.ts");

  // --- dates ---------------------------------------------------------------------------
  {
    const at = Date.parse("2026-12-02T10:00:00.000Z");
    const purge = t.purgeAfterOf(at);
    r.check("seven days after it went in", purge === "2026-12-09T10:00:00.000Z" && t.TRASH_DAYS === 7, purge);
    const item = (state, purgeAfter, warned = null) => ({ state, purge_after: purgeAfter, warned_at: warned });
    r.check("not due before its date", !t.purgeDue(item("trashed", purge), at + 6 * DAY));
    r.check("due on its date, and after", t.purgeDue(item("trashed", purge), Date.parse(purge)) && t.purgeDue(item("trashed", purge), at + 8 * DAY));
    r.check("a failed purge is tried again", t.purgeDue(item("failed", purge), at + 8 * DAY));
    r.check(
      "not while a restore or a purge runs on it, nor once restored",
      ["restoring", "purging", "restored"].every((state) => !t.purgeDue(item(state, purge), at + 8 * DAY))
    );
    r.check("«domani» inside the last day", t.warnDue(item("trashed", purge), Date.parse(purge) - 23 * 3600_000));
    r.check("not before it", !t.warnDue(item("trashed", purge), Date.parse(purge) - 25 * 3600_000));
    r.check("once", !t.warnDue(item("trashed", purge, "2026-12-08T12:00:00.000Z"), Date.parse(purge) - 3600_000));
    r.check("not for one already due: that one goes now", !t.warnDue(item("trashed", purge), Date.parse(purge) + 1));
    r.check("nor for one being restored", !t.warnDue(item("restoring", purge), Date.parse(purge) - 3600_000));
    r.check(
      "a restored entry is forgotten after a day",
      t.restoredExpired({ state: "restored", updated_at: "2026-12-02T10:00:00.000Z" }, at + DAY) &&
        !t.restoredExpired({ state: "restored", updated_at: "2026-12-02T10:00:00.000Z" }, at + DAY - 1) &&
        !t.restoredExpired({ state: "trashed", updated_at: "2026-12-02T10:00:00.000Z" }, at + 2 * DAY)
    );
    r.check("in the trash is every state but restored", t.inTrash("trashed") && t.inTrash("failed") && t.inTrash("purging") && !t.inTrash("restored") && !t.inTrash("nope"));
  }

  // --- the sweep's order ------------------------------------------------------------------
  {
    const order = t.purgeOrder([
      { id: "p-old", kind: "project", purge_after: "2026-12-01T00:00:00.000Z" },
      { id: "s-late", kind: "service", purge_after: "2026-12-05T00:00:00.000Z" },
      { id: "p-new", kind: "project", purge_after: "2026-12-03T00:00:00.000Z" },
      { id: "s-early", kind: "service", purge_after: "2026-12-02T00:00:00.000Z" },
    ]);
    r.check(
      "databases before projects, whose delete would cascade their rows; then oldest first",
      order.map((item) => item.id).join() === "s-early,s-late,p-old,p-new",
      order.map((item) => item.id).join()
    );
  }

  // --- members ---------------------------------------------------------------------------
  {
    const text = t.membersJson({ projects: ["a", "b", "a"], services: ["s"] });
    r.check("members read back, without repeats", JSON.stringify(t.parseMembers(text)) === JSON.stringify({ projects: ["a", "b"], services: ["s"] }));
    r.check("anything else reads as none", JSON.stringify(t.parseMembers("{")) === JSON.stringify({ projects: [], services: [] }) && t.parseMembers(JSON.stringify({ projects: [1, "x"] })).projects.join() === "x");
  }

  // --- what goes off and comes back --------------------------------------------------------
  {
    const off = t.projectSwitchesOff();
    r.check(
      "nothing starts it while it waits: autostart, auto-deploy and the scheduled restart off",
      off.autostart === 0 && off.auto_deploy === 0 && off.restart_cron === "" && off.restart_next_at === null
    );
    const snapshot = {
      v: 1,
      projectId: "p1",
      wasUp: true,
      autostart: 1,
      autoDeploy: 1,
      restartCron: "0 4 * * *",
      tasks: ["t1", "t2"],
      maintenance: { planned: 1, note: "Lavori", until: null, since: "2026-12-01T00:00:00.000Z" },
      hosts: [],
      groups: [{ id: "g1", name: "smtp" }],
      folder: { id: "f1", name: "Clienti" },
      detached: [{ id: "s1", name: "db", injectEnv: 1, envKey: null, folderId: null }],
      restartPolicies: [{ container: "runpanel-shop", policy: "always" }],
    };
    const back = t.projectSwitchesBack(snapshot);
    r.check("and back as they were", back.autostart === 1 && back.auto_deploy === 1 && back.restart_cron === "0 4 * * *", JSON.stringify(back));
    r.check(
      "a project that had none gets none back",
      JSON.stringify(t.projectSwitchesBack({ ...snapshot, autostart: null, autoDeploy: 0, restartCron: null })) ===
        JSON.stringify({ autostart: null, auto_deploy: 0, restart_cron: "" })
    );
    const decoded = t.decodeSnapshot(t.encodeSnapshot({ projects: [snapshot], services: [{ v: 1, serviceId: "s9", wasUp: false, autostart: 1, restartCron: "" }] }));
    r.check("the snapshot reads back whole: tasks, maintenance, groups, folder, databases, restart policies", JSON.stringify(decoded?.projects[0]) === JSON.stringify(snapshot));
    r.check("a database's too", decoded?.services[0]?.serviceId === "s9" && t.serviceSwitchesBack(decoded.services[0]).autostart === 1);
    r.check("a database's switches off", JSON.stringify(t.serviceSwitchesOff()) === JSON.stringify({ autostart: 0, restart_cron: "", restart_next_at: null }));
    for (const [label, text] of [
      ["not JSON", "{"],
      ["another shape", JSON.stringify({ projects: {} })],
      ["a project without its id", JSON.stringify({ projects: [{ v: 1, hosts: [], tasks: [] }], services: [] })],
      ["a version it does not know", JSON.stringify({ projects: [{ ...snapshot, v: 2 }], services: [] })],
    ]) {
      r.check(`${label} is no snapshot`, t.decodeSnapshot(text) === null);
    }
  }

  // --- addresses at restore -----------------------------------------------------------------
  {
    const host = (id, hostname, domainName, redirectTo = null) => ({
      id,
      hostname,
      domainId: `old-${domainName}`,
      domainName,
      subdomain: hostname.split(".")[0],
      publicAccess: 0,
      checkToken: "c",
      status: "active",
      certExpiresAt: null,
      authUser: null,
      authHash: null,
      redirectTo,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    const hosts = [
      host("h1", "shop.esempio.it", "esempio.it"),
      host("h2", "www.shop.esempio.it", "esempio.it", "h1"),
      host("h3", "api.esempio.it", "esempio.it"),
      host("h4", "shop.vecchio.it", "vecchio.it"),
      host("h5", "www.api.esempio.it", "esempio.it", "h3"),
    ];
    const plan = t.planHostsRestore(hosts, new Map([["api.esempio.it", "Shop nuovo"]]), new Map([["esempio.it", "d-now"]]));
    r.check("a free name with its domain comes back, with the domain's id as it is now", plan.restore.map((h) => `${h.hostname}@${h.domainId}`).join() === "shop.esempio.it@d-now,www.shop.esempio.it@d-now", JSON.stringify(plan.restore));
    const lost = Object.fromEntries(plan.lost.map((l) => [l.hostname, l]));
    r.check("a name taken meanwhile stays out, saying by whom", lost["api.esempio.it"]?.reason === "taken" && lost["api.esempio.it"]?.owner === "Shop nuovo");
    r.check("a name whose domain is gone stays out", lost["shop.vecchio.it"]?.reason === "domain" && lost["shop.vecchio.it"]?.domain === "vecchio.it");
    r.check("a www twin of a name that stayed out stays out too", lost["www.api.esempio.it"]?.reason === "redirect" && lost["www.api.esempio.it"]?.target === "api.esempio.it");
    r.check("nothing is lost silently: every name is in one list or the other", plan.restore.length + plan.lost.length === hosts.length);
    r.check(
      "the outcome says it in words",
      t.lostHostLine(lost["api.esempio.it"], "Negozio") === "api.esempio.it ora è di «Shop nuovo»: «Negozio» torna senza quell'indirizzo." &&
        t.lostHostLine(lost["shop.vecchio.it"], "Negozio").startsWith("Il dominio vecchio.it non c'è più")
    );
    r.check("no names, nothing to plan", JSON.stringify(t.planHostsRestore([], new Map(), new Map())) === JSON.stringify({ restore: [], lost: [] }));
  }

  // --- guards ---------------------------------------------------------------------------
  {
    const g = (visible, trashed, trashAction, allowed) => t.guardStatus({ visible, trashed, trashAction, allowed });
    r.check("whoever cannot see it gets 404, trash or no trash", g(false, true, false, false) === 404 && g(false, true, true, false) === 404 && g(false, false, false, false) === 404);
    r.check("whoever can, 410 for anything but the trash's actions", g(true, true, false, true) === 410 && g(true, true, false, false) === 410);
    r.check("the trash's own actions go through, with their permission", g(true, true, true, true) === 200 && g(true, true, true, false) === 403);
    r.check("outside the trash, nothing changes", g(true, false, false, true) === 200 && g(true, false, false, false) === 403);
    r.check("the code and the words", t.IN_TRASH_CODE === "in_trash" && t.inTrashMessage("project", "Negozio") === "«Negozio» è nel cestino" && t.inTrashMessage("service", null) === "Il database è nel cestino");
  }

  // --- deleting for good ----------------------------------------------------------------
  {
    const p = t.isPermanentDeleteCall;
    r.check("an entry, or the whole trash", p("DELETE", "/api/trash/abc", "?confirm=x") && p("DELETE", "/api/trash", "?confirm=svuota") && p("delete", "/api/trash/", ""));
    r.check("a project's or a database's DELETE with permanent=1", p("DELETE", "/api/projects/p1", "?permanent=1&confirm=Shop") && p("DELETE", "/api/services/s1", "permanent=1"));
    r.check(
      "not without it, not another method, not another path",
      !p("DELETE", "/api/projects/p1", "?services=delete") &&
        !p("DELETE", "/api/projects/p1", "?permanent=0") &&
        !p("GET", "/api/trash", "") &&
        !p("POST", "/api/trash/abc/restore", "") &&
        !p("DELETE", "/api/projects/p1/hosts/h1", "?permanent=1")
    );

    const secret = "s".repeat(64);
    const signature = "a".repeat(64);
    const mark = sign.browserMark(secret, signature);
    r.check("the browser's mark checks against the request's own signature", sign.isBrowserMark(secret, signature, mark));
    r.check("not against another request's", !sign.isBrowserMark(secret, "b".repeat(64), mark));
    r.check("not with another secret, not missing, not malformed", !sign.isBrowserMark("t".repeat(64), signature, mark) && !sign.isBrowserMark(secret, signature, null) && !sign.isBrowserMark(secret, signature, "zz"));
    r.check("and never the proxy's mark", sign.HDR_BROWSER === "x-runpanel-browser" && mark !== sign.browserMark(secret, "c".repeat(64)));
  }

  // --- words -------------------------------------------------------------------------------
  {
    r.check("a day in Italian", t.dayLabel("2026-12-09T10:00:00.000Z", "Europe/Rome") === "9 dicembre", t.dayLabel("2026-12-09T10:00:00.000Z", "Europe/Rome"));
    r.check(
      "the dialog's promise",
      t.trashPromise("2026-12-09T10:00:00.000Z", "Europe/Rome") ===
        "Si ferma e sparisce dalle liste. Codice, dati, volumi e backup restano per 7 giorni: fino al 9 dicembre lo rimetti com'era con un clic."
    );
    r.check(
      "the page of a link to it",
      t.trashedNotice("Negozio", "2026-12-02T10:00:00.000Z", "2026-12-09T10:00:00.000Z", "Europe/Rome") ===
        "Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre."
    );
    r.check("the empty page", t.EMPTY_TRASH_TEXT === "Il cestino è vuoto. Quello che elimini resta qui 7 giorni.");
    r.check("the link in the lists", t.trashLinkLabel(2) === "Cestino · 2");
    r.check("a name held by the trash", t.nameInTrashMessage("service") === "C'è un database con questo nome nel cestino: ripristinalo o eliminalo per sempre");
    r.check("the notification", t.expiringSentence("Negozio") === "«Negozio» verrà eliminato per sempre domani");
  }

  // --- migration 072 ---------------------------------------------------------------------------
  {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, SqliteDialect } = require("kysely");
    const SQLite = require("better-sqlite3");
    const dir = join(repoRoot, "lib", "db", "migrations");
    const sqlite = new SQLite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
    const m072 = await import(pathToFileURL(join(dir, "072-trash.ts")).href);
    try {
      await m001.up(db);
      await m072.up(db);
      let again = true;
      try {
        await m072.up(db);
      } catch (err) {
        again = String(err);
      }
      r.check("migration 072 runs twice over the same store", again === true, String(again));
      const columns = (table) => sqlite.prepare(`pragma table_info(${table})`).all().map((c) => c.name);
      r.check("projects and services have trashed_at, nullable", columns("projects").includes("trashed_at") && columns("services").includes("trashed_at"));
      const now = new Date().toISOString();
      sqlite
        .prepare(
          "insert into projects (id, name, slug, source_type, source_branch, runtime_type, builder_config, status, auto_deploy, webhook_secret, created_at, updated_at) values ('p1', 'Shop', 'shop', 'github', 'main', 'docker', '{}', 'stopped', 0, 's', ?, ?)"
        )
        .run(now, now);
      r.check("a row from before is alive", sqlite.prepare("select trashed_at from projects where id = 'p1'").get().trashed_at === null);
      sqlite
        .prepare(
          "insert into trash_items (id, kind, ref_id, name, members, reason, state, trashed_at, purge_after, updated_at) values ('t1', 'project', 'p1', 'Shop', '{}', 'deleted', 'trashed', ?, ?, ?)"
        )
        .run(now, now, now);
      const item = sqlite.prepare("select * from trash_items where id = 't1'").get();
      r.check("an entry takes its defaults: data kept, nothing measured", item.delete_data === 0 && item.bytes === null && item.kept === null && item.snapshot === null);
      sqlite.prepare("update trash_items set bytes = ? where id = 't1'").run(3.2 * 1024 ** 3);
      r.check("gigabytes fit", Math.round(sqlite.prepare("select bytes from trash_items where id = 't1'").get().bytes / 1024 ** 2) === Math.round(3.2 * 1024));
      sqlite.prepare("delete from projects where id = 'p1'").run();
      r.check("no key on the project: the entry outlives its row for the moment of the purge", sqlite.prepare("select count(*) as n from trash_items").get().n === 1);
      const indexes = sqlite.prepare("pragma index_list(trash_items)").all().map((i) => i.name);
      r.check("indexed by date and by what it holds", indexes.includes("idx_trash_items_purge_after") && indexes.includes("idx_trash_items_ref"), indexes.join());
    } finally {
      await db.destroy();
    }
  }

  return r.result();
}
