import { getDb } from "@/lib/db";
import type { SessionInfo } from "@/lib/auth";

/**
 * Who did something, as a list says it: the account's email, and the name of
 * the API token when it came through one — "Claude Code (anna@esempio.it)" —
 * so a change made by an assistant reads as one. Used by the notes and by the
 * history of the variables.
 */
export async function actorLabel(session: SessionInfo): Promise<string | null> {
  const email = session.user.email ?? null;
  if (!session.apiToken) return email;
  const db = await getDb();
  const token = await db.selectFrom("api_tokens").select("name").where("id", "=", session.apiToken.id).executeTakeFirst();
  if (!token?.name) return email;
  return email ? `${token.name} (${email})` : token.name;
}

/**
 * Who did something, for a record that outlives the account: the id, and the
 * words to show once the account is gone.
 */
export interface Actor {
  userId: string | null;
  /** What `actorLabel` said. Undefined: looked up from the account's email when written. */
  author?: string | null;
}

export async function actorOf(session: SessionInfo): Promise<Actor> {
  return { userId: session.user.id, author: await actorLabel(session) };
}
