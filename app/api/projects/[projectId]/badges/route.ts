import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { PROJECT_ACTIONS, satisfies } from "@/lib/authz";
import { badgeSettingsSchema } from "@/lib/validation";
import { badgeSettingsOf, saveBadges } from "@/services/badges/store";
import { invalidateBadges } from "@/services/badges/serve";
import { badgesView } from "@/services/badges/view";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The project's README badges (lib/badge.ts): whether each is on, in which
 * words, and — for whoever can change the project's settings — their
 * addresses and what to paste in a README. A badge's address works for anyone
 * who has it, which is why reading the project is not enough to see it.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "view");
  if (isDenied(denied)) return denied;
  const view = await badgesView(projectId, { canEdit: satisfies(denied.access, PROJECT_ACTIONS.settings), request });
  return NextResponse.json(view, NO_STORE);
}

/** Switch them on or off, from the settings' save bar. The first save makes their secret. */
export async function PUT(request: NextRequest, { params }: Params) {
  // «deploy: sì, uptime: no», for the activity log.
  let detail: string | null = null;
  return withAudit(request, { category: "config", action: "project.badges", scope: "project", scopeId: async () => (await params).projectId, detail: () => detail }, async () => {
    const { projectId } = await params;
    const denied = await requireProject(projectId, "settings");
    if (isDenied(denied)) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = badgeSettingsSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json({ error: issue?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
    }

    const saved = badgeSettingsOf(await saveBadges(projectId, parsed.data));
    // A badge switched off answers 404 from the next request, not in a minute.
    invalidateBadges();
    const yes = (on: boolean) => (on ? "sì" : "no");
    detail = `deploy: ${yes(saved.deploy)}, uptime: ${yes(saved.uptime)}, uptime ${saved.uptimePeriod}, lingua ${saved.lang}`;
    return NextResponse.json(await badgesView(projectId, { canEdit: true, request }), NO_STORE);
  });
}
