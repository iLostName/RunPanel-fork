import { listChannels } from "@/services/notify/channels";
import { getMe } from "@/services/notify/telegram";

/**
 * «Comandi e bottoni», switched on or off in a channel's dialog: what a save
 * checks first, and what it adds to the channel's settings.
 *
 * On: one channel per server — two loops reading the same bot would take each
 * other's updates, and two bots would leave nobody sure which to talk to —
 * and a bot with a username, which is what the link `t.me/<bot>?start=…` and
 * the commands addressed `/stato@<bot>` in a group need. The name is asked of
 * Telegram, never taken from the browser.
 */
export async function commandsConfig(
  channelId: string | null,
  wanted: boolean,
  token: string
): Promise<{ ok: true; config: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  if (!wanted) return { ok: true, config: { commands: false } };
  const other = (await listChannels()).find((channel) => channel.id !== channelId && channel.kind === "telegram" && channel.config.commands === true);
  if (other) return { ok: false, status: 409, error: `«${other.name}» ha già i comandi accesi: su questo server ne basta uno.` };
  const identity = await getMe(token);
  if (!identity.ok || !identity.bot) return { ok: false, status: 400, error: identity.error ?? "Token rifiutato da Telegram" };
  if (!identity.bot.username) return { ok: false, status: 400, error: "Il bot non ha un nome utente: dagliene uno con @BotFather." };
  return { ok: true, config: { commands: true, botUsername: identity.bot.username } };
}
