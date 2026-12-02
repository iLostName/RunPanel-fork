import { NextRequest, NextResponse } from "next/server";
import { isBrowserSession } from "@/lib/auth";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { consumeRateLimit } from "@/lib/rate-limit";
import { botChannel } from "@/services/telegram-bot";
import { createLinkCode, linkOfUser, unlinkUser } from "@/services/telegram-bot/links";

/**
 * The signed-in account and the Telegram bot of this server (Account ›
 * Telegram): whether there is a bot to talk to, whether this account is
 * linked to a Telegram account, a new link, and unlinking.
 *
 * Linking happens in Telegram: POST gives a link `t.me/<bot>?start=<code>`,
 * valid ten minutes, and the bot links whoever presses Avvia with it. From a
 * browser session only, never with an API token: whoever is linked acts from
 * the chat as this account.
 *
 * Of the panel serving the page, like the push devices: each server has its
 * own bot.
 */

/**
 * With a bot that listens, this account's link to it. Without one, any link
 * the account still has — the commands switched off, say — so the page can
 * still show it and take it away.
 */
async function current(userId: string) {
  const channel = await botChannel();
  const link = channel ? await linkOfUser(userId, channel.id) : await linkOfUser(userId);
  return {
    available: channel !== null,
    botUsername: channel && typeof channel.config.botUsername === "string" ? channel.config.botUsername : null,
    link: link ? { username: link.tgUsername, telegramId: link.tgUserId, linkedAt: link.createdAt, lastUsedAt: link.lastUsedAt } : null,
  };
}

export async function GET() {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  return NextResponse.json(await current(ctx.session.user.id), { headers: { "Cache-Control": "no-store" } });
}

export async function POST() {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  // A person at a browser, here or on the panel that forwarded the call
  // (lib/auth.ts): never a token, here or through another server.
  if (!isBrowserSession(ctx.session)) {
    return NextResponse.json({ error: "Si collega dal pannello, non con un token", code: "browser_only" }, { status: 403 });
  }
  const channel = await botChannel();
  const botUsername = channel && typeof channel.config.botUsername === "string" ? channel.config.botUsername : null;
  if (!channel || !botUsername) {
    return NextResponse.json(
      { error: "Su questo server il bot non ascolta: chi gestisce le notifiche accende «Comandi e bottoni» nel canale Telegram." },
      { status: 409 }
    );
  }
  const limit = await consumeRateLimit(`telegram-link:${ctx.session.user.id}`, 10, 10 * 60_000);
  if (!limit.allowed) {
    return NextResponse.json({ error: `Troppi link in poco tempo: riprova tra ${limit.retryAfter} secondi.` }, { status: 429 });
  }
  const { code, expiresAt } = await createLinkCode(ctx.session.user.id, channel.id);
  return NextResponse.json({ url: `https://t.me/${botUsername}?start=${code}`, expiresAt }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest) {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;
  const removed = await unlinkUser(ctx.session.user.id);
  if (removed === 0) return NextResponse.json({ error: "Questo account non è collegato a Telegram" }, { status: 404 });
  await audit({
    userId: ctx.session.user.id,
    category: "security",
    action: "account.telegram.unlink",
    scope: "user",
    scopeId: ctx.session.user.id,
    detail: "dal pannello",
    request,
  });
  return NextResponse.json({ ok: true, ...(await current(ctx.session.user.id)) });
}
