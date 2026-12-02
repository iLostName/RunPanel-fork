import { z } from "zod";
import { panelVersion } from "@/lib/version";
import { ROUTES } from "./catalog";
import { PanelCallError, callPanel, type PanelCall, type PanelCaller, type PanelReply } from "./panel-api";

/**
 * The MCP server behind `/api/mcp`: JSON-RPC over Streamable HTTP, stateless.
 *
 * Small on purpose. Every request is answered with one JSON body — the spec
 * allows that instead of an SSE stream — and nothing is kept between requests,
 * so there is no session id to issue, expire or leak. That covers what an
 * assistant needs: `initialize`, `tools/list`, `tools/call`, `ping`, and
 * `prompts/list` / `prompts/get` for the one prompt the panel offers — working
 * through a project's notes, which a client such as Claude Code shows as the
 * command `/mcp__runpanel__appunti`.
 *
 * The tools are thin. A handful of everyday operations have their own, with a
 * schema the assistant can fill without guessing; everything else goes
 * through `api_get` / `api_request` after a look at `list_endpoints`, so the
 * whole panel is reachable — see `services/mcp/catalog.ts`. All of them end in
 * `callPanel`, which means the panel's own routes and guards decide.
 */

export interface McpContext {
  caller: PanelCaller;
  /** A `read` token: write tools are neither listed nor callable. */
  readOnly: boolean;
}

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `RunPanel is a self-hosted deploy panel. It manages projects (apps deployed from GitHub or a ZIP, run with a node/static/docker/compose/custom runtime), services (PostgreSQL, MySQL, MariaDB, Redis, Valkey, MongoDB containers), backups, domains and HTTPS, users and permissions, panel updates, and possibly several servers joined in a cluster.
Every call runs as the user who owns the token, with exactly that user's permissions.
Prefer the dedicated tools. For anything else, call list_endpoints to find the endpoint, then api_get (reads) or api_request (writes).
Ids come from the list_* tools. Pass \`server\` (an id from list_servers) to act on another server of the cluster; omit it for this panel.
Long operations (deploy, backups, restores, updates) answer 202 at once: poll the matching GET until they finish.
Deleting a project or a database moves it to the trash for 7 days: it disappears from list_projects and list_services, api_get /api/trash lists it, and POST /api/trash/{id}/restore brings it back. Deleting for good happens only from the panel in a browser, never through these tools.
Projects can carry notes (list_notes): things to fix and to add that the panel's users wrote for whoever works on the code. Work on them when the user asks (the prompt "appunti" says how), and report on each with update_note.
Apps can send their errors to the panel with the Sentry SDK (list_errors, get_error): grouped, with the stack and what happened before, already cleaned of secrets; notes with origin "error" were made from one.
Notes with origin "deploy" are written by RunPanel itself about a failed deploy: the whole log is in get_deployment with their deploymentId, they close by themselves when a deploy of the branch works again, and those of kind "note" are fixed in the panel (variables, repository access, branch, start command, memory), not in the code.
Error messages from the panel are in Italian.`;

// --- tools ---

interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** Changes something: hidden from a read-only token. */
  write: boolean;
  /** Can delete or overwrite what cannot be got back. */
  destructive?: boolean;
  run(args: never, ctx: McpContext): Promise<ToolResult>;
}

function tool<S extends z.ZodObject>(def: Omit<Tool, "input" | "run"> & { input: S; run(args: z.infer<S>, ctx: McpContext): Promise<ToolResult> }): Tool {
  return def as unknown as Tool;
}

const server = z.string().optional().describe("Cluster server id from list_servers. Omit for this panel.");
const query = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe("Query-string parameters.");
const apiPath = z.string().describe("Endpoint path from list_endpoints with its {params} filled in, e.g. /api/projects/abc123/logs. No query string.");
const id = (what: string) => z.string().min(1).describe(`The ${what} id.`);
const enc = encodeURIComponent;

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function reply(r: PanelReply): ToolResult {
  const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  return text(`HTTP ${r.status}\n${body}`, r.status >= 400);
}

async function call(ctx: McpContext, request: PanelCall): Promise<ToolResult> {
  return reply(await callPanel(ctx.caller, request));
}

/** `owner/name` out of what `git remote get-url origin` prints, or the slug itself; as `GET /api/notes` reads it. */
function repoKey(value: string): string | null {
  const trimmed = value.trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) return trimmed.replace(/\.git$/i, "").toLowerCase();
  const match =
    /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(trimmed) ??
    /^(?:ssh:\/\/)?git@(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/**
 * A production project of a server by its name, slug or repository, among
 * the ones the token's user can see: what `list_notes` finds through
 * `GET /api/notes`, for the tools whose routes are per project.
 */
async function findProject(
  ctx: McpContext,
  want: { project?: string; repo?: string; server?: string }
): Promise<{ id: string } | { error: string }> {
  if (!want.project && !want.repo) return { error: "Indica projectId, project (nome o slug) oppure repo" };
  const wantRepo = want.repo ? repoKey(want.repo) : null;
  if (want.repo && !wantRepo) return { error: "repo va scritto owner/nome, oppure come indirizzo del repository su GitHub" };
  const res = await callPanel(ctx.caller, { method: "GET", path: "/api/projects", server: want.server });
  if (res.status >= 400 || !Array.isArray(res.body)) return { error: `HTTP ${res.status}: elenco dei progetti non disponibile` };
  const name = want.project?.trim().toLowerCase();
  const rows = (res.body as Record<string, unknown>[]).filter((p) => !p.environment_of);
  const match = rows.find((p) => {
    if (name) return [p.id, p.slug, p.name].some((v) => typeof v === "string" && v.toLowerCase() === name);
    const url = typeof p.source_url === "string" ? repoKey(p.source_url) : null;
    return url !== null && url === wantRepo;
  });
  return match && typeof match.id === "string"
    ? { id: match.id }
    : { error: `Nessun progetto ${want.project ? `«${want.project}»` : `deployato da ${want.repo}`} su questo server, fra quelli che puoi vedere` };
}

const TOOLS: Tool[] = [
  tool({
    name: "list_endpoints",
    title: "List API endpoints",
    description:
      "Search the catalog of every RunPanel REST endpoint: method, path, what it does, query parameters and body shape. Use it before api_get / api_request.",
    input: z.object({
      search: z.string().optional().describe("Words that must all appear in the method, path or description, e.g. 'backup policy' or 'domains'."),
    }),
    write: false,
    async run({ search }, ctx) {
      const words = (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const lines = ROUTES.filter((r) => !ctx.readOnly || r.method === "GET")
        .filter((r) => {
          const hay = `${r.method} ${r.path} ${r.summary}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
        .map((r) =>
          [
            `${r.method} ${r.path} — ${r.summary}`,
            r.query && `  query: ${r.query}`,
            r.body && `  body: ${r.body}`,
            r.kind !== "json" && `  (${r.kind}: not readable over MCP)`,
          ]
            .filter(Boolean)
            .join("\n")
        );
      if (lines.length === 0) return text("No endpoint matches. Try fewer or other words.");
      return text(`${lines.length} endpoint(s)${ctx.readOnly ? " (read-only token: GET only)" : ""}\n\n${lines.join("\n")}`);
    },
  }),

  tool({
    name: "api_get",
    title: "Read from the panel API",
    description: "GET any RunPanel endpoint (see list_endpoints) and return its JSON.",
    input: z.object({ path: apiPath, query, server }),
    write: false,
    run: ({ path, query, server }, ctx) => call(ctx, { method: "GET", path, query, server }),
  }),

  tool({
    name: "api_request",
    title: "Change something through the panel API",
    description:
      "POST / PUT / PATCH / DELETE any RunPanel endpoint (see list_endpoints for the body shape). Can create, change, delete and restart anything the user is allowed to.",
    input: z.object({
      method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
      path: apiPath,
      query,
      body: z.unknown().optional().describe("JSON body, as described by list_endpoints."),
      server,
    }),
    write: true,
    destructive: true,
    run: ({ method, path, query, body, server }, ctx) => call(ctx, { method, path, query, body, server }),
  }),

  tool({
    name: "list_servers",
    title: "List servers",
    description: "Every server of the cluster (just this one when there is no cluster): id, name, role, reachability, version, resource summary and warnings.",
    input: z.object({}),
    write: false,
    run: (_args, ctx) => call(ctx, { method: "GET", path: "/api/cluster/servers" }),
  }),

  tool({
    name: "list_projects",
    title: "List projects",
    description: "Projects on one server with their status, runtime, deploy count, last deploy and linked services.",
    input: z.object({ server }),
    write: false,
    run: ({ server }, ctx) => call(ctx, { method: "GET", path: "/api/projects", server }),
  }),

  tool({
    name: "get_project",
    title: "Get a project",
    description: "Everything about one project: settings, source, runtime, build config, access rules, mounts, public names (hosts).",
    input: z.object({ projectId: id("project"), server }),
    write: false,
    run: ({ projectId, server }, ctx) => call(ctx, { method: "GET", path: `/api/projects/${enc(projectId)}`, server }),
  }),

  tool({
    name: "get_project_logs",
    title: "Get project logs",
    description: "The running app's recent output (source=process), or the last 50 deployments with their status (source=deployments).",
    input: z.object({
      projectId: id("project"),
      source: z.enum(["process", "deployments"]).default("process"),
      server,
    }),
    write: false,
    run: ({ projectId, source, server }, ctx) =>
      call(ctx, {
        method: "GET",
        path: `/api/projects/${enc(projectId)}/logs`,
        query: source === "process" ? { source: "process" } : undefined,
        server,
      }),
  }),

  tool({
    name: "get_deployment",
    title: "Get a deployment",
    description:
      "One deployment's status and build log. Poll it after deploy_project until it is no longer pending/building. " +
      "'waiting' is a push (or a deploy asked with waitForCi) waiting for GitHub's checks to be green before its deploy starts — the app online is untouched meanwhile, and ci_state says how many checks are done. " +
      "'skipped' is a push that was not deployed: the reason is in error_message (red CI, CI not finished in time, superseded by a newer push, no watched folder touched).",
    input: z.object({
      deploymentId: id("deployment"),
      tail: z.number().int().min(1).max(10000).optional().describe("Only the last N lines of the build log."),
      server,
    }),
    write: false,
    run: ({ deploymentId, tail, server }, ctx) =>
      call(ctx, { method: "GET", path: `/api/deployments/${enc(deploymentId)}`, query: { tail }, server }),
  }),

  tool({
    name: "get_project_env",
    title: "Get project environment variables",
    description: "A project's environment variables. Values are masked unless reveal is true and the user may see them.",
    input: z.object({ projectId: id("project"), reveal: z.boolean().default(false), server }),
    write: false,
    run: ({ projectId, reveal, server }, ctx) =>
      call(ctx, {
        method: "GET",
        path: `/api/projects/${enc(projectId)}/env`,
        query: reveal ? { reveal: "true" } : undefined,
        server,
      }),
  }),

  tool({
    name: "list_services",
    title: "List services",
    description: "Database and cache services (PostgreSQL, MySQL, MariaDB, Redis, Valkey, MongoDB) on one server, with status and the project each is linked to.",
    input: z.object({ server }),
    write: false,
    run: ({ server }, ctx) => call(ctx, { method: "GET", path: "/api/services", server }),
  }),

  tool({
    name: "get_service",
    title: "Get a service",
    description: "Everything about one service: status, version, ports, env injection, access rules, mounts.",
    input: z.object({ serviceId: id("service"), server }),
    write: false,
    run: ({ serviceId, server }, ctx) => call(ctx, { method: "GET", path: `/api/services/${enc(serviceId)}`, server }),
  }),

  tool({
    name: "deploy_project",
    title: "Deploy a project",
    description:
      "Queue a deploy (pull and build the latest source) or a rebuild of the current one. Answers at once with a deploymentId: follow it with get_deployment.",
    input: z.object({
      projectId: id("project"),
      mode: z.enum(["deploy", "rebuild"]).default("deploy"),
      commitSha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional().describe("Deploy and pin this commit (GitHub source, deploy mode only)."),
      waitForCi: z
        .boolean()
        .optional()
        .describe("Wait for GitHub's checks on the commit to be green, then deploy it (GitHub source, deploy mode only). The deployment is 'waiting' meanwhile."),
      server,
    }),
    write: true,
    run: ({ projectId, mode, commitSha, waitForCi, server }, ctx) =>
      call(ctx, {
        method: "POST",
        path: `/api/projects/${enc(projectId)}/deploy`,
        body: { mode, ...(commitSha ? { commitSha } : {}), ...(waitForCi ? { waitForCi: true } : {}) },
        server,
      }),
  }),

  tool({
    name: "control_project",
    title: "Start, stop or restart a project",
    description: "Start, stop or restart a project's running app.",
    input: z.object({ projectId: id("project"), action: z.enum(["start", "stop", "restart"]), server }),
    write: true,
    run: ({ projectId, action, server }, ctx) =>
      call(ctx, { method: "POST", path: `/api/projects/${enc(projectId)}/control`, body: { action }, server }),
  }),

  tool({
    name: "set_project_env",
    title: "Set project environment variables",
    description:
      "Add, change or remove some of a project's environment variables and keep the rest. Takes effect on the next deploy or restart. Needs the right to see the current values.",
    input: z.object({
      projectId: id("project"),
      set: z.record(z.string(), z.string()).optional().describe("Variables to add or change: { KEY: value }."),
      unset: z.array(z.string()).optional().describe("Keys to remove."),
      server,
    }),
    write: true,
    async run({ projectId, set, unset, server }, ctx) {
      const path = `/api/projects/${enc(projectId)}/env`;
      // Read to merge and written back: the values never reach the assistant,
      // so this is no reveal in the activity log (services/env-reveal.ts).
      const current = await callPanel(ctx.caller, { method: "GET", path, query: { reveal: "true" }, server }, { internalRead: true });
      if (current.status >= 400) return reply(current);
      const list = Array.isArray(current.body) ? (current.body as { key: string; value: string }[]) : [];
      // The route replaces the whole set: writing back masked values would
      // replace every secret with the mask.
      if (list.some((v) => v.value === "••••••••")) {
        return text("The current values are masked for this user, so they cannot be kept: use api_request PUT with the complete list instead.", true);
      }
      const merged = new Map(list.map((v) => [v.key, v.value]));
      for (const key of unset ?? []) merged.delete(key);
      for (const [key, value] of Object.entries(set ?? {})) merged.set(key, value);
      return call(ctx, { method: "PUT", path, body: { vars: [...merged].map(([key, value]) => ({ key, value })) }, server });
    },
  }),

  tool({
    name: "list_notes",
    title: "List project notes",
    description:
      "The notes ('Appunti') people wrote on projects for whoever works on the code: kind fix (something broken), feature (something to add) or note (context), each with a status (open, doing, question, done), who wrote it and the last reply. origin 'deploy' marks one RunPanel wrote about a failed deploy, with the deploymentId to read in get_deployment. Find the project of the folder you work in with repo = the output of git remote get-url origin; or pass projectId, or project (name or slug). With none of them: every project of the server with pending notes. In working order: question, doing, open (urgent first, then oldest), done.",
    input: z.object({
      projectId: z.string().min(1).optional().describe("The project id, when known."),
      project: z.string().min(1).optional().describe("The project's name or slug."),
      repo: z.string().min(1).optional().describe("'owner/name', or the repository's URL as git remote get-url origin prints it (https or ssh)."),
      status: z.enum(["pending", "done", "all"]).default("pending").describe("pending = open, doing and question."),
      server,
    }),
    write: false,
    run: ({ projectId, project, repo, status, server }, ctx) =>
      projectId
        ? call(ctx, { method: "GET", path: `/api/projects/${enc(projectId)}/notes`, query: status === "all" ? undefined : { status }, server })
        : call(ctx, { method: "GET", path: "/api/notes", query: { status, ...(project ? { project } : {}), ...(repo ? { repo } : {}) }, server }),
  }),

  tool({
    name: "update_note",
    title: "Report on a project note",
    description:
      "Say where a note stands: status 'doing' when you start on it; 'done' with a short reply saying what you changed (files, commit) once it is done; 'question' with a reply asking exactly what is missing when it cannot be done as written. The reply is shown to the person in the panel: plain text, in the language of the note. Leave the person's own text alone.",
    input: z.object({
      projectId: id("project"),
      noteId: id("note"),
      status: z.enum(["open", "doing", "question", "done"]).optional(),
      reply: z.string().max(10000).optional().describe("What was done, or what is missing. Empty clears it."),
      server,
    }),
    write: true,
    run: ({ projectId, noteId, status, reply, server }, ctx) =>
      call(ctx, {
        method: "PATCH",
        path: `/api/projects/${enc(projectId)}/notes/${enc(noteId)}`,
        body: { ...(status ? { status } : {}), ...(reply !== undefined ? { reply } : {}) },
        server,
      }),
  }),

  tool({
    name: "add_note",
    title: "Add a project note",
    description:
      "Write a new note on a project, for its people to read in the panel — for example something found while working on another note that should be dealt with later. kind: fix (something broken), feature (something to add), note (context).",
    input: z.object({
      projectId: id("project"),
      kind: z.enum(["fix", "feature", "note"]),
      body: z.string().min(1).max(10000).describe("The note, first line as its title."),
      urgent: z.boolean().optional(),
      server,
    }),
    write: true,
    run: ({ projectId, kind, body, urgent, server }, ctx) =>
      call(ctx, {
        method: "POST",
        path: `/api/projects/${enc(projectId)}/notes`,
        body: { kind, body, ...(urgent !== undefined ? { urgent } : {}) },
        server,
      }),
  }),

  tool({
    name: "list_errors",
    title: "List an app's errors",
    description:
      "The errors a project's app sent with the Sentry SDK (the 'Errori' tab), already cleaned of secrets and personal data: each with its title, where it happens (function · file), status (open, resolved, ignored, regressed = resolved and came back), environment, how many events in all and in the last 24 hours, first and last seen, and the release (commit) it was last seen in. Find the project with projectId, project (name or slug) or repo (the output of git remote get-url origin). Change a status with api_request: PATCH /api/projects/{projectId}/errors/{issueId} { action: 'resolve'|'resolve-next-deploy'|'ignore'|'reopen' }.",
    input: z.object({
      projectId: z.string().min(1).optional().describe("The project id, when known."),
      project: z.string().min(1).optional().describe("The project's name or slug."),
      repo: z.string().min(1).optional().describe("'owner/name', or the repository's URL as git remote get-url origin prints it."),
      status: z.enum(["watch", "resolved", "ignored", "all"]).default("watch").describe("watch = open and regressed."),
      q: z.string().max(200).optional().describe("Text to find in the title or in where."),
      server,
    }),
    write: false,
    run: async ({ projectId, project, repo, status, q, server }, ctx) => {
      const found = projectId ? { id: projectId } : await findProject(ctx, { project, repo, server });
      if ("error" in found) return text(found.error, true);
      return call(ctx, { method: "GET", path: `/api/projects/${enc(found.id)}/errors`, query: { status, ...(q ? { q } : {}) }, server });
    },
  }),

  tool({
    name: "get_error",
    title: "Get one of an app's errors",
    description:
      "One error of a project's app with its newest event (or the one asked for): the exception and its chained causes, the stack with the app's own frames marked in_app and the lines of code when the SDK sent them, the breadcrumbs before it, the request (method, URL, cleaned headers), tags, release and environment, and the deploy it appeared with. Everything was cleaned of secrets and personal data before it was stored.",
    input: z.object({
      projectId: id("project"),
      issueId: id("error"),
      event: z.string().min(1).optional().describe("An event's id, or the SDK's event_id; default the newest."),
      server,
    }),
    write: false,
    run: ({ projectId, issueId, event, server }, ctx) =>
      call(ctx, { method: "GET", path: `/api/projects/${enc(projectId)}/errors/${enc(issueId)}`, query: event ? { event } : undefined, server }),
  }),

  tool({
    name: "control_service",
    title: "Start, stop or restart a service",
    description: "Start, stop or restart a database / cache service container.",
    input: z.object({ serviceId: id("service"), action: z.enum(["start", "stop", "restart"]), server }),
    write: true,
    run: ({ serviceId, action, server }, ctx) =>
      call(ctx, { method: "POST", path: `/api/services/${enc(serviceId)}/control`, body: { action }, server }),
  }),
];

// --- prompts ---

/**
 * The one prompt: work through a project's notes. It is the user's own request
 * — a client inserts it as the user's message when they pick it — and it says
 * how: which tool finds the notes, the order, how to report on each, and what
 * not to do unasked. In Italian, like the panel and most notes.
 */
const NOTES_PROMPT = {
  name: "appunti",
  title: "Lavora sugli appunti",
  description:
    "Leggi gli appunti di un progetto di RunPanel (cose da sistemare, da aggiungere) e falli uno per uno nel codice, rispondendo su ciascuno nel pannello.",
  arguments: [
    {
      name: "progetto",
      description: "Nome, slug o id del progetto. Vuoto: il progetto del repository della cartella in cui lavori.",
      required: false,
    },
  ],
};

function notesPromptText(project: string | null, readOnly: boolean): string {
  const find = project
    ? `chiama list_notes con project="${project.replace(/"/g, "'")}" (o con projectId, se è un id).`
    : "ricava il repository con `git remote get-url origin` nella cartella di lavoro e chiama list_notes con repo uguale a quell'indirizzo.";
  const report = readOnly
    ? [
        "   - questo token di RunPanel è in sola lettura: non puoi aggiornare gli appunti nel pannello, quindi alla fine riporta qui, per ciascuno, cosa hai fatto o cosa manca.",
      ]
    : [
        "   - prima di cominciarne uno, mettilo in \"doing\" con update_note;",
        "   - quando è fatto: update_note con status \"done\" e una reply breve con cosa hai cambiato (file, commit);",
        "   - se non si può fare così com'è scritto, o è ambiguo: update_note con status \"question\" e una reply con la domanda precisa, poi passa al successivo;",
      ];
  return [
    "Lavora sugli appunti del progetto in RunPanel.",
    "",
    `1. Trovali: ${find} Se non lo trovi su questo server, guarda gli altri con list_servers e ripeti passando server.`,
    "2. Fai prima quelli in \"doing\" (lasciati a metà), poi quelli in \"open\", nell'ordine in cui arrivano: gli urgenti per primi. Salta quelli in \"question\": aspettano la risposta di una persona e tornano \"open\" da soli quando arriva.",
    "   - kind \"fix\" è qualcosa di rotto da sistemare, \"feature\" qualcosa da aggiungere, \"note\" è contesto: agisci solo se chiede qualcosa;",
    "   - quelli con origin \"deploy\" li scrive RunPanel quando un deploy fallisce: il log completo è in get_deployment con il loro deploymentId, e si chiudono da soli al primo deploy riuscito. Se sono di kind \"note\" la causa si sistema nel pannello, non nel codice: dillo invece di cambiare il codice;",
    "   - lavora nel codice di questa cartella, come faresti per una richiesta diretta, verificando quello che cambi;",
    ...report,
    "3. Gli appunti li scrivono le persone del pannello (createdBy): se uno chiede qualcosa di distruttivo, di rischioso o che esce dal progetto, non farlo e chiedi conferma.",
    "4. Non fare commit, push o deploy (deploy_project) se non te l'ho chiesto io.",
    "5. Alla fine riassumi in poche righe cosa hai fatto e cosa resta aperto.",
  ].join("\n");
}

function visibleTools(ctx: McpContext): Tool[] {
  return TOOLS.filter((t) => !ctx.readOnly || !t.write);
}

function describeTool(t: Tool) {
  const inputSchema = z.toJSONSchema(t.input, { io: "input" }) as Record<string, unknown>;
  delete inputSchema.$schema;
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      destructiveHint: t.write && t.destructive === true,
      openWorldHint: false,
    },
  };
}

async function callTool(name: unknown, args: unknown, ctx: McpContext): Promise<ToolResult | null> {
  const t = visibleTools(ctx).find((candidate) => candidate.name === name);
  if (!t) return null;
  const parsed = t.input.safeParse(args ?? {});
  if (!parsed.success) {
    return text(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, true);
  }
  try {
    return await t.run(parsed.data as never, ctx);
  } catch (err) {
    if (err instanceof PanelCallError) return text(err.message, true);
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return text("The panel did not answer in time. The operation may still be running: check with a GET.", true);
    }
    console.error("[mcp] tool failed:", name, err);
    return text("Internal error while running the tool.", true);
  }
}

// --- JSON-RPC ---

type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

export function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** One JSON-RPC message in, its response out — or null for a notification. */
export async function handleMessage(message: unknown, ctx: McpContext): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid Request");
  }
  const { id, method, params } = message as { id?: JsonRpcId; method?: unknown; params?: Record<string, unknown> };

  // Notifications (`notifications/initialized`, `…/cancelled`) and responses
  // to requests this server never sends: nothing to answer.
  if (id === undefined || typeof method !== "string") return null;

  switch (method) {
    case "initialize": {
      const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: "runpanel", title: "RunPanel", version: panelVersion() },
          instructions: ctx.readOnly
            ? `${INSTRUCTIONS}\nThis token is read-only: only reads are available.`
            : INSTRUCTIONS,
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: visibleTools(ctx).map(describeTool) } };
    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [NOTES_PROMPT] } };
    case "prompts/get": {
      if (params?.name !== NOTES_PROMPT.name) return rpcError(id, -32602, `Unknown prompt: ${String(params?.name)}`);
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
      const raw = typeof args.progetto === "string" ? args.progetto.trim().slice(0, 200) : "";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: NOTES_PROMPT.description,
          messages: [{ role: "user", content: { type: "text", text: notesPromptText(raw || null, ctx.readOnly) } }],
        },
      };
    }
    case "tools/call": {
      const result = await callTool(params?.name, params?.arguments, ctx);
      if (!result) return rpcError(id, -32602, `Unknown tool: ${String(params?.name)}`);
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
