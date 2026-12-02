import { createReporter, client, sleep, startServer, SETUP_TOKEN } from "../harness.mjs";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Moving a project between two real panels (lib/project-move.ts,
 * services/project-move/), with no Docker, nginx or PM2.
 *
 * Server A is the suite's own; server B is started here and joins A's
 * cluster from its first-run page. The project is a ZIP of a static site
 * with variables (and their history), a note, a badge, a sleep setting, a
 * cron check and an account with a grant on it — what needs neither Docker
 * nor PM2. It never ran, so nothing is started on B, and that is said.
 *
 * A holds every move before its switch (`RUNPANEL_TEST_MOVE_PAUSE`, fenced
 * to the suite), as a restart would: the first move is undone from there —
 * A is as it was, B has nothing left — and the second is resumed to the end:
 * B has the project with the same id, data and permissions, A has it in its
 * trash «spostato su …», and bringing it back asks twice.
 */
export const meta = {
  name: "project-move",
  needsDocker: false,
  drivers: ["sqlite"],
  env: { RUNPANEL_TEST_MOVE_PAUSE: "switch", RUNPANEL_ALLOW_TEST_OVERRIDES: "1" },
};

const PASSWORD = "project-move-suite-pw";
const OWNER = "owner@move.test";
const DEV = "dev@move.test";
const SECRET = "valore-segreto-di-prova-9f3c";

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 500)}`;

async function until(read, done, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!done(last) && Date.now() < deadline) {
    await sleep(500);
    last = await read();
  }
  return last;
}

/** A small ZIP of a static site, made here. */
async function siteZip(repoRoot) {
  const require = createRequire(join(repoRoot, "package.json"));
  const yazl = require("yazl");
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("<!doctype html><title>Negozio</title><h1>Ciao dal negozio</h1>\n"), "index.html");
  zip.addBuffer(Buffer.from("body { color: teal }\n"), "css/site.css");
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function filesUnder(dir) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("project-move");
  const a = client(base);
  let res = await a.call("/api/auth/login", json("POST", { setup: true, email: OWNER, setupToken: SETUP_TOKEN, password: PASSWORD }));
  r.check("A is set up", res.status === 200, show(res));

  res = await a.call("/api/cluster/link-tokens", json("POST", { name: "pannello-a" }));
  const token = res.body?.token;
  const holdEnv = { RUNPANEL_TEST_MOVE_PAUSE: "switch", RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  let serverB = await startServer({ env: holdEnv });
  let b = client(serverB.base);
  try {
    res = await b.call("/api/auth/login", json("POST", { setup: true, setupToken: SETUP_TOKEN, link: { panelUrl: base, token, name: "nodo-b", url: serverB.base, role: "panel" } }));
    r.check("B joins A's cluster", res.status === 200 && res.body?.linked === true, show(res));
    res = await b.call("/api/auth/login", json("POST", { email: OWNER, password: PASSWORD }));
    r.check("the owner signs in on B", res.status === 200, show(res));
    res = await a.call("/api/cluster");
    const selfA = res.body.members.find((m) => m.self);
    const memberB = res.body.members.find((m) => m.name === "nodo-b");
    r.check("A knows itself and B", Boolean(selfA && memberB), JSON.stringify(res.body.members));

    // --- the project -------------------------------------------------------------------------------
    res = await a.call("/api/projects", json("POST", { name: "Negozio" }));
    const projectId = res.body?.id;
    const slug = res.body?.slug;
    r.check("a project on A", res.status === 201 && typeof projectId === "string", show(res));
    res = await a.call(`/api/projects/${projectId}`, json("PATCH", { runtimeType: "static", port: 4801 }));
    r.check("a static site on a port", res.status === 200, show(res));

    const form = new FormData();
    form.append("file", new Blob([await siteZip(repoRoot)], { type: "application/zip" }), "negozio.zip");
    form.append("projectSlug", slug);
    const upload = await fetch(`${base}/api/upload`, { method: "POST", body: form, headers: { cookie: a.cookie, origin: base } });
    r.check("its files from a ZIP", upload.status === 200, `${upload.status} ${await upload.text().catch(() => "")}`);

    const env = `/api/projects/${projectId}/env`;
    await a.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.uno" }] }));
    res = await a.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.due" }, { key: "SHOP_KEY", value: SECRET }] }));
    r.check("variables, saved twice", res.status === 200, show(res));
    const historyA = (await a.call(`${env}/history`)).body?.versions ?? [];
    r.check("with a history of two versions", historyA.length === 2, JSON.stringify(historyA));
    res = await a.call(`/api/projects/${projectId}/notes`, json("POST", { kind: "note", body: "Il logo va in alto a sinistra" }));
    r.check("a note", res.status === 201 || res.status === 200, show(res));
    res = await a.call(`/api/projects/${projectId}/badges`, json("PUT", { deploy: true }));
    const badgeA = res.body?.paths?.["deploy.svg"] ?? "";
    r.check("a badge", res.status === 200 && badgeA.startsWith("/badge/"), show(res));
    res = await a.call(`/api/projects/${projectId}/sleep`, json("PUT", { enabled: false, idleMinutes: 15 }));
    r.check("a sleep setting (its minutes: the switch needs nginx)", res.status === 200, show(res));
    res = await a.call("/api/heartbeats", json("POST", { name: "Backup notte", projectId, scheduleKind: "period", periodSec: 300, graceSec: 60 }));
    const checkId = res.body?.id ?? res.body?.check?.id;
    r.check("a cron check of the project", (res.status === 201 || res.status === 200) && typeof checkId === "string", show(res));
    res = await a.call("/api/users", json("POST", { email: DEV, hours: 1 }));
    const devId = res.body?.user?.id;
    res = await a.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
    r.check("an account that may read only this project", res.status === 200, show(res));

    // --- the check -------------------------------------------------------------------------------------
    res = await a.call(`/api/projects/${projectId}/move/check?target=${memberB.id}`);
    const plan = res.body?.plan;
    r.check("the check answers with a plan that does not block", res.status === 200 && plan?.blocked === false, show(res));
    r.check("the same slug and port there", plan?.slug === slug && plan?.port === 4801, JSON.stringify(plan));
    r.check("the cron check that stays here asks to be confirmed", plan?.confirms?.some((id) => id.startsWith("heartbeat:")), JSON.stringify(plan?.confirms));
    r.check("a stopped app arrives stopped, the plan says", plan?.items?.some((item) => item.id === "stopped"), JSON.stringify(plan?.items));
    const accept = plan?.confirms ?? [];

    res = await a.call(`/api/projects/${projectId}/move`, json("POST", { target: memberB.id, confirm: "Negozio", accept: [] }));
    r.check("a warning not confirmed refuses the start", res.status === 409 && res.body?.code === "confirm_warnings", show(res));
    res = await a.call(`/api/projects/${projectId}/move`, json("POST", { target: memberB.id, confirm: "negozio", accept }));
    r.check("the name must be typed as it is", res.status === 400, show(res));

    // B's receiving side is for another panel only.
    res = await b.call("/api/cluster/moves/facts", json("POST", { projectId, slug, hostnames: [], domains: [], groups: [] }));
    r.check("a browser on B cannot call the receiving side", res.status === 403, show(res));
    const bare = await fetch(`${serverB.base}/api/cluster/moves`, { method: "POST", body: "{}" });
    r.check("nor can a request with no signature", bare.status === 401, String(bare.status));

    // --- first move: held before the switch, then undone ---------------------------------------------------------
    res = await a.call(`/api/projects/${projectId}/move`, json("POST", { target: memberB.id, confirm: "Negozio", accept }));
    const firstMove = res.body?.moveId;
    r.check("the move starts", res.status === 202 && typeof firstMove === "string", show(res));
    res = await until(
      () => a.call(`/api/projects/${projectId}/move`),
      (x) => x.body?.move?.state === "paused" || x.body?.move?.state === "aborted"
    );
    let move = res.body?.move;
    r.check("held before the switch, as a restart would", move?.state === "paused" && move?.step === "switch", show(res));
    r.check("the archive went across", move?.bytes?.total > 0 && move?.bytes?.sent === move?.bytes?.total, JSON.stringify(move?.bytes));
    r.check("expert mode has the archive's sha256, the steps, never the password", /^[0-9a-f]{64}$/.test(move?.expert?.archive?.sha256 ?? "") && move?.expert?.lines?.length > 3 && !JSON.stringify(move).includes("password"), JSON.stringify(move?.expert).slice(0, 300));

    res = await a.call(`/api/projects/${projectId}`);
    r.check("on A the project says it is leaving", res.status === 200 && res.body?.move?.direction === "out" && res.body.move.memberName === "nodo-b", show(res));
    res = await a.call(`/api/projects/${projectId}`, json("PATCH", { name: "Altro" }));
    r.check("and refuses every change meanwhile", res.status === 409 && res.body?.code === "moving", show(res));
    res = await a.call(`/api/projects/${projectId}/maintenance`);
    r.check("its site is in maintenance", res.body?.planned?.on === true && /spostando/.test(res.body?.planned?.note ?? ""), show(res));
    res = await b.call(`/api/projects/${projectId}`);
    r.check("on B it is arriving, with the same id", res.status === 200 && res.body?.move?.direction === "in" && res.body.move.memberName === "pannello-a", show(res));
    res = await b.call(`/api/projects/${projectId}/env`, json("PUT", { vars: [] }));
    r.check("and is not to be commanded", res.status === 409 && res.body?.code === "moving", show(res));
    res = await b.call(`/api/projects/${projectId}/env?reveal=true`);
    const varsOnB = Object.fromEntries((res.body?.vars ?? res.body ?? []).map?.((v) => [v.key, v.value]) ?? []);
    r.check("its variables arrived, sealed with B's key", varsOnB.SHOP_KEY === SECRET && varsOnB.API_URL === "https://api.due", show(res));

    res = await a.call(`/api/projects/${projectId}/move/${firstMove}/abort`, { method: "POST" });
    r.check("«Annulla e riaccendi»", res.status === 202, show(res));
    res = await until(() => a.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "aborted");
    move = res.body?.move;
    r.check("the move is undone", move?.state === "aborted", show(res));
    const moveRuns = async () => {
      const list = await a.call("/api/backups/runs");
      return (list.body?.runs ?? list.body ?? []).filter?.((run) => run.trigger === "move") ?? [];
    };
    const isPinned = (run) => run.pinned === 1 || run.pinned === true;
    let ownRuns = await moveRuns();
    r.check("undone, its backup stays on A, no longer pinned", ownRuns.length === 1 && !isPinned(ownRuns[0]), JSON.stringify(ownRuns).slice(0, 300));

    res = await a.call(`/api/projects/${projectId}`);
    r.check("A has the project as it was", res.status === 200 && res.body?.move === null && res.body?.status === "stopped" && res.body?.name === "Negozio", show(res));
    res = await a.call(`/api/projects/${projectId}/maintenance`);
    r.check("its maintenance is off again", res.body?.planned?.on === false, show(res));
    res = await a.call(`/api/projects/${projectId}`, json("PATCH", { name: "Negozio" }));
    r.check("and it takes changes again", res.status === 200, show(res));
    res = await a.call(`/api/projects/${projectId}/env?reveal=true`);
    const varsOnA = Object.fromEntries((res.body?.vars ?? res.body ?? []).map?.((v) => [v.key, v.value]) ?? []);
    r.check("with its variables", varsOnA.SHOP_KEY === SECRET, show(res));
    res = await b.call(`/api/projects/${projectId}`);
    r.check("B has nothing left of it", res.status === 404, show(res));
    r.check("not its files", !existsSync(join(serverB.dataDir, "repos", slug)));
    r.check("not the archive", filesUnder(join(serverB.dataDir, "moves")).length === 0 && filesUnder(join(serverB.dataDir, "backups", "uploads")).length === 0);
    res = await b.call("/api/projects");
    r.check("nor in its list", Array.isArray(res.body) && !res.body.some((p) => p.id === projectId), show(res));
    res = await a.call("/api/audit?scope=project&scopeId=" + projectId);
    const auditA = JSON.stringify(res.body);
    r.check("A's activity says it started and was undone", auditA.includes("project.move.start") && auditA.includes("project.move.abort"), auditA.slice(0, 300));

    // --- a move whose server of arrival gives up on its own ----------------------------------------------------
    res = await a.call(`/api/projects/${projectId}/move`, json("POST", { target: memberB.id, confirm: "Negozio", accept }));
    const lostMove = res.body?.moveId;
    res = await until(() => a.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "paused");
    r.check("another move, held before the switch", res.body?.move?.id === lostMove && res.body.move.step === "switch", show(res));
    res = await b.call(`/api/projects/${projectId}/move`);
    r.check("B shows it arriving, with «Annulla l'arrivo»", res.body?.move?.direction === "in" && res.body.move.canAbort === true, show(res));
    res = await b.call(`/api/projects/${projectId}/move/${lostMove}/abort`, { method: "POST" });
    r.check("B gives up on the arrival by itself (the way out when A is gone)", res.status === 202, show(res));
    res = await b.call(`/api/projects/${projectId}`);
    r.check("and has nothing left of it", res.status === 404, show(res));
    res = await a.call(`/api/projects/${projectId}/move/${lostMove}/abort`, { method: "POST" });
    r.check("A undoes its side all the same", res.status === 202, show(res));
    res = await until(() => a.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "aborted");
    r.check("A's move ends undone", res.body?.move?.state === "aborted", show(res));
    res = await a.call(`/api/projects/${projectId}`);
    r.check("and A has the project as it was", res.status === 200 && res.body?.move === null && res.body?.status === "stopped", show(res));

    // --- second move: resumed to the end ----------------------------------------------------------------------
    res = await a.call(`/api/projects/${projectId}/move`, json("POST", { target: memberB.id, confirm: "Negozio", accept }));
    const secondMove = res.body?.moveId;
    r.check("a second move starts", res.status === 202 && typeof secondMove === "string" && secondMove !== firstMove, show(res));
    res = await until(() => a.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "paused");
    r.check("held before the switch again", res.body?.move?.step === "switch", show(res));
    res = await a.call(`/api/projects/${projectId}/move/${secondMove}/resume`, { method: "POST" });
    r.check("«Riprendi»", res.status === 202, show(res));
    res = await until(() => a.call(`/api/projects/${projectId}`), (x) => x.status === 410);
    r.check("at the end the project on A is in the trash", res.status === 410 && res.body?.code === "in_trash", show(res));
    r.check("«spostato su nodo-b»", res.body?.trash?.reason === "moved" && res.body?.trash?.movedTo?.name === "nodo-b", show(res));
    const trashId = res.body?.trash?.id;

    res = await b.call(`/api/projects/${projectId}`);
    r.check("B has it with the same id and name, no longer arriving", res.status === 200 && res.body?.name === "Negozio" && res.body?.move === null, show(res));
    r.check("the same slug and port", res.body?.slug === slug && res.body?.port === 4801, show(res));
    r.check("stopped, as it was: nothing started it", res.body?.status === "stopped", show(res));
    r.note("Avviare l'app su B (deploy dello stesso commit) chiede Docker o PM2: qui non provato, l'app era ferma e resta ferma.");
    res = await b.call(`/api/projects/${projectId}/env?reveal=true`);
    const varsAfter = Object.fromEntries((res.body?.vars ?? res.body ?? []).map?.((v) => [v.key, v.value]) ?? []);
    r.check("its variables", varsAfter.SHOP_KEY === SECRET && varsAfter.API_URL === "https://api.due", show(res));
    const historyB = (await b.call(`${env}/history`)).body?.versions ?? [];
    r.check(
      "its history, the same versions under the same numbers",
      historyB.length === historyA.length && historyB.map((v) => v.seq).join() === historyA.map((v) => v.seq).join() && historyB.every((v, i) => v.added.join() === historyA[i].added.join()),
      JSON.stringify(historyB)
    );
    res = await b.call(`${env}/history/${historyB[0]?.id}`);
    r.check("a version opens on B: sealed again with its key", res.status === 200, show(res));
    res = await b.call(`/api/projects/${projectId}/notes`);
    r.check("its note", (res.body?.notes ?? []).some((note) => note.body === "Il logo va in alto a sinistra"), show(res));
    res = await b.call(`/api/projects/${projectId}/badges`);
    const badgeB = res.body?.paths?.["deploy.svg"] ?? "";
    r.check("its badge, at a new address", res.body?.deploy === true && badgeB.startsWith("/badge/") && badgeB !== badgeA, show(res));
    res = await b.call(`/api/projects/${projectId}/sleep`);
    r.check("its sleep setting", res.body?.settings?.idleMinutes === 15 && res.body?.settings?.enabled === false, show(res));
    const site = join(serverB.dataDir, "repos", slug, "index.html");
    r.check("its files, byte for byte", existsSync(site) && readFileSync(site, "utf8").includes("Ciao dal negozio") && existsSync(join(serverB.dataDir, "repos", slug, "css", "site.css")));
    r.check("the archive's folder is gone on B", filesUnder(join(serverB.dataDir, "moves")).length === 0);
    res = await b.call(`/api/projects/${projectId}/move`);
    r.check(
      "B's page says it arrived, and offers to tie again the cron check left on A",
      res.body?.move?.direction === "in" && res.body.move.state === "done" && res.body.move.heartbeats?.includes("Backup notte"),
      show(res)
    );

    // The account's grant names the project by its id, the same on both servers.
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await b.call(`/api/users/${devId}`);
    r.check(
      "the account's grant on it holds on B, replicated by id",
      res.status === 200 && (res.body?.access?.grants ?? []).some((grant) => grant.scope === "project" && grant.scopeId === projectId),
      show(res)
    );

    // --- A, afterwards ------------------------------------------------------------------------------------------
    res = await a.call("/api/trash");
    const entry = res.body?.items?.find((item) => item.id === trashId);
    r.check("A's trash lists it, moved", entry?.reason === "moved" && entry?.movedTo?.id === memberB.id, show(res));
    res = await a.call(`/api/trash/${trashId}/restore`, { method: "POST" });
    r.check(
      "bringing it back asks once more: it runs on B",
      res.status === 409 && res.body?.code === "moved_elsewhere" && res.body?.error === "«Negozio» gira già su «nodo-b»: ripristinarlo qui lo fa girare in due posti.",
      show(res)
    );
    res = await a.call("/api/heartbeats");
    const check = (res.body?.checks ?? res.body ?? []).find?.((c) => c.id === checkId);
    r.check("the cron check stays on A, with no project, still watching", check && (check.projectId ?? check.project_id ?? null) === null, JSON.stringify(check));
    res = await a.call(`/api/cluster/locate?kind=project&id=${projectId}`);
    r.check("a link to it finds it on B", res.body?.memberId === memberB.id, show(res));
    ownRuns = await moveRuns();
    r.check(
      "A keeps the move's backup, pinned while its copy waits in the trash; the undone ones' are not",
      ownRuns.length === 3 && ownRuns.filter(isPinned).length === 1,
      JSON.stringify(ownRuns).slice(0, 300)
    );
    res = await a.call("/api/audit?scope=project&scopeId=" + projectId);
    const finalAudit = JSON.stringify(res.body);
    r.check("A's activity: the move finished and the trash «spostato su»", finalAudit.includes("project.move.finish") && finalAudit.includes("spostato su «nodo-b»"), finalAudit.slice(0, 400));
    res = await b.call("/api/audit?scope=project&scopeId=" + projectId);
    r.check("B's activity: arrived from A", JSON.stringify(res.body).includes("project.move.import"), JSON.stringify(res.body).slice(0, 300));

    // The store of A keeps the journal sealed, never in clear.
    const require = createRequire(join(repoRoot, "package.json"));
    const Database = require("better-sqlite3");
    const sqlite = new Database(join(dataDir, "runpanel.db"), { readonly: true });
    try {
      const rows = sqlite.prepare("SELECT journal FROM project_moves").all();
      r.check("the journals are sealed: no variable, no password in clear", rows.length === 3 && rows.every((row) => !row.journal.includes(SECRET) && !row.journal.includes("password")));
    } finally {
      sqlite.close();
    }

    // --- the copy left on A, deleted for good: the permissions stay -----------------------------------------
    res = await a.call(`/api/trash/${trashId}?confirm=${encodeURIComponent("Negozio")}`, { method: "DELETE" });
    r.check("the copy left on A is deleted for good, from the browser", res.status === 202, show(res));
    res = await until(() => a.call(`/api/trash/${trashId}`), (x) => x.status === 404, 60_000);
    r.check("and goes", res.status === 404, show(res));
    ownRuns = await moveRuns();
    r.check("its purge unpins the move's backup, and deletes none: from now on the retention decides", ownRuns.length === 3 && !ownRuns.some(isPinned), JSON.stringify(ownRuns).slice(0, 300));
    res = await a.call(`/api/users/${devId}`);
    r.check(
      "its purge leaves the account's grant alone: it holds for the project on B",
      (res.body?.access?.grants ?? []).some((grant) => grant.scope === "project" && grant.scopeId === projectId),
      show(res)
    );

    // --- back from B, and a restart of B in the middle ----------------------------------------------------------------
    res = await b.call(`/api/projects/${projectId}/move/check?target=${selfA.id}`);
    r.check("B can send it back now that A has no copy", res.status === 200 && res.body?.plan?.blocked === false, show(res));
    res = await b.call(`/api/projects/${projectId}/move`, json("POST", { target: selfA.id, confirm: "Negozio", accept: res.body?.plan?.confirms ?? [] }));
    const backMove = res.body?.moveId;
    r.check("B starts the move back", res.status === 202 && typeof backMove === "string", show(res));
    res = await until(() => b.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "paused");
    r.check("held before its switch", res.body?.move?.step === "switch", show(res));
    res = await a.call(`/api/projects/${projectId}`);
    r.check("A has it arriving", res.status === 200 && res.body?.move?.direction === "in", show(res));

    // B stops in the middle of a step, as a crash would leave it, and starts again over its own store.
    await serverB.stop({ keepData: true });
    {
      const store = new Database(join(serverB.dataDir, "runpanel.db"));
      try {
        store.prepare("UPDATE project_moves SET state = 'running' WHERE id = ?").run(backMove);
      } finally {
        store.close();
      }
    }
    serverB = await startServer({ dataDir: serverB.dataDir, env: holdEnv });
    b = client(serverB.base);
    res = await b.call("/api/auth/login", json("POST", { email: OWNER, password: PASSWORD }));
    r.check("B is back", res.status === 200, show(res));
    res = await b.call(`/api/projects/${projectId}/move`);
    r.check(
      "a restart pauses the move it was driving, and says so",
      res.body?.move?.state === "paused" && /riavvio/.test(res.body?.move?.error ?? ""),
      show(res)
    );
    res = await b.call(`/api/projects/${projectId}/move/${backMove}/abort`, { method: "POST" });
    r.check("«Annulla e riaccendi» after the restart", res.status === 202, show(res));
    res = await until(() => b.call(`/api/projects/${projectId}/move`), (x) => x.body?.move?.state === "aborted");
    r.check("the move back is undone", res.body?.move?.state === "aborted", show(res));
    res = await a.call(`/api/projects/${projectId}`);
    r.check("A has nothing left of it", res.status === 404, show(res));
    res = await b.call(`/api/projects/${projectId}`);
    r.check("B has it as it was", res.status === 200 && res.body?.move === null && res.body?.name === "Negozio", show(res));
  } finally {
    await serverB.stop();
  }
  return r.result();
}
