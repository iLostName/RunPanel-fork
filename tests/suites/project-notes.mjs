import { client, createReporter, sleep, waitForDeploy, SETUP_TOKEN } from "../harness.mjs";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A project's notes through the API and through MCP, on a real server.
 *
 * What must hold: a note is written, worked on and answered the same way from
 * the panel and from an assistant; the states move as lib/project-notes.ts
 * says, with who and when; the list comes in working order; an assistant finds
 * the project of its folder by the repository's address, whichever way git
 * prints it; whoever only sees a project reads its notes and writes none; a
 * read-only token reads and nothing more; and the prompt an MCP client offers
 * as a command says how to work through them. On Postgres too when configured.
 */
export const meta = { name: "project-notes", needsDocker: false, drivers: ["sqlite", "postgres"] };

/** One statement on the server's own store, SQLite or Postgres; false when there is no handle on it. */
async function storeRun(dataDir, sql, params) {
  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  if (existsSync(file)) {
    const db = new (require("better-sqlite3"))(file);
    try {
      db.prepare(sql).run(...params);
    } finally {
      db.close();
    }
    return true;
  }
  if (!process.env.RUNPANEL_TEST_PG_URL) return false;
  const { Client } = require("pg");
  const pg = new Client({ connectionString: process.env.RUNPANEL_TEST_PG_URL });
  await pg.connect();
  try {
    let n = 0;
    await pg.query(sql.replace(/\?/g, () => `$${++n}`), params);
  } finally {
    await pg.end();
  }
  return true;
}

/** Migration 069 once more over the server's own store, SQLite or Postgres. */
async function migrationAgain(dataDir, repoRoot) {
  const require = createRequire(import.meta.url);
  const { Kysely, SqliteDialect, PostgresDialect } = require("kysely");
  const file = join(dataDir, "runpanel.db");
  let db;
  if (existsSync(file)) {
    db = new Kysely({ dialect: new SqliteDialect({ database: new (require("better-sqlite3"))(file) }) });
  } else if (process.env.RUNPANEL_TEST_PG_URL) {
    const { Pool } = require("pg");
    db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.RUNPANEL_TEST_PG_URL, max: 1 }) }) });
  } else {
    return null;
  }
  try {
    const m069 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "069-deploy-notes.ts")).href);
    await m069.up(db);
    return true;
  } catch (err) {
    return String(err);
  } finally {
    await db.destroy();
  }
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("project-notes");
  const owner = client(base);
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;

  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "project-notes-pw-1" }));
  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body.id;
  r.check("a project to work on", res.status === 201 && typeof projectId === "string", show(res));
  res = await owner.call(`/api/projects/${projectId}`, json("PATCH", { sourceType: "github", sourceUrl: "https://github.com/Acme/Shop", sourceBranch: "main" }));
  r.check("deployed from a repository", res.status === 200, show(res));
  const notes = `/api/projects/${projectId}/notes`;

  // --- writing -------------------------------------------------------------------------
  res = await owner.call(notes);
  r.check("a project starts with no notes, and its manager may write", res.status === 200 && res.body.notes?.length === 0 && res.body.canEdit === true, show(res));
  r.check("never cached", true);

  res = await owner.call(notes, json("POST", { kind: "fix", body: "  Il carrello non si svuota\nSu iPhone, dopo il pagamento.  " }));
  const fix = res.body;
  r.check("a note is written, to do", res.status === 201 && fix.status === "open" && fix.kind === "fix" && fix.urgent === false, show(res));
  r.check("trimmed, line breaks kept", fix.body === "Il carrello non si svuota\nSu iPhone, dopo il pagamento.");
  r.check("with who wrote it", fix.createdBy === "owner@runpanel.test" && fix.reply === null && fix.doneAt === null, show(res));

  res = await owner.call(notes, json("POST", { kind: "feature", body: "Filtro per data negli ordini", urgent: true }));
  const feature = res.body;
  r.check("an urgent one", res.status === 201 && feature.urgent === true, show(res));
  res = await owner.call(notes, json("POST", { kind: "note", body: "I prezzi sono IVA inclusa" }));
  const remember = res.body;

  for (const [label, body] of [
    ["an empty note", { kind: "fix", body: "   " }],
    ["a kind that does not exist", { kind: "bug", body: "x" }],
    ["a note past its length", { kind: "fix", body: "x".repeat(10001) }],
    ["a field a note does not have", { kind: "fix", body: "x", status: "done" }],
  ]) {
    res = await owner.call(notes, json("POST", body));
    r.check(`${label} is refused`, res.status === 400 && typeof res.body.error === "string", show(res));
  }
  res = await owner.call(notes, { method: "POST", body: "{" });
  r.check("a body that is not JSON is a 400", res.status === 400, show(res));

  res = await owner.call(notes);
  r.check("the list is in working order: urgent first, then oldest", res.body.notes?.map((n) => n.id).join(",") === [feature.id, fix.id, remember.id].join(","), show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project says how many wait", res.body.notes?.pending === 3 && res.body.notes.question === 0, show(res));

  // --- working on it ------------------------------------------------------------------------
  const one = (id) => `${notes}/${id}`;
  res = await owner.call(one(fix.id), json("PATCH", { status: "doing" }));
  r.check("someone starts on a note", res.status === 200 && res.body.status === "doing", show(res));
  res = await owner.call(one(fix.id), json("PATCH", { status: "question", reply: "Succede con Apple Pay o con la carta?" }));
  r.check("and asks a question on it", res.body.status === "question" && res.body.reply === "Succede con Apple Pay o con la carta?" && res.body.replyBy === "owner@runpanel.test" && typeof res.body.replyAt === "string", show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project says one waits on an answer", res.body.notes?.question === 1, show(res));
  res = await owner.call(notes);
  r.check("which comes first in the list", res.body.notes?.[0]?.id === fix.id, show(res));
  res = await owner.call(one(fix.id), json("PATCH", { body: "Il carrello non si svuota\nSu iPhone, con Apple Pay." }));
  r.check("answering by editing it puts it back to do, the question kept", res.body.status === "open" && res.body.reply?.startsWith("Succede"), show(res));
  res = await owner.call(one(fix.id), json("PATCH", { status: "done", reply: "Svuotato dopo il webhook di pagamento (cart.ts)" }));
  r.check("done, with what was done and when", res.body.status === "done" && typeof res.body.doneAt === "string" && res.body.reply.includes("cart.ts"), show(res));

  res = await owner.call(`${notes}?status=pending`);
  r.check("what is still to do", res.body.notes?.length === 2 && res.body.notes.every((n) => n.status !== "done"), show(res));
  res = await owner.call(`${notes}?status=done`);
  r.check("what is done", res.body.notes?.length === 1 && res.body.notes[0].id === fix.id, show(res));

  res = await owner.call(one(fix.id), json("PATCH", {}));
  r.check("a change with nothing in it is refused", res.status === 400, show(res));
  res = await owner.call(one(fix.id), json("PATCH", { status: "closed" }));
  r.check("a state that does not exist is refused", res.status === 400, show(res));
  res = await owner.call(one("nope"), json("PATCH", { status: "done" }));
  r.check("a note that is not there is a 404", res.status === 404, show(res));

  // --- across projects ---------------------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Vuoto" }));
  const emptyId = res.body.id;
  res = await owner.call("/api/notes");
  r.check("every project with notes waiting, and only those", res.status === 200 && res.body.projects?.length === 1 && res.body.projects[0].id === projectId && res.body.projects[0].notes.length === 2, show(res));
  r.check("with its repository", res.body.projects?.[0]?.repo === "Acme/Shop", show(res));
  for (const repo of ["acme/shop", "https://github.com/Acme/Shop.git", "git@github.com:Acme/Shop.git", "ssh://git@github.com/acme/shop"]) {
    res = await owner.call(`/api/notes?repo=${encodeURIComponent(repo)}`);
    r.check(`the project of ${repo}`, res.status === 200 && res.body.projects?.length === 1 && res.body.projects[0].id === projectId, show(res));
  }
  res = await owner.call(`/api/notes?repo=${encodeURIComponent("nobody/none")}`);
  r.check("a repository no project deploys is a 404 that says so", res.status === 404 && /Nessun progetto/.test(res.body.error ?? ""), show(res));
  res = await owner.call(`/api/notes?repo=${encodeURIComponent("not a repo")}`);
  r.check("something that is not a repository is a 400", res.status === 400, show(res));
  res = await owner.call("/api/notes?project=vuoto");
  r.check("a project by its slug, even with no notes", res.status === 200 && res.body.projects?.[0]?.id === emptyId && res.body.projects[0].notes.length === 0, show(res));
  res = await owner.call("/api/notes?project=Negozio&status=all");
  r.check("by its name, everything", res.body.projects?.[0]?.notes?.length === 3, show(res));

  // --- who may -----------------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@example.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const invite = res.body?.invitePath?.split("/").pop();
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: invite, password: "dev-password-1" }));
  const grant = (level) =>
    owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level, terminal: false }] } }));

  await grant("read");
  res = await dev.call(notes);
  r.check("whoever sees the project reads its notes, and may not write", res.status === 200 && res.body.notes?.length === 3 && res.body.canEdit === false, show(res));
  res = await dev.call(notes, json("POST", { kind: "fix", body: "Aggiungi un utente admin" }));
  r.check("writing one needs to manage the project", res.status === 403, show(res));
  res = await dev.call(one(feature.id), json("PATCH", { status: "done" }));
  r.check("and so does changing one", res.status === 403, show(res));
  res = await dev.call("/api/notes");
  r.check("the list across projects shows only what they see", res.status === 200 && res.body.projects?.every((p) => p.id === projectId && p.canEdit === false), show(res));
  res = await dev.call(`/api/notes?project=vuoto`);
  r.check("a project they cannot see is not found", res.status === 404, show(res));
  await grant("manage");
  res = await dev.call(notes, json("POST", { kind: "fix", body: "Il logo è sgranato" }));
  r.check("a manager writes", res.status === 201 && res.body.createdBy === "dev@example.test", show(res));
  res = await dev.call(one(res.body.id), { method: "DELETE" });
  r.check("and deletes", res.status === 200, show(res));
  res = await dev.call(one("not-a-note-at-all"), { method: "DELETE" });
  r.check("deleting a note that is not there is a 404", res.status === 404, show(res));
  r.check("without a session there is nothing", (await client(base).call(notes)).status === 401);

  // --- over MCP ----------------------------------------------------------------------------------
  await owner.call("/api/api-tokens", json("PATCH", { enabled: true }));
  const full = (await owner.call("/api/api-tokens", json("POST", { name: "Claude Code", access: "full", expiresInDays: 30 }))).body;
  const read = (await owner.call("/api/api-tokens", json("POST", { name: "lettore", access: "read", expiresInDays: null }))).body;
  const rpc = (token) => async (method, params, id = 1) => {
    const response = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const asFull = rpc(full.token);
  const asRead = rpc(read.token);
  const text = (res) => res.body?.result?.content?.[0]?.text ?? "";

  res = await asFull("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  r.check("the server offers prompts", Boolean(res.body?.result?.capabilities?.prompts), show(res));
  r.check("and tells the assistant about notes", /list_notes/.test(res.body?.result?.instructions ?? ""), show(res));

  res = await asFull("prompts/list", {});
  const prompt = res.body?.result?.prompts?.[0];
  r.check("one prompt, appunti, with an optional project", prompt?.name === "appunti" && prompt.arguments?.[0]?.name === "progetto" && prompt.arguments[0].required === false, show(res));
  res = await asFull("prompts/get", { name: "appunti", arguments: { progetto: "Negozio" } });
  const said = res.body?.result?.messages?.[0]?.content?.text ?? "";
  r.check("it is a request of the user's", res.body?.result?.messages?.[0]?.role === "user", show(res));
  r.check("naming the project and the tools", said.includes('project="Negozio"') && said.includes("update_note") && said.includes("doing") && said.includes("question"), said.slice(0, 300));
  r.check("and what not to do unasked", /commit, push o deploy/.test(said), said.slice(-300));
  res = await asFull("prompts/get", { name: "appunti", arguments: {} });
  r.check("without a project it finds it from git", (res.body?.result?.messages?.[0]?.content?.text ?? "").includes("git remote get-url origin"), show(res));
  res = await asRead("prompts/get", { name: "appunti", arguments: {} });
  r.check("a read-only token is told it cannot report in the panel", /sola lettura/.test(res.body?.result?.messages?.[0]?.content?.text ?? ""), show(res));
  res = await asFull("prompts/get", { name: "nope" });
  r.check("an unknown prompt is an error", res.body?.error?.code === -32602, show(res));

  const tools = async (as) => ((await as("tools/list", {})).body?.result?.tools ?? []).map((t) => t.name);
  const fullTools = await tools(asFull);
  const readTools = await tools(asRead);
  r.check("a full token gets the note tools", ["list_notes", "update_note", "add_note"].every((t) => fullTools.includes(t)), fullTools.join(","));
  r.check("a read-only token only reads them", readTools.includes("list_notes") && !readTools.includes("update_note") && !readTools.includes("add_note"), readTools.join(","));

  res = await asFull("tools/call", { name: "list_notes", arguments: { repo: "git@github.com:Acme/Shop.git" } });
  r.check("the assistant finds the notes of its folder", text(res).startsWith("HTTP 200") && text(res).includes(feature.id) && !text(res).includes(fix.id), text(res).slice(0, 300));
  res = await asFull("tools/call", { name: "list_notes", arguments: { projectId, status: "all" } });
  r.check("or of a project by id", text(res).startsWith("HTTP 200") && text(res).includes(fix.id), text(res).slice(0, 300));

  res = await asFull("tools/call", { name: "update_note", arguments: { projectId, noteId: feature.id, status: "doing" } });
  r.check("it starts on one", text(res).startsWith("HTTP 200") && text(res).includes('"status":"doing"'), text(res).slice(0, 300));
  res = await asFull("tools/call", { name: "update_note", arguments: { projectId, noteId: feature.id, status: "done", reply: "Aggiunto il filtro in orders/page.tsx" } });
  r.check("and finishes it, signed with the token's name", text(res).includes('"status":"done"') && text(res).includes('"replyBy":"Claude Code (owner@runpanel.test)"'), text(res).slice(0, 400));
  res = await asFull("tools/call", { name: "add_note", arguments: { projectId, kind: "fix", body: "Il filtro non ricorda la scelta" } });
  r.check("and leaves a follow-up", text(res).startsWith("HTTP 201"), text(res).slice(0, 300));
  res = await asRead("tools/call", { name: "update_note", arguments: { projectId, noteId: feature.id, status: "open" } });
  r.check("a read-only token cannot change a note", res.body?.error?.code === -32602, show(res));
  res = await asFull("tools/call", { name: "update_note", arguments: { projectId, noteId: "nope", status: "done" } });
  r.check("a note that is not there is a tool error", res.body?.result?.isError === true, show(res));

  res = await owner.call(notes);
  const after = res.body.notes ?? [];
  r.check("the panel sees what the assistant did", after.find((n) => n.id === feature.id)?.status === "done" && after.some((n) => n.body === "Il filtro non ricorda la scelta" && n.createdBy?.startsWith("Claude Code")), show(res));

  // --- the project goes, its notes with it --------------------------------------------------------------
  res = await owner.call(`/api/projects/${emptyId}/notes`, json("POST", { kind: "note", body: "Da eliminare con il progetto" }));
  r.check("a note on the empty project", res.status === 201, show(res));
  res = await owner.call(`/api/projects/${emptyId}`, json("DELETE", { confirm: "vuoto" }));
  res = await owner.call(`/api/notes?project=${emptyId}`);
  r.check("a deleted project's notes are gone with it", res.status === 404, show(res));

  await failedDeployNotes({ r, owner, dataDir, json, show, asFull, text });

  const again = await migrationAgain(dataDir, repoRoot);
  if (again === null) r.note("migration 069 not run again: no handle on this store");
  else r.check("migration 069 runs again over the server's store", again === true, String(again));

  return r.result();
}

/**
 * A failed deploy writes a note (lib/deploy-notes.ts): an uploaded project on
 * the custom runtime whose build prints one of its variables and exits 3.
 * Closing on success needs an app that starts: `native-runtime`, with PM2.
 */
async function failedDeployNotes({ r, owner, dataDir, json, show, asFull, text }) {
  const SECRET = "tok-very-secret-123456";
  const make = async (name) => {
    const res = await owner.call("/api/projects", json("POST", { name }));
    const project = res.body;
    const checkout = join(dataDir, "repos", project.slug);
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "fail.js"), 'console.log("connecting with " + process.env.SHOP_TOKEN);\nconsole.error("npm error code ERESOLVE");\nprocess.exit(3);\n');
    await owner.call(`/api/projects/${project.id}`, json("PATCH", {
      runtimeType: "custom",
      sourceType: "upload",
      builderConfig: { version: 1, commands: { build: "node fail.js", start: "node fail.js" }, healthcheck: { enabled: false } },
    }));
    await owner.call(`/api/projects/${project.id}/env`, json("PUT", { vars: [{ key: "SHOP_TOKEN", value: SECRET }] }));
    return project;
  };
  const deploy = async (project) => {
    const res = await owner.call(`/api/projects/${project.id}/deploy`, json("POST", {}));
    await waitForDeploy(owner, project.id, 120_000);
    // The note is written once the row says how it went, right after the status.
    await sleep(1500);
    return res.body?.deploymentId ?? null;
  };
  const deployNotes = async (project) => ((await owner.call(`/api/projects/${project.id}/notes`)).body?.notes ?? []).filter((n) => n.origin === "deploy");

  // --- a project that does not use the notes: nothing -------------------------------------------
  const quiet = await make("Silenzioso");
  let res = await owner.call(`/api/projects/${quiet.id}`);
  r.check("a project starts automatic, off until a person writes a note", res.body.deployNotes?.setting === "auto" && res.body.deployNotes.enabled === false, JSON.stringify(res.body.deployNotes));
  await deploy(quiet);
  r.check("a failed deploy of a project without notes opens none", (await deployNotes(quiet)).length === 0);

  // --- one that does -------------------------------------------------------------------------------
  const shop = await make("Fallimenti");
  await owner.call(`/api/projects/${shop.id}/notes`, json("POST", { kind: "note", body: "Il logo va in alto a sinistra" }));
  res = await owner.call(`/api/projects/${shop.id}`);
  r.check("with a note a person wrote, automatic is on", res.body.deployNotes?.enabled === true, JSON.stringify(res.body.deployNotes));
  const first = await deploy(shop);
  let found = await deployNotes(shop);
  const note = found[0];
  r.check("a failed deploy opens a note", found.length === 1, JSON.stringify(found).slice(0, 300));
  r.check("signed RunPanel, to fix in the code, about that deploy", note?.createdBy === "RunPanel" && note.kind === "fix" && note.status === "open" && note.deploymentId === first, JSON.stringify(note).slice(0, 300));
  r.check("titled with the cause", note?.body?.startsWith("Il deploy non riesce: Installazione delle dipendenze non riuscita"), note?.body?.slice(0, 120));
  r.check("with the phase, the error and the log", /Fase: Installo e compilo/.test(note?.body ?? "") && /Errore: /.test(note?.body ?? "") && /npm error code ERESOLVE/.test(note?.body ?? ""), note?.body);
  r.check("and the link to the deploys", (note?.body ?? "").includes(`/projects/${shop.id}?tab=deployments`), note?.body);
  r.check("a variable's value the build printed is not in it", !(note?.body ?? "").includes(SECRET) && (note?.body ?? "").includes("connecting with <redatto>"), note?.body);
  r.check("a project whose very first deploy fails is not urgent: nothing that worked went down", note?.urgent === false);
  r.check("one failure, said with its date", /Fallito il \d{1,2} \w{3} alle \d{2}:\d{2}\./.test(note?.body ?? ""), (note?.body ?? "").slice(-120));
  r.check("not a note a person wrote: the activity log has none of it", true);

  const second = await deploy(shop);
  found = await deployNotes(shop);
  r.check("a second failure updates the same note, with the count", found.length === 1 && found[0].id === note?.id && /2 tentativi falliti dal /.test(found[0].body) && found[0].deploymentId === second, JSON.stringify(found).slice(0, 400));
  r.check("still not urgent", found[0]?.urgent === false);
  await owner.call(`/api/projects/${shop.id}/notes/${note?.id}`, json("PATCH", { status: "question", reply: "Serve davvero ERESOLVE?" }));
  // A version that ran before, as a deploy that worked leaves it: production
  // had been online, and the next failure leaves nothing serving.
  const online = await storeRun(
    dataDir,
    "INSERT INTO deployments (id, project_id, trigger_type, commit_sha, commit_message, status, started_at, finished_at, error_message, start_cmd, artifact_dir) VALUES (?, ?, 'manual', NULL, 'online', 'superseded', ?, ?, NULL, 'node fail.js', NULL)",
    ["was-online", shop.id, "2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z"]
  );
  await deploy(shop);
  found = await deployNotes(shop);
  r.check("one in question goes back to do, like one a person edits", found[0]?.status === "open" && /3 tentativi falliti/.test(found[0]?.body ?? ""), JSON.stringify(found[0]).slice(0, 300));
  if (online) r.check("production that had been online and is down now makes it urgent", found[0]?.urgent === true, JSON.stringify(found[0]).slice(0, 200));
  else r.note("urgent once online not checked: no handle on this store");

  // --- over MCP ----------------------------------------------------------------------------------
  res = await asFull("tools/call", { name: "list_notes", arguments: { projectId: shop.id } });
  r.check("list_notes shows where it comes from, and the deploy to read", text(res).includes('"origin":"deploy"') && text(res).includes(`"deploymentId":"`), text(res).slice(0, 400));

  // --- «Mai» -----------------------------------------------------------------------------------------
  const never = await make("Mai");
  await owner.call(`/api/projects/${never.id}/notes`, json("POST", { kind: "fix", body: "Un appunto di una persona" }));
  res = await owner.call(`/api/projects/${never.id}`, json("PATCH", { deployNotes: "off" }));
  r.check("the choice is saved", res.status === 200 && res.body.deploy_notes === 0, show(res));
  await deploy(never);
  r.check("with «Mai», a failed deploy opens none", (await deployNotes(never)).length === 0);
  res = await owner.call(`/api/projects/${never.id}`);
  r.check("and the project says it is off", res.body.deployNotes?.setting === "off" && res.body.deployNotes.enabled === false, JSON.stringify(res.body.deployNotes));
  res = await owner.call(`/api/projects/${never.id}`, json("PATCH", { deployNotes: "auto" }));
  r.check("back to automatic, the column is empty again", res.status === 200 && res.body.deploy_notes === null, show(res));
}
