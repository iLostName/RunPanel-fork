import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { audit, withAudit } from "@/lib/audit";
import { firstIssue, updateChannelSchema } from "@/lib/notify-schema";
import { ChannelUpdateError, deleteChannel, getChannel, resetBotState, toPublic, updateChannel } from "@/services/notify/channels";
import { getMe } from "@/services/notify/telegram";
import { reloadTelegramBot } from "@/services/telegram-bot";
import { commandsConfig } from "@/services/telegram-bot/settings";

/**
 * One channel: edit it, or remove it.
 *
 * An edit sends only what changed. A blank or absent secret keeps the stored
 * one, which is how the screen can show "configurato" and still save a new
 * name without ever having had the token.
 *
 * A Telegram channel also carries «Comandi e bottoni» (`config.commands`):
 * one channel per server may have it, and the bot's name comes from Telegram
 * when it is switched on or its token changes. Every change reloads the bot,
 * which then listens for the channel as it is now — or stops.
 */

type Params = { params: Promise<{ channelId: string }> };

export async function PATCH(request: NextRequest, { params }: Params) {
  const { channelId } = await params;
  return withAudit(request, { category: "system", action: "notifications.channel.update", scope: "permission", scopeId: "notifications" }, async () => {
    const denied = await requirePermission("notifications");
    if (isDenied(denied)) return denied;

    const current = await getChannel(channelId);
    if (!current) return NextResponse.json({ error: "Canale non trovato" }, { status: 404 });

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = updateChannelSchema(current.kind).safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: firstIssue(parsed.error.issues), details: parsed.error.issues }, { status: 400 });
    }

    const token = (parsed.data.secrets as { botToken?: string } | undefined)?.botToken;
    if (current.kind === "telegram" && token) {
      const identity = await getMe(token);
      if (!identity.ok) {
        return NextResponse.json({ error: identity.error ?? "Token rifiutato da Telegram" }, { status: 400 });
      }
    }

    const wasOn = current.kind === "telegram" && current.config.commands === true;
    const wanted = current.kind === "telegram" ? (parsed.data.config as { commands?: boolean } | undefined)?.commands : undefined;
    // Switched on or off now, or on already under a token that changes: its name is the new bot's.
    const deciding = wanted !== undefined ? wanted : wasOn && token ? true : undefined;
    let extra: Record<string, unknown> = {};
    if (deciding !== undefined) {
      const prepared = await commandsConfig(current.id, deciding, token ?? String(current.secrets.botToken ?? ""));
      if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: prepared.status });
      extra = prepared.config;
    }

    try {
      const channel = await updateChannel(current, parsed.data, extra);
      const isOn = channel.kind === "telegram" && channel.config.commands === true;
      // A new bot, or one that starts listening: it reads from what arrives next.
      if ((isOn && !wasOn) || (current.kind === "telegram" && token)) await resetBotState(channel.id);
      if (isOn !== wasOn) {
        await audit({
          userId: denied.session.user.id,
          category: "system",
          action: isOn ? "notifications.bot.enable" : "notifications.bot.disable",
          scope: "permission",
          scopeId: "notifications",
          detail: channel.name,
          request,
        });
      }
      await reloadTelegramBot();
      return NextResponse.json({ channel: toPublic((await getChannel(channel.id)) ?? channel) });
    } catch (err) {
      if (err instanceof ChannelUpdateError) return NextResponse.json({ error: err.message }, { status: 400 });
      throw err;
    }
  });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const { channelId } = await params;
  return withAudit(request, { category: "system", action: "notifications.channel.delete", scope: "permission", scopeId: "notifications" }, async () => {
    const denied = await requirePermission("notifications");
    if (isDenied(denied)) return denied;

    if (!(await deleteChannel(channelId))) {
      return NextResponse.json({ error: "Canale non trovato" }, { status: 404 });
    }
    // Its bot, if it listened, stops; its links went with it.
    await reloadTelegramBot();
    return NextResponse.json({ ok: true });
  });
}
