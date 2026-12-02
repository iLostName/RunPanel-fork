import { NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { CLI_MIN_PROTOCOL, CLI_PROTOCOL } from "@/lib/cli-protocol";
import { getDb } from "@/lib/db";
import { cliBuild, cliFile } from "@/services/cli-file";
import { panelRelease } from "@/services/panel-update/release";

/**
 * What `runpanel` asks the panel, at `login` and at most once a day after:
 * the build that runs now, against the one written into its own file, and the
 * protocol, against its own; who the token belongs to and what it may do. The
 * page «AI e API» reads the file's fingerprint from here.
 */
export async function GET() {
  const ctx = await requireUser();
  if (isDenied(ctx)) return ctx;

  const [build, release, file] = await Promise.all([cliBuild(), panelRelease(), cliFile().catch(() => null)]);

  let token: { name: string | null; access: "read" | "full"; expiresAt: string | null } | null = null;
  if (ctx.session.apiToken) {
    const db = await getDb();
    const row = await db
      .selectFrom("api_tokens")
      .select(["name", "expires_at"])
      .where("id", "=", ctx.session.apiToken.id)
      .executeTakeFirst();
    token = { name: row?.name ?? null, access: ctx.session.apiToken.access, expiresAt: row?.expires_at ?? null };
  }

  return NextResponse.json(
    {
      build,
      label: release.label,
      protocol: CLI_PROTOCOL,
      minProtocol: CLI_MIN_PROTOCOL,
      user: { email: ctx.session.user.email },
      token,
      file: file ? { sha256: file.sha256, bytes: file.bytes } : null,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
