/**
 * Telegram's Bot API, for the suites: an HTTP server on 127.0.0.1 that answers
 * the calls the panel makes as Telegram does, and lets a suite play the
 * people on the other side.
 *
 * The panel is pointed here by `RUNPANEL_TELEGRAM_API` (accepted only on a
 * loopback address, lib/telegram-commands.ts), and its bot listens in a server
 * whose timers are off because of `RUNPANEL_TELEGRAM_POLL=1`.
 *
 *   getMe, sendMessage, editMessageText, editMessageReplyMarkup,
 *   answerCallbackQuery   recorded, answered `ok`
 *   getUpdates            the updates from `offset` on; with none and a
 *                         `timeout`, held open until one arrives or the time
 *                         is up — long polling, as Telegram does it
 *
 * `conflict` makes getUpdates answer 409, as Telegram does when another
 * program reads the same bot; `revoked` tokens get 401.
 */
import { createServer } from "node:http";

export async function startTelegram({ username = "runpanel_test_bot" } = {}) {
  const calls = [];
  const queue = [];
  const held = new Set();
  const revoked = new Set();
  let conflict = false;
  let nextUpdate = 5000;
  let nextMessage = 100;

  const reply = (res, status, body) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  };

  const ready = (offset) => queue.filter((update) => update.update_id >= offset);

  const release = (entry) => {
    if (!held.has(entry)) return;
    held.delete(entry);
    clearTimeout(entry.timer);
    reply(entry.res, 200, { ok: true, result: ready(entry.offset) });
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec((req.url ?? "").split("?")[0]);
      if (!match) return reply(res, 404, { ok: false, error_code: 404, description: "Not Found" });
      const [, token, method] = match;
      let body = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      } catch {
        body = {};
      }
      const call = { token, method, body, at: Date.now(), messageId: null };
      calls.push(call);
      if (revoked.has(token)) return reply(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });

      switch (method) {
        case "getMe":
          return reply(res, 200, { ok: true, result: { id: 777000, is_bot: true, first_name: "RunPanel", username } });
        case "sendMessage": {
          call.messageId = nextMessage++;
          return reply(res, 200, { ok: true, result: { message_id: call.messageId, chat: { id: Number(body.chat_id) }, text: body.text } });
        }
        case "editMessageText":
        case "editMessageReplyMarkup":
        case "answerCallbackQuery":
          return reply(res, 200, { ok: true, result: true });
        case "getUpdates": {
          if (conflict) {
            return reply(res, 409, {
              ok: false,
              error_code: 409,
              description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
            });
          }
          const offset = typeof body.offset === "number" ? body.offset : 0;
          const now = ready(offset);
          if (now.length > 0 || !body.timeout) return reply(res, 200, { ok: true, result: now });
          const entry = { res, offset, timer: null };
          entry.timer = setTimeout(() => release(entry), Math.min(Number(body.timeout), 50) * 1000);
          held.add(entry);
          // The panel gave up on it — switched off, or reloaded: it is no longer open.
          res.on("close", () => {
            if (held.has(entry)) {
              held.delete(entry);
              clearTimeout(entry.timer);
            }
          });
          return undefined;
        }
        default:
          return reply(res, 404, { ok: false, error_code: 404, description: "Not Found: method not found" });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  const push = (update) => {
    const full = { update_id: nextUpdate++, ...update };
    queue.push(full);
    for (const entry of [...held]) release(entry);
    return full;
  };

  return {
    url,
    username,
    calls,
    /** The calls of one method, oldest first. */
    of: (method) => calls.filter((call) => call.method === method),
    /** What the bot sent to one chat, oldest first, with the id Telegram gave each message. */
    sentTo(chatId) {
      return calls
        .filter((call) => call.method === "sendMessage" && String(call.body.chat_id) === String(chatId))
        .map((call) => ({ ...call.body, message_id: call.messageId }));
    },
    /** A message written to the bot. */
    message({ from, chat, text }) {
      return push({ message: { message_id: nextMessage++, date: Math.floor(Date.now() / 1000), from: { is_bot: false, ...from }, chat, text } });
    },
    /** A button pressed under one of the bot's messages. */
    press({ from, chat, messageId, data, markup = null }) {
      return push({
        callback_query: {
          id: `cb-${nextUpdate}`,
          from: { is_bot: false, ...from },
          message: { message_id: messageId, chat, ...(markup ? { reply_markup: markup } : {}) },
          data,
        },
      });
    },
    /** Questions left open by the panel right now. */
    openPolls: () => held.size,
    /** Answer every question held open, with nothing. */
    releaseAll() {
      for (const entry of [...held]) release(entry);
    },
    setConflict(value) {
      conflict = value;
    },
    revoke(token) {
      revoked.add(token);
    },
    async until(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return predicate();
    },
    close() {
      for (const entry of [...held]) release(entry);
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
