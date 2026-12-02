import { telegramApiBase } from "@/lib/telegram-commands";

/**
 * The Telegram Bot API, in the calls this panel needs.
 *
 * Outbound only, which is the whole reason this is the right channel here. A
 * self-hosted panel very often lives where nothing can reach it — behind NAT,
 * on a Tailscale network, on a laptop — and the same argument that made
 * `services/deploy-poll.ts` exist applies to notifications: a channel that
 * needs an inbound webhook does not work, and one that only ever dials out
 * works from anywhere with an internet connection.
 *
 * Talking *to* the bot keeps that rule: with «Comandi e bottoni» on, one
 * channel per server asks Telegram for what was written to it, holding the
 * question open for up to fifty seconds (`getUpdates`, long polling,
 * services/telegram-bot/). Still a call out, never a webhook. With the switch
 * off, `getUpdates` is used once, on demand, only so the settings screen can
 * find the chat id without asking somebody to talk to @userinfobot first.
 */

/** Long enough for a slow network, short enough not to hold a deploy's tail. */
const TIMEOUT_MS = 10_000;

/** Telegram's, or the test suite's stand-in on this machine (lib/telegram-commands.ts). */
function apiBase(): string {
  return telegramApiBase(process.env);
}

export interface TelegramResult {
  ok: boolean;
  /** Telegram's own wording, which is usually the useful part. */
  error?: string;
  /** A network failure, a 5xx or a 429: worth one more try in a moment. */
  retryable?: boolean;
  /** What Telegram asked for with a 429, when it said. */
  retryAfterMs?: number;
  /** The message sent, for the buttons it carries and for editing it later. */
  messageId?: number;
}

interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
  /** Set by `call` when Telegram was never reached, or did not answer in JSON. */
  network?: boolean;
}

async function call<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<TelegramResponse<T>> {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const stop = () => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    const res = await fetch(`${apiBase()}/bot${token}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: "no-store",
    });

    // Telegram answers 4xx with a JSON body that explains itself far better
    // than the status code does, so the body is read either way.
    const json = (await res.json()) as TelegramResponse<T>;
    return json;
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      description: aborted ? `Nessuna risposta entro ${Math.round(timeoutMs / 1000)}s` : reason(err),
      network: true,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

function reason(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Telegram's `description` field, translated where it is famously unhelpful.
 *
 * "chat not found" is the one everybody hits, and on its own it sounds like a
 * bug in the panel rather than the one thing the operator has to do.
 */
function explain(description: string | undefined, chatId: string): string {
  const text = description ?? "errore sconosciuto";

  if (/chat not found/i.test(text)) {
    return `Chat ${chatId} non trovata. Apri una conversazione con il bot e mandagli un messaggio qualsiasi: finché non gli scrivi tu, un bot non può scriverti.`;
  }
  if (/bot was blocked/i.test(text)) {
    return "Il bot è stato bloccato da questa chat.";
  }
  if (/unauthorized/i.test(text)) {
    return "Token del bot rifiutato: ricontrollalo con @BotFather.";
  }
  if (/can't parse entities/i.test(text)) {
    // Ours to fix, not the operator's, so say so rather than showing the raw
    // parser complaint.
    return `Messaggio rifiutato dal parser di Telegram (${text}). È un bug di formattazione del pannello.`;
  }
  return text;
}

/** A row of buttons under a message: one that sends data back to the bot, or a link. */
export type InlineButton = { text: string; callback_data: string } | { text: string; url: string };
export interface InlineKeyboard {
  inline_keyboard: InlineButton[][];
}

export async function sendMessage(
  token: string,
  chatId: string,
  html: string,
  extra: { keyboard?: InlineKeyboard | null; replyTo?: number | null } = {}
): Promise<TelegramResult> {
  const res = await call<{ message_id?: number }>(token, "sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    // A notification about a deploy should not unfurl the repository link into
    // a card that is taller than the message.
    link_preview_options: { is_disabled: true },
    ...(extra.keyboard ? { reply_markup: extra.keyboard } : {}),
    ...(extra.replyTo ? { reply_parameters: { message_id: extra.replyTo, allow_sending_without_reply: true } } : {}),
  });

  if (res.ok) return { ok: true, messageId: typeof res.result?.message_id === "number" ? res.result.message_id : undefined };
  return failure(res, chatId);
}

function failure(res: TelegramResponse<unknown>, chatId: string): TelegramResult {
  const code = res.error_code ?? 0;
  return {
    ok: false,
    error: explain(res.description, chatId),
    retryable: res.network === true || code === 429 || code >= 500,
    retryAfterMs: res.parameters?.retry_after ? res.parameters.retry_after * 1000 : undefined,
  };
}

/** A message the bot sent, said again: its text, and its buttons or none. */
export async function editMessage(
  token: string,
  chatId: string,
  messageId: number,
  html: string,
  keyboard: InlineKeyboard | null = null
): Promise<TelegramResult> {
  const res = await call<unknown>(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: keyboard ?? { inline_keyboard: [] },
  });
  // "message is not modified" is Telegram saying the text was already that: fine.
  if (res.ok || /not modified/i.test(res.description ?? "")) return { ok: true };
  return failure(res, chatId);
}

/** Only the buttons of a message: what is left of an alert once one of them was used. */
export async function editButtons(token: string, chatId: string, messageId: number, keyboard: InlineKeyboard): Promise<TelegramResult> {
  const res = await call<unknown>(token, "editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: keyboard });
  if (res.ok || /not modified/i.test(res.description ?? "")) return { ok: true };
  return failure(res, chatId);
}

/**
 * The answer to a pressed button. With `alert`, a box only the person who
 * pressed sees: a refusal is theirs, not the group's.
 */
export async function answerCallback(token: string, callbackId: string, text?: string, alert = false): Promise<TelegramResult> {
  const res = await call<unknown>(token, "answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text: text.slice(0, 200), show_alert: alert } : {}),
  });
  return res.ok ? { ok: true } : failure(res, "");
}

/** One update, as much of it as the bot reads. */
export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; is_bot?: boolean; username?: string; first_name?: string };
    chat: { id: number; type?: string; title?: string; username?: string; first_name?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number; is_bot?: boolean; username?: string; first_name?: string };
    message?: {
      message_id: number;
      chat: { id: number; type?: string };
      reply_markup?: InlineKeyboard;
    };
    data?: string;
  };
}

export type UpdatesResult =
  | { ok: true; updates: TelegramUpdate[] }
  | { ok: false; code: number; error: string; network: boolean; retryAfterMs?: number };

/**
 * What was written to the bot since `offset`, waiting up to `timeoutS`
 * seconds for something to arrive — long polling, the one way to listen
 * without being reachable. Only messages and pressed buttons are asked for.
 */
export async function getUpdates(token: string, offset: number | null, timeoutS: number, signal: AbortSignal): Promise<UpdatesResult> {
  const res = await call<TelegramUpdate[]>(
    token,
    "getUpdates",
    { ...(offset !== null ? { offset } : {}), timeout: timeoutS, allowed_updates: ["message", "callback_query"] },
    { timeoutMs: (timeoutS + 15) * 1000, signal }
  );
  if (res.ok && Array.isArray(res.result)) return { ok: true, updates: res.result };
  return {
    ok: false,
    code: res.error_code ?? 0,
    error: res.description ?? "errore sconosciuto",
    network: res.network === true,
    retryAfterMs: res.parameters?.retry_after ? res.parameters.retry_after * 1000 : undefined,
  };
}

export interface BotIdentity {
  id: number;
  username: string | null;
  name: string | null;
}

/** Who this token belongs to — the cheapest way to check it is valid. */
export async function getMe(token: string): Promise<{ ok: boolean; bot?: BotIdentity; error?: string }> {
  const res = await call<{ id: number; username?: string; first_name?: string }>(token, "getMe");
  if (!res.ok || !res.result) {
    return { ok: false, error: explain(res.description, "") };
  }
  return {
    ok: true,
    bot: {
      id: res.result.id,
      username: res.result.username ?? null,
      name: res.result.first_name ?? null,
    },
  };
}

export interface TelegramChat {
  id: string;
  title: string;
  kind: string;
}

/**
 * The chats that have written to this bot recently.
 *
 * The one piece of friction in setting a bot up is finding the chat id, and
 * every guide answers it with "message @userinfobot" or "open this URL in your
 * browser and read the JSON". The panel can just look: send the bot a message,
 * press the button, pick your name from the list.
 *
 * `getUpdates` returns nothing once a webhook is registered on the bot, and
 * nothing for messages older than 24 hours. Both are reported as "no chats
 * found" with the instruction to write to it, which is the right next step in
 * either case.
 */
export async function discoverChats(token: string): Promise<{ ok: boolean; chats?: TelegramChat[]; error?: string }> {
  /** A channel post has no `first_name`; a private chat has no `title`. */
  interface Chat {
    id: number;
    type?: string;
    title?: string;
    username?: string;
    first_name?: string;
  }
  interface Update {
    message?: { chat?: Chat };
    channel_post?: { chat?: Chat };
  }

  const res = await call<Update[]>(token, "getUpdates", { limit: 100, timeout: 0 });
  if (!res.ok || !res.result) return { ok: false, error: explain(res.description, "") };

  const seen = new Map<string, TelegramChat>();
  for (const update of res.result) {
    const chat = update.message?.chat ?? update.channel_post?.chat;
    if (!chat) continue;
    const id = String(chat.id);
    if (seen.has(id)) continue;
    seen.set(id, {
      id,
      title: chat.title ?? chat.first_name ?? (chat.username ? `@${chat.username}` : id),
      kind: chat.type ?? "private",
    });
  }

  return { ok: true, chats: [...seen.values()] };
}
