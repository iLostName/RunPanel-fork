import { MemoryRateLimit } from "@/lib/memory-rate-limit";

/**
 * What the bot keeps in memory, on `globalThis`: the routes and the timers of
 * `instrumentation` do not share module instances, and a route that switches
 * the commands off has to reach the loop a timer started.
 *
 *  - `generation` is bumped by every reload; a loop that sees it change stops,
 *    and `controller` cuts the question it left open with Telegram;
 *  - `chats` are the ones that wrote to the bot lately, for «Rileva», which
 *    must not ask Telegram itself while the loop is listening — it would take
 *    the loop's updates;
 *  - the two limits are per person, in memory: a stranger writing to the bot
 *    costs no write to the store (`lib/memory-rate-limit.ts`).
 */

export interface SeenChat {
  id: string;
  title: string;
  kind: string;
  at: number;
}

export interface BotState {
  /** `startTelegramBot` ran: timers are on, or the suite asked for the bot. */
  started: boolean;
  generation: number;
  controller: AbortController | null;
  /** The channel the loop listens for, while it does. */
  channelId: string | null;
  chats: Map<string, SeenChat>;
  /** 20 updates a minute per Telegram account. */
  perPerson: MemoryRateLimit;
  /** «Non ti conosco» once an hour per Telegram account, then silence. */
  strangers: MemoryRateLimit;
}

const globalRef = globalThis as typeof globalThis & { __runpanelTelegramBot?: BotState };

export function botState(): BotState {
  return (globalRef.__runpanelTelegramBot ??= {
    started: false,
    generation: 0,
    controller: null,
    channelId: null,
    chats: new Map(),
    perPerson: new MemoryRateLimit({ max: 20, windowMs: 60_000, maxKeys: 5000 }),
    strangers: new MemoryRateLimit({ max: 1, windowMs: 3_600_000, maxKeys: 5000 }),
  });
}

/** Whether the loop listens for this channel now. */
export function listeningFor(channelId: string): boolean {
  const state = botState();
  return state.started && state.channelId === channelId;
}

const MAX_CHATS = 50;

/** A chat that wrote to the bot, newest last. */
export function rememberChat(chat: { id: number; type?: string; title?: string; username?: string; first_name?: string }): void {
  const chats = botState().chats;
  const id = String(chat.id);
  chats.delete(id);
  chats.set(id, {
    id,
    title: chat.title ?? chat.first_name ?? (chat.username ? `@${chat.username}` : id),
    kind: chat.type ?? "private",
    at: Date.now(),
  });
  while (chats.size > MAX_CHATS) chats.delete(chats.keys().next().value as string);
}

/** The chats seen lately, newest first. */
export function seenChats(): SeenChat[] {
  return [...botState().chats.values()].reverse();
}
