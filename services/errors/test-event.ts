import crypto from "crypto";
import { getDb } from "@/lib/db";
import type { ErrorSourcesTable } from "@/lib/db/schema";
import { INGEST_BASE, buildDsn } from "@/lib/error-envelope";
import { panelPort, environmentOfProject } from "./env";

/**
 * «Manda un errore di prova»: an envelope like the one an SDK sends, posted
 * over loopback to the panel's own address for SDKs — the same key, the
 * same limits, the same cleaning and grouping — so it proves the way an app
 * would take, short of the network between them.
 */

export type TestOutcome = { ok: true; issueId: string | null; eventId: string } | { ok: false; status: number; error: string };

export async function sendTestError(
  project: { id: string; environment_of: string | null; environment: string | null },
  source: ErrorSourcesTable
): Promise<TestOutcome> {
  const origin = `http://127.0.0.1:${panelPort()}`;
  const eventId = crypto.randomUUID().replace(/-/g, "");
  const environment = await environmentOfProject(project);
  const dsn = buildDsn(origin, source.public_key, String(source.dsn_id));
  const now = Date.now() / 1000;
  const event = {
    event_id: eventId,
    timestamp: now,
    platform: "javascript",
    level: "error",
    environment,
    logger: "runpanel",
    exception: {
      values: [
        {
          type: "Error",
          value: "Errore di prova da RunPanel",
          mechanism: { type: "runpanel.test", handled: true },
          stacktrace: {
            frames: [
              { filename: "runpanel/test.js", function: "provaErrori", lineno: 1, colno: 1, in_app: true },
            ],
          },
        },
      ],
    },
    tags: { "runpanel.test": "1" },
    sdk: { name: "runpanel.test", version: "1.0.0" },
  };
  const body = [
    JSON.stringify({ event_id: eventId, dsn, sent_at: new Date().toISOString() }),
    JSON.stringify({ type: "event", content_type: "application/json" }),
    JSON.stringify(event),
  ].join("\n");

  let res: Response;
  try {
    res = await fetch(`${origin}${INGEST_BASE}/api/${source.dsn_id}/envelope/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "X-Sentry-Auth": `Sentry sentry_key=${source.public_key}, sentry_version=7, sentry_client=runpanel.test/1.0.0`,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, status: 502, error: "Il pannello non ha raggiunto il proprio indirizzo per gli SDK" };
  }
  if (res.status === 429) return { ok: false, status: 429, error: "Troppi errori in questo minuto: riprova tra poco" };
  if (res.status === 403) return { ok: false, status: 409, error: "La raccolta è spenta: accendila prima di mandare un errore di prova" };
  if (!res.ok) return { ok: false, status: 502, error: `L'indirizzo per gli SDK ha risposto ${res.status}` };

  const db = await getDb();
  const row = await db
    .selectFrom("error_events")
    .select("issue_id")
    .where("project_id", "=", source.project_id)
    .where("event_id", "=", eventId)
    .executeTakeFirst();
  return { ok: true, issueId: row?.issue_id ?? null, eventId };
}
