import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { requireHostIfReaching } from "@/lib/host-guard";
import { getDb } from "@/lib/db";
import { errorSettingsSchema } from "@/lib/validation";
import { clearErrors, readSource, saveSettings, settingsOf } from "@/services/errors/store";
import { applyProxySoon } from "@/services/proxy";
import { environmentFilter, errorsOwner, errorsView, readListQuery } from "@/services/errors/view";
import { forgetIngestStats } from "@/services/errors/ingest";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The errors of a project's app, sent with the SDKs of Sentry (see
 * lib/error-rules.ts): the settings, the counts and a page of errors. An
 * environment answers with its production's, filtered on its own
 * environment.
 *
 *   ?status=watch (default: open and regressed) | resolved | ignored | all
 *   ?environment=<name>   production only: one environment
 *   ?q=<text>             in the title and in «dove»
 *   ?sort=last (default) | frequent | new
 *   ?before=<cursor>      the `next` of the previous page
 *
 * Reading needs the project's logs; the DSN and its key only whoever
 * manages the project.
 */
async function projectRow(projectId: string) {
  const db = await getDb();
  return db
    .selectFrom("projects")
    .select(["id", "slug", "name", "environment_of", "environment", "runtime_type", "builder_config"])
    .where("id", "=", projectId)
    .executeTakeFirst();
}

export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "logs");
  if (isDenied(denied)) return denied;
  const project = await projectRow(projectId);
  if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const view = await errorsView(project, {
    canManage: satisfies(denied.access, PROJECT_ACTIONS.settings),
    canTriage: satisfies(denied.access, PROJECT_ACTIONS["errors.triage"]),
    query: readListQuery(request.nextUrl.searchParams),
    request,
  });
  return NextResponse.json(view, NO_STORE);
}

/**
 * Switch the collection, choose what the app is handed and from where a
 * browser may send. Changing what the app receives — `SENTRY_DSN` and the
 * rest — needs the right to write its variables, and the host permission for
 * a project that reaches the host, as `PUT …/env` does.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  let detail: string | null = null;
  return withAudit(request, { category: "config", action: "project.errors.settings", scope: "project", scopeId: async () => (await params).projectId, detail: () => detail }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = errorSettingsSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json({ error: issue?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
    }
    const project = await projectRow(projectId);
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    const owner = errorsOwner(project);

    const change = parsed.data;
    const touchesApp = change.injectEnv !== undefined || change.browserKey !== undefined || change.dsnAddress !== undefined || change.tunnel !== undefined;
    if (touchesApp) {
      if (!satisfies(denied.access, PROJECT_ACTIONS["env.write"])) {
        return NextResponse.json({ error: "Non hai il permesso di cambiare le variabili di questo progetto" }, { status: 403 });
      }
      const noHost = await requireHostIfReaching(denied.principal, owner, "cambiare le variabili di un progetto che gira sull'host");
      if (noHost) return noHost;
    }

    const before = settingsOf(await readSource(owner));
    const saved = settingsOf(await saveSettings(owner, change));
    // The tunnel is a location in the blocks of the project's names: written again when it comes or goes.
    if ((before.enabled && before.tunnel) !== (saved.enabled && saved.tunnel)) applyProxySoon();
    const yes = (on: boolean) => (on ? "sì" : "no");
    detail =
      `raccolta: ${yes(saved.enabled)}, SENTRY_DSN all'app: ${yes(saved.injectEnv)}` +
      `${saved.browserKey ? `, browser: ${saved.browserKey}` : ""}, conservazione ${saved.retentionDays} giorni`;
    const view = await errorsView(project, {
      canManage: true,
      canTriage: satisfies(denied.access, PROJECT_ACTIONS["errors.triage"]),
      query: readListQuery(request.nextUrl.searchParams),
      request,
    });
    return NextResponse.json(view, NO_STORE);
  });
}

/** «Svuota»: every error, with its events. From an environment, only that environment's. The settings stay. */
export async function DELETE(request: NextRequest, { params }: Params) {
  let detail: string | null = null;
  return withAudit(request, { category: "config", action: "project.errors.delete", scope: "project", scopeId: async () => (await params).projectId, detail: () => detail }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;
    const project = await projectRow(projectId);
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    const environment = await environmentFilter(project);
    const owner = errorsOwner(project);
    const removed = await clearErrors(owner, environment);
    if (!environment) forgetIngestStats(owner);
    detail = environment ? `tutti gli errori di ${environment} (${removed})` : `tutti gli errori (${removed})`;
    return NextResponse.json({ success: true, removed });
  });
}
