import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { trafficSettingsSchema } from "@/lib/validation";
import { applyProxy, canApply, proxyProbe, type ApplyResult } from "@/services/proxy";
import { domainsTrafficView } from "@/services/traffic";
import { loadTrafficSettings, saveTrafficSettings, trafficAvailability } from "@/services/traffic/settings";

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * This server's traffic statistics: the switch, whether its nginx can write
 * the names' logs, and where the reader is in each of them.
 *
 * Behind `host`, like the rest of the Domains page: turning them on rewrites
 * every block of an nginx that serves the whole machine.
 */
export async function GET() {
  const denied = await requirePermission("host");
  if (isDenied(denied)) return denied;
  return NextResponse.json(await domainsTrafficView(), NO_STORE);
}

/**
 * Turn the statistics on or off, applied to nginx before answering, like the
 * maintenance page: at most nginx's own thirty seconds. Where nginx takes no
 * configuration the switch is saved all the same, `applied` is null and
 * `notApplied` says why — it is applied with the first apply that can be.
 */
export async function PUT(request: NextRequest) {
  const denied = await requirePermission("host");
  if (isDenied(denied)) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = trafficSettingsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }

  const current = await loadTrafficSettings();
  const next = {
    enabled: parsed.data.enabled,
    copyToNginxLog: parsed.data.copyToNginxLog ?? current.copyToNginxLog,
    // A new choice clears what the panel said when it last turned them off.
    problem: null,
  };
  await saveTrafficSettings(next);

  const found = await proxyProbe();
  let applied: ApplyResult | null = null;
  if (canApply(found)) applied = await applyProxy();
  const availability = trafficAvailability(found);

  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: next.enabled ? "domain.traffic.enable" : "domain.traffic.disable",
    scope: "permission",
    scopeId: "host",
    detail: next.enabled && next.copyToNginxLog ? "anche nel log di nginx" : null,
    request,
  });

  const view = await domainsTrafficView();
  return NextResponse.json(
    { ...view, applied, notApplied: applied ? null : (availability.reason ?? found.detail) },
    NO_STORE
  );
}
