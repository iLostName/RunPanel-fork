import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { accountsForPage, connectGithubAccount, listGithubAccounts, projectsPerAccount } from "@/services/github-accounts";

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The connected GitHub accounts — see `services/github-accounts.ts`. Never a
 * token: an account is shown by its login, its avatar and what its token may
 * do. Reading the list also adopts the token saved before there could be more
 * than one account, which is why it may take a moment the first time.
 * `?adopt=0` skips that, for a picker that must not wait on github.com.
 */
export async function GET(request: NextRequest) {
  const denied = await requirePermission("github");
  if (isDenied(denied)) return denied;
  const adopt = request.nextUrl.searchParams.get("adopt") !== "0";
  const [list, usage] = await Promise.all([adopt ? accountsForPage() : listGithubAccounts(), projectsPerAccount()]);
  return NextResponse.json(
    { ...list, accounts: list.accounts.map((a) => ({ ...a, projects: usage[a.id] ?? 0 })) },
    NO_STORE
  );
}

/**
 * Connect an account from a personal access token. GitHub is asked whose it
 * is before anything is stored; the token of an account already here replaces
 * its old one.
 */
export async function POST(request: NextRequest) {
  return withAudit(request, { category: "system", action: "github.account.add", scope: null, scopeId: null }, async () => {
    const denied = await requirePermission("github");
    if (isDenied(denied)) return denied;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== "string" || !token.trim()) {
      return NextResponse.json({ error: "Incolla il token" }, { status: 400 });
    }
    const result = await connectGithubAccount(token);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ account: result.account, replaced: result.replaced }, { status: result.replaced ? 200 : 201, ...NO_STORE });
  });
}
