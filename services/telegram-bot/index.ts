import { getDb, nowIso } from "@/lib/db";
import { BOT_CONFLICT, BOT_UNAUTHORIZED, commandsOn } from "@/lib/telegram-commands";
import { listChannels, type ChannelRecord } from "@/services/notify/channels";
import { redactFor } from "@/services/notify/deliver";
import { getUpdates } from "@/services/notify/telegram";
import { botState, listeningFor, seenChats, type SeenChat } from "./state";

export { listeningFor };
import { handleUpdate, type BotContext } from "./updates";

/**
 * The Telegram bot that listens: one per server, for the one channel with
 * «Comandi e bottoni» on.
 *
 * Long polling, not a webhook: Telegram's webhook wants a public HTTPS
 * address, which a panel behind NAT or on a laptop does not have — the reason
 * the channel was outbound only. So one question at a time stays open with
 * Telegram for up to fifty seconds (`getUpdates`), for messages and pressed
 * buttons only, and every update is handled before the next is asked for.
 * The offset is saved after each one: a restart reads from where it stopped,
 * and an update handled twice does no harm, since every button works once.
 *
 *  - 401: the token was refused. The loop stops until the channel changes.
 *  - 409: another program, or another server of the cluster, reads the same
 *    bot (or it has a webhook). Five minutes' pause and the reason on the
 *    channel; the panel never removes a webhook by itself.
 *  - anything else: waits growing from 5 seconds to 5 minutes, the reason on
 *    the channel with every secret out of it (`redactFor`).
 *
 * Started from `instrumentation.ts` behind `RUNPANEL_DISABLE_SCHEDULERS`, and
 * reloaded by the routes whenever a channel changes. Switched off, nothing
 * stays open with Telegram.
 */

const POLL_TIMEOUT_S = 50;
const CONFLICT_PAUSE_MS = 5 * 60_000;
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** The channel whose bot listens, if any: the first with the commands on. */
export async function botChannel(): Promise<ChannelRecord | null> {
  return (await listChannels()).find(commandsOn) ?? null;
}

/** Start listening, for good: from the timers' start, or the suite's. */
export function startTelegramBot(): void {
  const state = botState();
  if (state.started) return;
  state.started = true;
  void reloadTelegramBot();
}

/**
 * Stop what listens and listen again for the channel as it is now — or not at
 * all. Called by every route that changes a channel; a no-op where the bot
 * was never started, as in a server whose timers are off.
 */
export async function reloadTelegramBot(): Promise<void> {
  const state = botState();
  if (!state.started) return;
  const generation = ++state.generation;
  state.controller?.abort();
  state.controller = null;
  state.channelId = null;
  let channel: ChannelRecord | null = null;
  try {
    channel = await botChannel();
  } catch (err) {
    console.error("[telegram-bot] Canali non letti:", err instanceof Error ? err.message : err);
  }
  if (generation !== state.generation || !channel) return;
  state.channelId = channel.id;
  void listen(channel, generation).catch((err) => console.error("[telegram-bot] Ascolto interrotto:", err instanceof Error ? err.message : err));
}

/** The chats that wrote to the bot lately, while it listens: what «Rileva» shows instead of asking Telegram. */
export function chatsSeenBy(channelId: string): SeenChat[] | null {
  return listeningFor(channelId) ? seenChats() : null;
}

async function readOffset(channelId: string): Promise<number | null> {
  const db = await getDb();
  const row = await db.selectFrom("notification_channels").select("bot_offset").where("id", "=", channelId).executeTakeFirst();
  return row?.bot_offset === null || row?.bot_offset === undefined ? null : Number(row.bot_offset);
}

async function saveState(channelId: string, fields: { offset?: number; error?: string | null; seen?: boolean }): Promise<void> {
  try {
    const db = await getDb();
    await db
      .updateTable("notification_channels")
      .set({
        ...(fields.offset !== undefined ? { bot_offset: fields.offset } : {}),
        ...(fields.error !== undefined ? { bot_error: fields.error ? fields.error.slice(0, 500) : null } : {}),
        ...(fields.seen ? { bot_seen_at: nowIso() } : {}),
      })
      .where("id", "=", channelId)
      .execute();
  } catch (err) {
    console.error("[telegram-bot] Stato del bot non salvato:", err instanceof Error ? err.message : err);
  }
}

/** A pause that ends early when the loop is no longer the current one. */
async function pause(ms: number, generation: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && botState().generation === generation) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, end - Date.now())).unref?.());
  }
}

async function listen(channel: ChannelRecord, generation: number): Promise<void> {
  const state = botState();
  const token = String(channel.secrets.botToken ?? "");
  const ctx: BotContext = {
    channel,
    token,
    botUsername: typeof channel.config.botUsername === "string" ? channel.config.botUsername : null,
  };
  let offset = await readOffset(channel.id);
  let backoff = BACKOFF_FIRST_MS;

  while (state.generation === generation) {
    const controller = new AbortController();
    state.controller = controller;
    const res = await getUpdates(token, offset, POLL_TIMEOUT_S, controller.signal);
    if (state.generation !== generation) return;

    if (res.ok) {
      backoff = BACKOFF_FIRST_MS;
      await saveState(channel.id, { seen: true, error: null });
      for (const update of res.updates) {
        if (state.generation !== generation) return;
        offset = update.update_id + 1;
        try {
          await handleUpdate(ctx, update);
        } catch (err) {
          console.error("[telegram-bot] Aggiornamento non gestito:", redactFor(channel, err instanceof Error ? err.message : String(err)));
        }
        await saveState(channel.id, { offset });
      }
      continue;
    }

    if (res.code === 401 || res.code === 404) {
      await saveState(channel.id, { error: BOT_UNAUTHORIZED });
      console.warn(`[telegram-bot] «${channel.name}»: ${BOT_UNAUTHORIZED}`);
      return;
    }
    if (res.code === 409) {
      await saveState(channel.id, { error: BOT_CONFLICT });
      console.warn(`[telegram-bot] «${channel.name}»: ${BOT_CONFLICT}`);
      await pause(CONFLICT_PAUSE_MS, generation);
      continue;
    }
    const error = redactFor(channel, res.network ? `Telegram non risponde: ${res.error}` : `Telegram ha risposto ${res.code}: ${res.error}`);
    await saveState(channel.id, { error });
    await pause(Math.max(backoff, res.retryAfterMs ?? 0), generation);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}
