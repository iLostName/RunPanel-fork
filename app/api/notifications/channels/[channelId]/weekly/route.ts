import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { consumeRateLimit } from "@/lib/rate-limit";
import { isMailReady } from "@/services/mail";
import { getChannel } from "@/services/notify/channels";
import { sendWeeklyNow } from "@/services/notify/weekly";

/**
 * «Invia ora un'anteprima»: the weekly summary of the last seven days, to
 * this channel, now — whether or not the channel has its summary switched
 * on, and without touching when the scheduled one goes.
 *
 * Like «Invia una prova»: 200 with the reason inside when it did not get
 * there, a few seconds at most because it is not retried, and five a minute
 * per account so the button cannot flood whatever the channel points at.
 */

type Params = { params: Promise<{ channelId: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { channelId } = await params;
  // The channel's name in the activity log, once it is known to exist.
  let name: string | null = null;
  return withAudit(request, { category: "system", action: "notifications.channel.weekly", scope: "permission", scopeId: "notifications", detail: () => name }, async () => {
    const denied = await requirePermission("notifications");
    if (isDenied(denied)) return denied;

    const channel = await getChannel(channelId);
    if (!channel) return NextResponse.json({ error: "Canale non trovato" }, { status: 404 });
    name = channel.name;

    const limit = await consumeRateLimit(`notify-weekly:${denied.session.user.id}`, 5, 60_000);
    if (!limit.allowed) {
      return NextResponse.json(
        { error: `Troppi invii di fila: riprova tra ${limit.retryAfter} secondi.` },
        { status: 429, headers: { "Retry-After": String(limit.retryAfter) } }
      );
    }

    if (channel.kind === "email" && !(await isMailReady())) {
      return NextResponse.json({
        ok: false,
        error: "Il server di posta non è configurato: lo imposta il proprietario, in Impostazioni › Generale › Server di posta.",
      });
    }

    const result = await sendWeeklyNow(channel);
    return NextResponse.json(result.ok ? { ok: true } : { ok: false, error: result.error });
  });
}
