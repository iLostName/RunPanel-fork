import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { canEditUser } from "@/lib/authz";
import { getUser, getUserAccess } from "@/lib/users";
import { linkOfUser, unlinkUser } from "@/services/telegram-bot/links";

/**
 * Someone else's link to the Telegram bot, for whoever manages users: whether
 * there is one, and taking it away — a phone lost, a Telegram account that is
 * no longer theirs. Whoever is linked acts from the chat as that account, so
 * the same rule as every other change to an account decides who may
 * (`canEditUser`). The person unlinks themselves from Account › Telegram.
 */

type Params = { params: Promise<{ userId: string }> };

const notFound = () => NextResponse.json({ error: "Utente non trovato" }, { status: 404 });

export async function GET(_request: NextRequest, { params }: Params) {
  const denied = await requirePermission("users.manage");
  if (isDenied(denied)) return denied;
  const { userId } = await params;
  if (!(await getUser(userId))) return notFound();
  const link = await linkOfUser(userId);
  return NextResponse.json(
    { link: link ? { username: link.tgUsername, telegramId: link.tgUserId, linkedAt: link.createdAt, lastUsedAt: link.lastUsedAt } : null },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const denied = await requirePermission("users.manage");
  if (isDenied(denied)) return denied;
  const { userId } = await params;
  const target = await getUser(userId);
  if (!target) return notFound();
  if (!canEditUser(denied.principal, { isOwner: target.is_owner === 1, userId, access: await getUserAccess(userId) })) {
    return NextResponse.json({ error: "Questo account non è modificabile da te" }, { status: 403 });
  }
  if ((await unlinkUser(userId)) === 0) {
    return NextResponse.json({ error: "Questo account non è collegato a Telegram" }, { status: 404 });
  }
  await audit({
    userId: denied.session.user.id,
    category: "security",
    action: "account.telegram.unlink",
    scope: "user",
    scopeId: userId,
    detail: target.email,
    request,
  });
  return NextResponse.json({ ok: true });
}
