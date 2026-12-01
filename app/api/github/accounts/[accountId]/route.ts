import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { forgetLegacyToken, removeGithubAccount, setDefaultGithubAccount } from "@/services/github-accounts";

type Params = { params: Promise<{ accountId: string }> };

/**
 * One connected account: `PATCH { default: true }` makes it the default,
 * `DELETE` disconnects it. `legacy` names the token saved before there could
 * be more than one account, when GitHub no longer accepts it and the page
 * offers to drop it.
 */
const LEGACY = "legacy";

export async function PATCH(request: NextRequest, { params }: Params) {
  return withAudit(request, { category: "system", action: "github.account.default", scope: null, scopeId: null }, async () => {
    const denied = await requirePermission("github");
    if (isDenied(denied)) return denied;
    const { accountId } = await params;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    if ((body as { default?: unknown } | null)?.default !== true) {
      return NextResponse.json({ error: "Si può solo rendere predefinito un account: { \"default\": true }" }, { status: 400 });
    }
    if (!(await setDefaultGithubAccount(accountId))) {
      return NextResponse.json({ error: "Account GitHub non trovato" }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const { accountId } = await params;
  return withAudit(request, { category: "system", action: accountId === LEGACY ? "github.legacy.forget" : "github.account.remove", scope: null, scopeId: null }, async () => {
    const denied = await requirePermission("github");
    if (isDenied(denied)) return denied;
    if (accountId === LEGACY) {
      await forgetLegacyToken();
      return NextResponse.json({ success: true });
    }
    if (!(await removeGithubAccount(accountId))) {
      return NextResponse.json({ error: "Account GitHub non trovato" }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  });
}
