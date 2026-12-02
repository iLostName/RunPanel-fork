import { ALERT_ACTION_TTL_MS, callbackData, telegramLabel, type ActionButton } from "@/lib/notify-actions";
import { commandsOn } from "@/lib/telegram-commands";
import { mintAction } from "@/services/notify/actions";
import type { ChannelRecord } from "@/services/notify/channels";
import type { InlineButton, InlineKeyboard } from "@/services/notify/telegram";

/**
 * The buttons under an alert on the channel whose bot listens
 * (lib/notify-actions.ts decides which): «🔄 Riavvia», «⏪ Torna a abc1234»,
 * «🚀 Deploy comunque» and «Apri», a link that needs the panel's public
 * address, like the link in the text. A message that joins several alerts has
 * «Apri» alone, to the notification centre.
 *
 * A button in a chat is nobody's until it is pressed: whoever presses decides,
 * with their own permissions, and a refusal is said to them alone. Without
 * «Comandi e bottoni», nothing: the channel sends exactly what it always sent.
 */

function originOf(link: string | null): string | null {
  if (!link) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

export async function alertKeyboard(
  channel: ChannelRecord,
  message: { id: string; event: string; link: string | null; actions?: readonly ActionButton[] }
): Promise<{ keyboard: InlineKeyboard; ids: string[] } | null> {
  if (!commandsOn(channel)) return null;
  const origin = originOf(message.link);
  if (message.event === "digest") {
    return origin ? { keyboard: { inline_keyboard: [[{ text: "Apri", url: `${origin}/notifications` }]] }, ids: [] } : null;
  }

  const row: InlineButton[] = [];
  const ids: string[] = [];
  for (const button of message.actions ?? []) {
    if (button.kind === "open") {
      if (origin) row.push({ text: telegramLabel(button), url: `${origin}/projects/${encodeURIComponent(button.projectId)}` });
      continue;
    }
    try {
      const minted = await mintAction({
        kind: button.kind,
        ttlMs: ALERT_ACTION_TTL_MS,
        projectId: button.projectId,
        deploymentId: button.deploymentId ?? null,
        commitSha: button.commitSha ?? null,
        channelId: channel.id,
        chatId: typeof channel.config.chatId === "string" ? channel.config.chatId : null,
        notificationId: message.id,
        // A restart goes at once; going back, or deploying over a red CI, asks.
        asks: button.kind !== "restart",
      });
      ids.push(minted.id);
      row.push({ text: telegramLabel(button), callback_data: callbackData("a", minted.token) });
    } catch (err) {
      console.error("[telegram-bot] Bottone dell'avviso non creato:", err instanceof Error ? err.message : err);
    }
  }
  return row.length > 0 ? { keyboard: { inline_keyboard: [row] }, ids } : null;
}
