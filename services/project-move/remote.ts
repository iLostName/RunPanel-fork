import { MemberUnreachableError, signedFetch } from "../cluster/client";
import { clusterState, getMember } from "../cluster/state";

/**
 * The calls from the server a project leaves to the one it goes to: signed
 * with the cluster's secret for the account that started the move, so every
 * one runs with that account's permissions over there.
 */

export interface TargetMember {
  id: string;
  name: string;
  url: string;
}

export class TargetError extends Error {
  constructor(
    message: string,
    /** The other server's status; null when nothing answered. */
    public readonly status: number | null,
    public readonly code: string | null,
    /** Worth asking again: nothing answered, or the answer was a busy or broken server's. */
    public readonly transient: boolean
  ) {
    super(message);
    this.name = "TargetError";
  }
}

/** The member as this server knows it now; why not, in words, when it cannot be reached at all. */
export async function targetMember(memberId: string): Promise<TargetMember> {
  const state = await clusterState();
  if (!state) throw new TargetError("Questo server non fa parte di un cluster", null, "solo", false);
  if (memberId === state.selfId) throw new TargetError("Il server di arrivo è questo stesso server", null, "self", false);
  const member = await getMember(memberId);
  if (!member) throw new TargetError("Il server di arrivo non è più collegato a questo", null, "gone", false);
  return { id: member.id, name: member.name, url: member.url };
}

export async function callTarget<T = Record<string, unknown>>(
  member: TargetMember,
  userId: string,
  path: string,
  init: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; raw?: Uint8Array; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const method = init.method ?? (init.body !== undefined || init.raw ? "POST" : "GET");
  let res: Response;
  try {
    res = await signedFetch(member, path, {
      method,
      body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : null),
      contentType: init.raw ? "application/octet-stream" : init.body !== undefined ? "application/json" : null,
      userId,
      headersTimeoutMs: init.timeoutMs ?? 60_000,
      signal: init.signal,
    });
  } catch (err) {
    const words = err instanceof MemberUnreachableError || err instanceof Error ? err.message : String(err);
    throw new TargetError(`«${member.name}» non risponde: ${words}`, null, null, true);
  }
  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> | null = null;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = null;
  }
  if (res.ok && body) return body as T;
  const code = body && typeof body.code === "string" ? body.code : null;
  const said = body && typeof body.error === "string" ? body.error : null;
  if (res.status === 404 && !body) {
    throw new TargetError(`«${member.name}» ha una versione di RunPanel che non sa ancora ricevere un progetto: aggiornalo.`, 404, "old_version", false);
  }
  if (res.status === 401) {
    throw new TargetError(`«${member.name}» non riconosce la firma di questo server: controlla il segreto del cluster e gli orologi.`, 401, "signature", true);
  }
  throw new TargetError(
    said ? `«${member.name}»: ${said}` : `«${member.name}» ha risposto ${res.status}`,
    res.status,
    code,
    res.status >= 500 || res.status === 429
  );
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });

/** A call worth repeating, three more times, a little further apart each time. */
export async function retrying<T>(attempt: () => Promise<T>, signal?: AbortSignal, delays = [2_000, 5_000, 15_000]): Promise<T> {
  for (let index = 0; ; index++) {
    try {
      return await attempt();
    } catch (err) {
      const transient = err instanceof TargetError && err.transient;
      if (!transient || index >= delays.length || signal?.aborted) throw err;
      await wait(delays[index], signal);
    }
  }
}

export { wait };
