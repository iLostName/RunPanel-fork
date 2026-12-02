import { NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { weeklySummary } from "@/services/notify/weekly";

/**
 * «Vedi l'anteprima»: the weekly summary of the seven days up to now, as the
 * channels would receive it, without sending it.
 *
 * Not under a channel: the summary is the server's and reads the same on
 * every channel, and the dialog of a channel not saved yet can show it too.
 * For whoever holds the Notifications permission, who already reads what the
 * panel says about every project.
 */
export async function GET() {
  const denied = await requirePermission("notifications");
  if (isDenied(denied)) return denied;

  try {
    const { preview } = await weeklySummary();
    return NextResponse.json(preview, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[weekly] Anteprima non preparata:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "L'anteprima non si è potuta preparare: riprova tra poco." }, { status: 500 });
  }
}
