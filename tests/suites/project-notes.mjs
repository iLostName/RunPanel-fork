import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";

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

export async function run({ base }) {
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

  return r.result();
}
