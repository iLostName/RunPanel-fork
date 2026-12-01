import { getDb } from "@/lib/db";
import type { SessionInfo } from "@/lib/auth";

/**
 * Who wrote a note or a reply, as the list says it: the account's email, and
 * the name of the API token when it came through one — "Claude Code
 * (anna@esempio.it)" — so a reply from an assistant reads as one.
 */
export async function noteAuthor(session: SessionInfo): Promise<string | null> {
  const email = session.user.email ?? null;
  if (!session.apiToken) return email;
  const db = await getDb();
  const token = await db.selectFrom("api_tokens").select("name").where("id", "=", session.apiToken.id).executeTakeFirst();
  if (!token?.name) return email;
  return email ? `${token.name} (${email})` : token.name;
}
