import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * A project's notes, the rules (lib/project-notes.ts): the title a list
 * shows, the order the list and the assistant work in, and what a change does
 * to a note's state and dates — the same whether it comes from the panel or
 * from the assistant over MCP. And the wizard sending the GitHub account a
 * repository was picked from. Standalone: neither file has imports.
 */
export const meta = { name: "project-notes-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("project-notes-unit");
  const lib = await import(pathToFileURL(join(repoRoot, "lib", "project-notes.ts")).href);
  const plan = await import(pathToFileURL(join(repoRoot, "lib", "new-project-plan.ts")).href);
  const { noteTitle, compareNotes, applyNoteChange, isNoteKind, isNoteStatus, NOTE_KINDS, NOTE_STATUSES, KIND_TEXT, STATUS_TEXT } = lib;

  // --- titles -------------------------------------------------------------------------
  r.check("the title is the first line", noteTitle("Il carrello non si svuota\nSu iPhone") === "Il carrello non si svuota");
  r.check("blank lines before it are skipped", noteTitle("\n\n  Titolo  \naltro") === "Titolo");
  r.check("a long first line is cut with an ellipsis", noteTitle("x".repeat(200)).length === 120 && noteTitle("x".repeat(200)).endsWith("…"));
  r.check("Windows line ends too", noteTitle("Uno\r\nDue") === "Uno");
  r.check("nothing has an empty title", noteTitle("   ") === "");

  // --- the words ---------------------------------------------------------------------------
  r.check("every kind has words", NOTE_KINDS.every((k) => KIND_TEXT[k].label && KIND_TEXT[k].forAi));
  r.check("every state has words", NOTE_STATUSES.every((s) => STATUS_TEXT[s].label));
  r.check("kinds and states are recognised", isNoteKind("fix") && !isNoteKind("bug") && isNoteStatus("question") && !isNoteStatus("closed"));

  // --- order -------------------------------------------------------------------------------
  const note = (id, status, extra = {}) => ({
    id,
    projectId: "p",
    kind: "fix",
    status,
    body: id,
    urgent: false,
    reply: null,
    replyBy: null,
    replyAt: null,
    createdBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    doneAt: null,
    ...extra,
  });
  const list = [
    note("done-old", "done", { doneAt: "2026-02-01T00:00:00.000Z" }),
    note("open-new", "open", { createdAt: "2026-01-03T00:00:00.000Z" }),
    note("done-new", "done", { doneAt: "2026-03-01T00:00:00.000Z" }),
    note("question", "question"),
    note("open-old", "open", { createdAt: "2026-01-02T00:00:00.000Z" }),
    note("open-urgent", "open", { urgent: true, createdAt: "2026-01-09T00:00:00.000Z" }),
    note("doing", "doing"),
  ].sort(compareNotes);
  const order = list.map((n) => n.id).join(",");
  r.check(
    "what waits on an answer, what is under way, then what is to do urgent first and oldest first, then what is done newest first",
    order === "question,doing,open-urgent,open-old,open-new,done-new,done-old",
    order
  );

  // --- changes -------------------------------------------------------------------------------
  const now = "2026-06-01T10:00:00.000Z";
  const open = { status: "open", body: "Testo", reply: null, doneAt: null };

  let next = applyNoteChange(open, { status: "done" }, "a@b.it", now);
  r.check("reaching done stamps when", next.status === "done" && next.doneAt === now);
  next = applyNoteChange({ ...open, status: "done", doneAt: "2026-05-01T00:00:00.000Z" }, { status: "done", reply: "ok" }, "a@b.it", now);
  r.check("staying done keeps the first date", next.doneAt === "2026-05-01T00:00:00.000Z");
  next = applyNoteChange({ ...open, status: "done", doneAt: "2026-05-01T00:00:00.000Z" }, { status: "open" }, "a@b.it", now);
  r.check("reopening clears it", next.status === "open" && next.doneAt === null);

  const asked = { status: "question", body: "Cambia il colore", reply: "Quale colore?", doneAt: null };
  next = applyNoteChange(asked, { body: "Cambia il colore in blu" }, "a@b.it", now);
  r.check("answering a question by editing the note puts it back to do", next.status === "open");
  next = applyNoteChange(asked, { body: "Cambia il colore" }, "a@b.it", now);
  r.check("the same text is not an answer", next.status === "question");
  next = applyNoteChange(asked, { body: "Altro testo", status: "done" }, "a@b.it", now);
  r.check("a state asked for in the same change wins", next.status === "done");
  next = applyNoteChange({ ...open, status: "doing" }, { body: "Nuovo testo" }, "a@b.it", now);
  r.check("editing a note under way leaves it under way", next.status === "doing");

  next = applyNoteChange(open, { status: "done", reply: "  Fatto in cart.ts  " }, "Claude (a@b.it)", now);
  r.check("a reply is stored trimmed, with who and when", next.reply?.text === "Fatto in cart.ts" && next.reply.by === "Claude (a@b.it)" && next.reply.at === now);
  next = applyNoteChange(open, { reply: "   " }, "a@b.it", now);
  r.check("an empty reply clears it, author and date too", next.reply?.text === null && next.reply.by === null && next.reply.at === null);
  next = applyNoteChange(open, { reply: null }, "a@b.it", now);
  r.check("null clears it", next.reply?.text === null);
  next = applyNoteChange(open, { status: "doing" }, "a@b.it", now);
  r.check("no reply asked for leaves the reply alone", next.reply === undefined);

  // --- the wizard and the account ----------------------------------------------------------------
  const base = {
    source: { kind: "github", url: "https://github.com/acme/shop", branch: "main", accountId: "42" },
    runtime: "node",
    presetId: null,
    web: true,
    port: 3000,
    commands: { install: "", build: "", start: "" },
    autoDeploy: false,
    env: [],
    database: null,
    address: null,
  };
  r.check("a repository picked from an account's list goes through it", plan.configureBody(base).githubAccountId === "42");
  r.check("no account: automatic, nothing sent", !("githubAccountId" in plan.configureBody({ ...base, source: { ...base.source, accountId: null } })));
  r.check("a ZIP has no account", !("githubAccountId" in plan.configureBody({ ...base, source: { kind: "zip" } })));

  return r.result();
}
