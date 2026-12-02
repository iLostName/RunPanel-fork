import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { isAsleep, type SleepMinutes } from "@/lib/sleep";
import { sleepActionSchema, sleepSettingsSchema } from "@/lib/validation";
import { lockHolder, busyMessage } from "@/services/project-lock";
import { canApply, proxyProbe, wakeApplied } from "@/services/proxy";
import { applySleep, putToSleep, sleepBlockersFor, sleepView, wakeProject } from "@/services/sleep";
import { saveSleepSettings, sleepSettingsOf } from "@/services/sleep/store";
import { trafficAvailability } from "@/services/traffic/settings";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The app's sleep: whether it is on and after how long, whether it can be,
 * and how it has been sleeping — when it fell asleep, its last wake and how
 * long that took, the wakes of today, a wake that failed. For the expert: the
 * last visit, the connections open now, and when it would fall asleep.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;
  const view = await sleepView(projectId);
  if (!view) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  return NextResponse.json(view, NO_STORE);
}

async function readJson(request: NextRequest): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

/**
 * Turn it on or off, and choose after how many minutes. Refused, with the
 * reason, while something keeps it from working: a static site, no name
 * served by nginx, the traffic statistics off or nginx not there. Applied to
 * nginx before the answer, which says whether it took. Turned off while it
 * sleeps, the app is woken up.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "config", action: "project.sleep.settings", scope: "project", scopeId: async () => (await params).projectId }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;
    const body = await readJson(request);
    if (body === undefined) return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    const parsed = sleepSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
    }

    const db = await getDb();
    const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    const blockers = await sleepBlockersFor(project);
    // A preview's sleep is its production's to choose, on or off.
    const preview = blockers.find((blocker) => blocker.code === "preview");
    if (preview || (parsed.data.enabled && blockers.length > 0)) {
      const blocker = preview ?? blockers[0];
      return NextResponse.json({ error: blocker.message, code: blocker.code, blockers }, { status: 409 });
    }

    await saveSleepSettings(projectId, { enabled: parsed.data.enabled, idleMinutes: parsed.data.idleMinutes as SleepMinutes });
    const applied = await applySleep(projectId);
    // Off while asleep: nothing would put it back to sleep, so it wakes now.
    if (!parsed.data.enabled && isAsleep(project)) void wakeProject(projectId, "manual");
    const view = await sleepView(projectId);
    return NextResponse.json({ ...view, applied }, NO_STORE);
  });
}

/**
 * "Addormenta ora" and "Sveglia ora". Answers 202 at once; the GET says how
 * it went. Asleep by hand only where nginx already has the wake for its
 * names, so nothing the app sleeps through is out of reach.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const body = await readJson(request);
  const parsed = sleepActionSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Azione non valida" }, { status: 400 });
  const { action } = parsed.data;
  const { projectId } = await params;

  return withAudit(request, { category: "deploy", action: action === "sleep" ? "project.sleep.now" : "project.wake.now", scope: "project", scopeId: projectId }, async () => {
    const denied = await requireProject(projectId, "control");
    if (isDenied(denied)) return denied;
    const db = await getDb();
    const project = await db.selectFrom("projects").selectAll().where("id", "=", projectId).executeTakeFirst();
    if (!project) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
    if (lockHolder(projectId)) return NextResponse.json({ error: busyMessage(projectId) }, { status: 409 });

    if (action === "wake") {
      if (!isAsleep(project)) return NextResponse.json({ error: "L'app non dorme." }, { status: 409 });
      void wakeProject(projectId, "manual");
      return NextResponse.json({ accepted: true, action }, { status: 202 });
    }

    const { settings } = await sleepSettingsOf(project);
    if (!settings.enabled) return NextResponse.json({ error: "Il sonno di questa app è spento: accendilo prima." }, { status: 409 });
    if (project.status !== "running") return NextResponse.json({ error: "L'app non è in esecuzione: non c'è niente da addormentare." }, { status: 409 });
    // The traffic suite's stand-in for nginx has no nginx to write the wake into.
    const standIn = trafficAvailability(await proxyProbe()).test;
    if (!wakeApplied(projectId) && !standIn) {
      const found = await proxyProbe();
      return NextResponse.json(
        {
          error: canApply(found)
            ? "nginx non ha ancora la configurazione per svegliarla: salva di nuovo il sonno, poi riprova."
            : `nginx non è pronto: ${found.detail}`,
        },
        { status: 409 }
      );
    }
    void putToSleep(projectId, "manual").then((result) => {
      if (!result.ok) console.warn(`[sleep] Addormenta ora non riuscito: ${result.error}`);
    });
    return NextResponse.json({ accepted: true, action }, { status: 202 });
  });
}
